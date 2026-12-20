import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  IEventBusModuleService,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from '@medusajs/framework/types';
import { AbstractPaymentProvider, MedusaError, Modules, PaymentActions } from '@medusajs/framework/utils';

import { PAYPAL_ALERT_EVENT } from './lib/alerts';
import type { PayPalAlert } from './lib/alerts';
import { formatAmount } from './lib/amount';
import { CALL_LIMITS, DELETE_LIMITS, MONEY_POST_LIMITS, WEBHOOK_LIMITS } from './lib/call-budgets';
import { checkoutDetailsOf, orderLinesOf, shippingOf } from './lib/checkout-details';
import { DeletedSessions } from './lib/deleted-sessions';
import { errorMessageOf } from './lib/error-message';
import { payableFeesOf, receivableFeesOf } from './lib/fees';
import { validatePayPalOptions } from './lib/options';
import { pickedOf, selectionOf } from './lib/order-fields';
import {
  authorizationOf,
  assertOrderMatchesSession,
  authorizeResultOf,
  capturableAuthorizationOf,
  expiredError,
  firstCaptureOf,
  heldPaymentOf,
  holdsNoMoneyAnywhere,
  isCaptured,
  isExpired,
  isPastHonorPeriod,
  noCapturableAuthorizationError,
  paymentDataOf,
  paymentStatusOf,
} from './lib/orders';
import { PayPalApiError, PayPalClient, isRetryable, isUnknownToPayPal, pathId } from './lib/paypal-client';
import { reauthorize } from './lib/reauthorize';
import { confirmExternalRefund, createRefund } from './lib/refund-requests';
import { bookedRefundValuesOf, recordedRefundIdOf, refundIdsOf } from './lib/refunds';
import { resultAfterRefusal } from './lib/refusal';
import { mayHoldMoney, optionalString, requireIntent, requireString, sessionDataOf } from './lib/session-data';
import type { Intent, PayPalOptions, PayPalOrder, PayPalOrderPayment } from './lib/types';
import { voidAuthorization } from './lib/void-authorization';
import {
  deletedSessionAlertOf,
  failedWebhookLogOf,
  retriedWebhookLogOf,
  orderIdOf,
  PAYPAL_RECONCILE_EVENT,
  reconcileRequestOf,
  rejectedWebhookLogOf,
  requiresManualAction,
  unsignedWebhookLogOf,
  webhookActionResultOf,
  webhookAlertLogOf,
  webhookAlertOf,
} from './lib/webhook';
import type { ReconcileRequest, WebhookEvent } from './lib/webhook';
import { checkWebhookSignature, isJson } from './lib/webhook-signature';

type Options = PayPalOptions;

// The payment module's own service for its sessions, from the module container every provider receives
type PaymentSessions = {
  list(filters: { id: string }, config: { select: string[] }): Promise<unknown[]>;
  update(data: { id: string; data: Record<string, unknown> }): Promise<unknown>;
};

type InjectedDependencies = {
  logger: Logger;
  [Modules.EVENT_BUS]: IEventBusModuleService;
  paymentSessionService: PaymentSessions;
};

class PayPalProviderService extends AbstractPaymentProvider<Options> {
  static override identifier = 'paypal';

  private readonly logger: Logger;
  private readonly eventBus: IEventBusModuleService;
  private readonly moduleContainer: InjectedDependencies;
  private readonly settings: Options & Required<Pick<Options, 'environment' | 'auto_capture'>>;
  private readonly retrievedFields: ReturnType<typeof selectionOf>;
  private readonly client: PayPalClient;
  private readonly moneyClient: PayPalClient;
  private readonly webhookClient: PayPalClient;
  private readonly deleteClient: PayPalClient;
  private readonly deletedSessions = new DeletedSessions();

  static override validateOptions(options: Record<string, unknown>): void {
    validatePayPalOptions(options);
  }

