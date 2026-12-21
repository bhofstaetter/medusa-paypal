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
import type { z } from '@medusajs/framework/zod';

import { CALL_LIMITS, DELETE_LIMITS, MONEY_POST_LIMITS, WEBHOOK_LIMITS } from '../call-budgets';
import { PAYPAL_ALERT_EVENT } from './alerts';
import type { PayPalAlert, WebhookAlert } from './alerts';
import { formatAmount } from './amount';
import { createOrder } from './create-order';
import { DeletedSessions } from './deleted-sessions';
import { errorMessageOf } from './error-message';
import { payableFeesOf, receivableFeesOf } from './fees';
import { getOrder } from './get-order';
import { validatePayPalOptions } from './options';
import { pickedOf, selectionOf } from './order-fields';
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
} from './orders';
import { PayPalApiError, PayPalClient, isRetryable, pathId } from './paypal-client';
import { reauthorize } from './reauthorize';
import { confirmExternalRefund, createRefund } from './refund-requests';
import { bookedRefundValuesOf, recordedRefundIdOf, refundIdsOf } from './refunds';
import { releaseAuthorization } from './release-authorization';
import {
  AuthorizableOrder,
  CancelableOrder,
  CapturableOrder,
  MoneyHoldingOrder,
  SettledOrder,
  SettledPayment,
  StatusOrder,
} from './response-schemas';
import { mayHoldMoney, optionalString, requireIntent, requireString, sessionDataOf } from './session-data';
import { settleApprovedOrder } from './settle-approved-order';
import type { PayPalOptions } from './types';
import { updateOrderAmount } from './update-order';
import { voidAuthorization } from './void-authorization';
import {
  deletedSessionAlertOf,
  failedWebhookLogOf,
  retriedWebhookLogOf,
  orderIdOfEvent,
  PAYPAL_RECONCILE_EVENT,
  reconcileRequestOf,
  rejectedWebhookLogOf,
  requiresManualAction,
  unsignedWebhookLogOf,
  webhookActionResultOf,
  webhookAlertLogOf,
  idTextOf,
  webhookAlertOf,
  WebhookEvent,
} from './webhook';
import type { ReconcileRequest } from './webhook';
import { checkWebhookSignature, isJson } from './webhook-signature';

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

export class PayPalProviderService extends AbstractPaymentProvider<Options> {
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
    return createOrder(this.client, this.settings, input);
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const data = input.data ?? {};
    const orderId = requireString(data, 'paypal_order_id');
    const order = await getOrder(this.client, orderId, AuthorizableOrder);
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
    return settleApprovedOrder(
      { moneyClient: this.moneyClient, client: this.client, emit: (alert) => this.emitAlert(alert) },
      data,
      { orderId, sessionId, capturing },
    );
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const data = input.data ?? {};
    const order = await getOrder(this.client, requireString(data, 'paypal_order_id'), CapturableOrder);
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
    order: z.output<typeof CapturableOrder>,
  ): Promise<{ capture: z.output<typeof SettledPayment>; authorizationId: string }> {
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
      const capture = await this.moneyClient.request(
        'capture',
        'POST',
        `/v2/payments/authorizations/${pathId('payment', authorizationId)}/capture`,
        {
          schema: SettledPayment,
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
    const booked = recordedId
      ? await confirmExternalRefund(this.client, recordedId, data, { captureId, value, currencyCode })
      : undefined;
    const refund =
      booked ?? (await createRefund(this.client, data, { captureId, value, currencyCode, idempotencyKey }));
    return {
      data: {
        ...sessionDataOf(data),
        paypal_refund_ids: [...new Set([...refundIdsOf(data), refund.id])],
        ...(booked !== undefined && {
          paypal_refund_booked_values: { ...bookedRefundValuesOf(data), [booked.id]: value },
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
    const order = await getOrder(this.client, orderId, CancelableOrder).catch(async (error: unknown) => {
      const ids = {
        session_id: sessionId,
        paypal_order_id: orderId,
        authorization_id: optionalString(data, 'authorization_id'),
      };
      await this.alertVoidFailed(ids, paymentId, error);
      throw error;
    });
    this.refuseCancelOfCapturedOrder(order, sessionId, orderId);
    const authorizationId = authorizationToVoidOf(order, data);
    if (!authorizationId) {
      return { data: sessionDataOf(data) };
    }
    if (holdsNoMoneyAnywhere(order)) {
      return { data: sessionDataOf(data, { status: 'VOIDED', authorization_id: authorizationId }) };
    }
    await this.voidOrAlert(order, { sessionId, orderId, authorizationId, paymentId });
    return { data: sessionDataOf(data, { status: 'VOIDED', authorization_id: authorizationId }) };
  }

  private refuseCancelOfCapturedOrder(
    order: z.output<typeof CancelableOrder>,
    sessionId: string,
    orderId: string,
  ): void {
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
  }

  private async voidOrAlert(
    order: z.output<typeof CancelableOrder>,
    ids: { sessionId: string; orderId: string; authorizationId: string; paymentId: string },
  ): Promise<void> {
    const { sessionId, orderId, authorizationId, paymentId } = ids;
    try {
      await voidAuthorization(this.client, sessionId, authorizationId);
    } catch (error) {
      const alertIds = { session_id: sessionId, paypal_order_id: orderId, authorization_id: authorizationId };
      await this.alertVoidFailed(alertIds, paymentId, error, order.purchase_units?.[0]?.amount);
      throw error;
    }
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
    return updateOrderAmount(this.client, input);
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    const orderId = optionalString(input.data, 'paypal_order_id');
    if (orderId && mayHoldMoney(input.data)) {
      await releaseAuthorization({ client: this.deleteClient, logger: this.logger }, input.data ?? {}, orderId);
    }
    const sessionId = optionalString(input.data, 'session_id');
    if (sessionId) {
      this.deletedSessions.remember(sessionId, orderId, optionalString(input.data, 'status') === 'DECLINED');
    }
    return input.data === undefined ? {} : { data: input.data };
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const order = await getOrder(this.client, requireString(input.data, 'paypal_order_id'), SettledOrder);
    const extra = this.retrievedFields.size > 0 ? pickedOf(order, this.retrievedFields) : undefined;
    return { data: { ...paymentDataOf(order, input.data ?? {}), ...(extra !== undefined && { paypal_order: extra }) } };
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const order = await getOrder(this.client, requireString(input.data, 'paypal_order_id'), StatusOrder);
    return { status: paymentStatusOf(order) };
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
      return await this.actionOfSignedEvent(payload.data);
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

  private async actionOfSignedEvent(data: unknown): Promise<WebhookActionResult> {
    const event = WebhookEvent.parse(data);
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
      return this.settleDeletedSession(event, sessionId);
    }
    return result;
  }

  private async holdsMoneyAt(orderId: string): Promise<boolean> {
    try {
      const order = await getOrder(this.webhookClient, orderId, MoneyHoldingOrder);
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
      orderId: orderIdOfEvent(event),
      declined: false,
    };
    const paypalHoldsMoney = orderId !== undefined && (await this.holdsMoneyAt(idTextOf(orderId)));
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

  private async emitAlert(alert: WebhookAlert): Promise<void> {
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
}

function authorizationToVoidOf(order: z.output<typeof CancelableOrder>, data: Record<string, unknown>) {
  const authorization = authorizationOf(order);
  return capturableAuthorizationOf(order)?.id ?? optionalString(data, 'authorization_id') ?? authorization?.id;
}