  constructor(container: InjectedDependencies, options: Options) {
    super(container, options);
    this.logger = container.logger;
    this.eventBus = container[Modules.EVENT_BUS];
    this.moduleContainer = container;
    this.settings = {
      ...options,
      environment: options.environment ?? 'sandbox',
      auto_capture: options.auto_capture ?? true,
    };
    this.retrievedFields = selectionOf(options.retrieve_fields ?? []);
    const { client_id, client_secret } = options;
    this.client = new PayPalClient(client_id, client_secret, this.settings.environment, CALL_LIMITS);
    this.moneyClient = new PayPalClient(client_id, client_secret, this.settings.environment, MONEY_POST_LIMITS);
    this.webhookClient = new PayPalClient(client_id, client_secret, this.settings.environment, WEBHOOK_LIMITS);
    this.deleteClient = new PayPalClient(client_id, client_secret, this.settings.environment, DELETE_LIMITS);
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const sessionId = requireString(input.data, 'session_id');
    const currencyCode = input.currency_code.toUpperCase();
    const amount = formatAmount(input.amount, currencyCode);
    const intent: Intent = this.settings.auto_capture ? 'CAPTURE' : 'AUTHORIZE';
    const details = checkoutDetailsOf(input.data);
    const shipping = details && shippingOf(details);
    const lines = details && orderLinesOf(details, currencyCode, amount);
    const { brand_name, soft_descriptor, disable_funding, return_url, cancel_url } = this.settings;
    const order = await this.client.request<PayPalOrder>('create order', 'POST', '/v2/checkout/orders', {
      body: {
        intent,
        payment_source: {
          paypal: {
            experience_context: {
              shipping_preference: shipping ? 'SET_PROVIDED_ADDRESS' : 'NO_SHIPPING',
              ...(brand_name && { brand_name }),
              // PAY_NOW: the storefront places the order on the buyer's return, with no review step in between
              ...(return_url && { return_url, cancel_url, user_action: 'PAY_NOW' }),
            },
          },
        },
        purchase_units: [
          {
            custom_id: sessionId,
            amount: { currency_code: currencyCode, value: amount, ...(lines && { breakdown: lines.breakdown }) },
            ...(lines && { items: lines.items }),
            ...(shipping && { shipping }),
            ...(soft_descriptor && { soft_descriptor }),
          },
        ],
      },
      requestId: `${sessionId}-create`,
      representation: true,
    });
    const approveUrl = order.links?.find((link) => link.rel === 'payer-action')?.href;
    // The storefront sends the browser there; PayPal's link is https (sandbox and the spec's examples)
    const secureApproveUrl = approveUrl && URL.parse(approveUrl)?.protocol === 'https:' ? approveUrl : undefined;
    return {
      id: order.id,
      data: {
        session_id: sessionId,
        paypal_order_id: order.id,
        intent,
        currency_code: currencyCode,
        amount,
        status: order.status,
        authorization_id: null,
        capture_id: null,
        ...(disable_funding && { disable_funding }),
        // Only with a return URL: without one PayPal's page leaves the buyer no way back to the shop
        ...(return_url && secureApproveUrl && { approve_url: secureApproveUrl }),
      },
    };
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const data = input.data ?? {};
    const orderId = requireString(data, 'paypal_order_id');
    const order = await this.getOrder(orderId);
    const settled = authorizeResultOf(order, data);
    if (!settled && optionalString(data, 'status') === 'DECLINED') {
      return { status: 'error', data: sessionDataOf(data) };
    }
    if (!settled && order.status !== 'APPROVED') {
      return { status: 'pending', data: sessionDataOf(data) };
    }
    assertOrderMatchesSession(order, data);
    const sessionId = requireString(data, 'session_id');
    if (settled) {
      return settled;
    }
    const capturing = requireIntent(data) === 'CAPTURE';
    // Medusa stores nothing if this call throws; the mark lets the cart lock ask PayPal after a lost answer
    await this.moduleContainer.paymentSessionService.update({
      id: sessionId,
      data: { ...data, payment_requested_at: new Date().toISOString() },
    });
    try {
      const result = await this.moneyClient.request<PayPalOrder>(
        'authorize order',
        'POST',
        `/v2/checkout/orders/${pathId('order', orderId)}/${capturing ? 'capture' : 'authorize'}`,
        { requestId: `${sessionId}-${capturing ? 'capture-order' : 'authorize'}`, representation: true },
      );
      const resultSettled = authorizeResultOf(result, data);
      if (!resultSettled) {
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `PayPal order ${orderId} returned no payment`);
      }
      return resultSettled;
    } catch (error) {
      if (!(error instanceof PayPalApiError) || error.httpStatus !== 422) {
        throw error;
      }
      return resultAfterRefusal(error, data, {
        readOrder: () => this.getOrder(orderId),
        emit: (alert) => this.emitAlert(alert),
      });
    }
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const data = input.data ?? {};
    const order = await this.getOrder(requireString(data, 'paypal_order_id'));
    const existing = firstCaptureOf(order);
    const { capture, authorizationId } = existing
      ? { capture: existing, authorizationId: optionalString(data, 'authorization_id') ?? null }
      : await this.captureAuthorization(data, order);
    if (!isCaptured(capture)) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        capture.status === 'PENDING'
          ? `PayPal capture ${capture.id} is still pending at PayPal; Medusa will record it when PayPal confirms it (PAYMENT.CAPTURE.COMPLETED webhook)`
          : `PayPal capture ${capture.id} was declined (status ${capture.status})`,
      );
    }
    return {
      data: {
        ...sessionDataOf(data, { authorization_id: authorizationId, capture_id: capture.id, status: capture.status }),
        ...receivableFeesOf(capture),
      },
    };
  }

  private async captureAuthorization(
    data: Record<string, unknown>,
    order: PayPalOrder,
  ): Promise<{ capture: PayPalOrderPayment; authorizationId: string }> {
    const sessionId = requireString(data, 'session_id');
    const found = capturableAuthorizationOf(order);
    if (!found) {
      throw noCapturableAuthorizationError(order);
    }
    if (isExpired(found)) {
      throw expiredError(found.id);
    }
    const authorizationId = isPastHonorPeriod(found) ? await reauthorize(this.client, sessionId, found.id) : found.id;
    try {
      const capture = await this.moneyClient.request<PayPalOrderPayment>(
        'capture',
        'POST',
        `/v2/payments/authorizations/${pathId('payment', authorizationId)}/capture`,
        {
          body: { final_capture: true },
          requestId: `${sessionId}-capture-${authorizationId}`,
          representation: true,
        },
      );
      return { capture, authorizationId };
    } catch (error) {
      if (error instanceof PayPalApiError && error.hasIssue('AUTHORIZATION_EXPIRED')) {
        throw expiredError(authorizationId);
      }
      throw error;
    }
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const data = input.data ?? {};
    const currencyCode = requireString(data, 'currency_code');
    const captureId = requireString(data, 'capture_id');
    const value = formatAmount(input.amount, currencyCode);
    const idempotencyKey = input.context?.idempotency_key;
    if (!idempotencyKey) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, 'PayPal refund needs an idempotency key');
    }
    const recordedId = recordedRefundIdOf(idempotencyKey);
    const refund = recordedId
      ? await confirmExternalRefund(this.client, recordedId, data, { captureId, value, currencyCode })
      : await createRefund(this.client, data, { captureId, value, currencyCode, idempotencyKey });
    return {
      data: {
        ...sessionDataOf(data),
        paypal_refund_ids: [...new Set([...refundIdsOf(data), refund.id])],
        ...(recordedId !== undefined && {
          paypal_refund_booked_values: { ...bookedRefundValuesOf(data), [refund.id]: value },
        }),
        ...payableFeesOf(data, refund),
      },
    };
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    const data = input.data ?? {};
    const sessionId = requireString(data, 'session_id');
    const orderId = requireString(data, 'paypal_order_id');
    // @medusajs/payment 2.23.2: without idempotency_key only if authorizePaymentSession cannot create the payment
    if (input.context?.idempotency_key === undefined) {
      return { data: sessionDataOf(data) };
    }
    const paymentId = input.context.idempotency_key;
    const order = await this.getOrder(orderId).catch(async (error: unknown) => {
      const ids = {
        session_id: sessionId,
        paypal_order_id: orderId,
        authorization_id: optionalString(data, 'authorization_id'),
      };
      await this.alertVoidFailed(ids, paymentId, error);
      throw error;
    });
    const capture = firstCaptureOf(order);
    if (capture) {
      this.logger.error(
        `[paypal] Cancel refused for session ${sessionId}: PayPal order ${orderId} has capture ${capture.id} with status ${capture.status}; check whether Medusa refunded it, and if the capture is PENDING or no refund follows, reconcile manually in PayPal`,
      );
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `PayPal order ${orderId} has capture ${capture.id} (${capture.status}), cancel refused; refund it instead`,
      );
    }
    const authorization = authorizationOf(order);
    const authorizationId =
      capturableAuthorizationOf(order)?.id ?? optionalString(data, 'authorization_id') ?? authorization?.id;
    if (!authorizationId) {
      return { data: sessionDataOf(data) };
    }
    if (holdsNoMoneyAnywhere(order)) {
      return { data: sessionDataOf(data, { status: 'VOIDED', authorization_id: authorizationId }) };
    }
    try {
      await voidAuthorization(this.client, sessionId, authorizationId);
    } catch (error) {
      const ids = { session_id: sessionId, paypal_order_id: orderId, authorization_id: authorizationId };
      await this.alertVoidFailed(ids, paymentId, error, order.purchase_units?.[0]?.amount);
      throw error;
    }
    return { data: sessionDataOf(data, { status: 'VOIDED', authorization_id: authorizationId }) };
  }

  private async alertVoidFailed(
    ids: { session_id: string; paypal_order_id: string; authorization_id: string | undefined },
    paymentId: string,
    error: unknown,
    amount?: PayPalAlert['amount'],
  ): Promise<void> {
    // Alert before the caller can swallow or rethrow the failure; it must not depend on what the caller does
    this.logger.error(`[paypal] ALERT void-failed ${JSON.stringify({ ...ids, error: errorMessageOf(error) })}`);
    await this.emitAlert({
      kind: 'void-failed',
      reference: ids.session_id,
      ids: { ...ids, payment_id: paymentId },
      amount,
    });
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const data = input.data ?? {};
    const orderId = requireString(data, 'paypal_order_id');
    const currencyCode = requireString(data, 'currency_code');
    if (input.currency_code.toUpperCase() !== currencyCode) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, 'PayPal order currency cannot be changed');
    }
    const value = formatAmount(input.amount, currencyCode);
    if (value === optionalString(data, 'amount')) {
      return { data: sessionDataOf(data) };
    }
    const details = checkoutDetailsOf(data);
    const lines = details && orderLinesOf(details, currencyCode, value);
    const hasItems = ((await this.getOrder(orderId)).purchase_units?.[0]?.items?.length ?? 0) > 0;
    // PayPal refuses a new amount that its items do not add up to (ITEM_TOTAL_REQUIRED) and replace/remove on absent items
    const unit = "/purchase_units/@reference_id=='default'";
    const itemsOp = lines
      ? { op: 'replace', path: `${unit}/items`, value: lines.items }
      : { op: 'remove', path: `${unit}/items` };
    const amount = { currency_code: currencyCode, value, ...(hasItems && lines && { breakdown: lines.breakdown }) };
    await this.client.request('update order', 'PATCH', `/v2/checkout/orders/${pathId('order', orderId)}`, {
      body: [...(hasItems ? [itemsOp] : []), { op: 'replace', path: `${unit}/amount`, value: amount }],
    });
    return { data: sessionDataOf(data, { amount: value }) };
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    const orderId = optionalString(input.data, 'paypal_order_id');
    if (orderId && mayHoldMoney(input.data)) {
      await this.releaseAuthorization(input.data ?? {}, orderId);
    }
    const sessionId = optionalString(input.data, 'session_id');
    if (sessionId) {
      this.deletedSessions.remember(sessionId, orderId, optionalString(input.data, 'status') === 'DECLINED');
    }
    return { data: input.data };
  }

  private alertDelete(fields: Record<string, unknown>): void {
    this.logger.error(`[paypal] ALERT delete ${JSON.stringify(fields)}`);
  }

  private async releaseAuthorization(data: Record<string, unknown>, orderId: string): Promise<void> {
    const session_id = optionalString(data, 'session_id');
    const failed = (error: unknown) => {
      this.alertDelete({
        session_id,
        paypal_order_id: orderId,
        error: errorMessageOf(error),
      });
    };
    // Fail closed: a session deleted while PayPal holds its money leaves the payment without an order. A read error
    // needs no terminal code: Medusa's delete-payment-sessions workflow fails when a session is left over
    const order = await this.getOrder(orderId, this.deleteClient).catch((error: unknown) => {
      if (isUnknownToPayPal(error)) {
        return undefined;
      }
      throw error;
    });
    if (!order) {
      return;
    }
    const capture = firstCaptureOf(order);
    const held = heldPaymentOf(order);
    if (held) {
      this.alertDelete({
        session_id,
        paypal_order_id: orderId,
        authorization_id: capture ? authorizationOf(order)?.id : held.id,
        capture_id: capture?.id,
      });
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `PayPal order ${orderId} holds ${capture ? 'capture' : 'authorization'} ${held.id} (${held.status}); this payment cannot be replaced while PayPal holds the money; do not pay again`,
        MedusaError.Codes.PAYMENT_SESSION_ALREADY_PAID,
      );
    }
    if (capture) {
      return;
    }
    const active = capturableAuthorizationOf(order);
    if (active) {
      try {
        await voidAuthorization(this.deleteClient, requireString(data, 'session_id'), active.id);
        this.logger.info(`[paypal] Voided authorization ${active.id} of deleted session ${session_id}`);
      } catch (error) {
        failed(error);
      }
    }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const order = await this.getOrder(requireString(input.data, 'paypal_order_id'));
    // Buyer data only on request (option retrieve_fields), in a key of its own so it cannot replace the plugin's fields
    const extra = this.retrievedFields.size > 0 ? pickedOf(order, this.retrievedFields) : undefined;
    return { data: { ...paymentDataOf(order, input.data ?? {}), ...(extra !== undefined && { paypal_order: extra }) } };
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    // Errors propagate: a guessed status could misreport money PayPal holds
    return { status: paymentStatusOf(await this.getOrder(requireString(input.data, 'paypal_order_id'))) };
  }

  async getWebhookActionAndData(payload: ProviderWebhookPayload['payload']): Promise<WebhookActionResult> {
    try {
      const rawBody = Buffer.isBuffer(payload.rawData) ? payload.rawData.toString('utf8') : payload.rawData;
      if (!isJson(rawBody)) {
        return { action: PaymentActions.FAILED };
      }
      const signature = await checkWebhookSignature(
        this.webhookClient,
        this.settings.webhook_id,
        rawBody,
        payload.headers,
      );
      if (signature === 'rejected') {
        this.logger.error(rejectedWebhookLogOf(payload.data));
        return { action: PaymentActions.FAILED };
      }
      if (signature === 'unsigned') {
        this.logger.warn(unsignedWebhookLogOf(payload.data));
        return { action: PaymentActions.FAILED };
      }
      const event = payload.data as WebhookEvent;
      const reconcileRequest = reconcileRequestOf(event);
      if (reconcileRequest) {
        await this.emitReconcileRequest(reconcileRequest);
      }
      if (requiresManualAction(event)) {
        this.logger.error(webhookAlertLogOf(event));
        await this.emitAlert(webhookAlertOf(event));
        return { action: PaymentActions.NOT_SUPPORTED };
      }
      const result = webhookActionResultOf(event);
      const sessionId = result.data?.session_id;
      if (sessionId && (this.deletedSessions.has(sessionId) || !(await this.sessionExists(sessionId)))) {
        return await this.settleDeletedSession(event, sessionId);
      }
      return result;
    } catch (error) {
      // Medusa's Redis event bus runs a thrown event again; only the signature check gets here, nothing ran before it
      if (error instanceof PayPalApiError && isRetryable(error)) {
        this.logger.warn(retriedWebhookLogOf(payload.data, errorMessageOf(error)));
        throw error;
      }
      this.logger.warn(failedWebhookLogOf(payload.data, errorMessageOf(error)));
      return { action: PaymentActions.FAILED };
    }
  }

  private async holdsMoneyAt(orderId: string): Promise<boolean> {
    try {
      const order = await this.getOrder(orderId, this.webhookClient);
      const openAuthorization = !firstCaptureOf(order) && capturableAuthorizationOf(order) !== undefined;
      return heldPaymentOf(order) !== undefined || openAuthorization;
    } catch {
      return true;
    }
  }

  // Another backend process, or this one before a restart, may have deleted it; Medusa deletes sessions for good
  private async sessionExists(sessionId: string): Promise<boolean> {
    try {
      // Resolved per call: the module registers its services after its providers
      const sessions = await this.moduleContainer.paymentSessionService.list({ id: sessionId }, { select: ['id'] });
      return sessions.length > 0;
    } catch {
      return true;
    }
  }

  private async settleDeletedSession(event: WebhookEvent, sessionId: string): Promise<WebhookActionResult> {
    const { orderId, declined } = this.deletedSessions.entryOf(sessionId) ?? {
      orderId: orderIdOf(event),
      declined: false,
    };
    const paypalHoldsMoney = orderId !== undefined && (await this.holdsMoneyAt(orderId));
    if (declined && !paypalHoldsMoney) {
      this.logger.info(
        `[paypal] Webhook ${event.event_type} ignored: payment session ${sessionId} was declined and deleted`,
      );
      return { action: PaymentActions.NOT_SUPPORTED };
    }
    const alert = deletedSessionAlertOf(event, sessionId, orderId, paypalHoldsMoney);
    if (paypalHoldsMoney) {
      this.logger.error(`[paypal] ALERT deleted-session ${JSON.stringify(alert)}`);
    } else {
      this.logger.info(`[paypal] Webhook ${event.event_type} ignored: payment session ${sessionId} was deleted`);
    }
    if (alert) {
      await this.emitAlert(alert);
    }
    return { action: PaymentActions.NOT_SUPPORTED };
  }

  private async emitAlert(alert: PayPalAlert): Promise<void> {
    try {
      await this.eventBus.emit({ name: PAYPAL_ALERT_EVENT, data: alert });
    } catch (error) {
      this.logger.warn(`[paypal] Alert event failed: ${errorMessageOf(error)}`);
    }
  }

  // Without it, reconciliation still finds the change through Transaction Search, only later
  private async emitReconcileRequest(request: ReconcileRequest): Promise<void> {
    try {
      await this.eventBus.emit({ name: PAYPAL_RECONCILE_EVENT, data: request });
    } catch (error) {
      this.logger.warn(`[paypal] Reconcile event failed: ${errorMessageOf(error)}`);
    }
  }

  private async getOrder(orderId: string, client = this.client): Promise<PayPalOrder> {
    return client.request<PayPalOrder>('get order', 'GET', `/v2/checkout/orders/${pathId('order', orderId)}`);
  }
}

export default PayPalProviderService;
