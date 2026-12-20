import { WorkflowResponse, createWorkflow, transform, when } from '@medusajs/framework/workflows-sdk';
import {
  createOrderPaymentCollectionWorkflow,
  createPaymentSessionsWorkflow,
  emitEventStep,
  processPaymentWorkflow,
} from '@medusajs/medusa/core-flows';

import { PAYPAL_PROVIDER_ID } from '../paypal-checkout';
import { PAYMENT_LINK_CREATED_EVENT } from './lib/events';
import { storefrontSessionOf } from './lib/session';
import { acquirePaymentLinkLockStep, releasePaymentLinkLockStep } from './steps/acquire-lock';
import { assertPaymentLinkAbandonableStep } from './steps/assert-abandonable';
import { assertPaymentLinkOpenStep } from './steps/assert-open';
import { assertPaymentLinkPaidStep } from './steps/assert-paid';
import { cancelPaymentLinkCollectionStep } from './steps/cancel-link-collection';
import { cancelStuckPaymentLinkPaymentStep } from './steps/cancel-stuck-payment';
import { issuePaymentLinkTokenStep } from './steps/issue-token';
import { paymentLinkSessionDataStep } from './steps/order-session-data';
import { preparePaymentLinkCompletionStep } from './steps/prepare-completion';
import { reusablePaymentLinkSessionStep } from './steps/reusable-session';

const THIRTY_SECONDS = 30;
const TEN_SECONDS = 10;

type LinkAccess = { payment_collection_id: string; token: string };
type LinkCompletion = LinkAccess & { paypal_funding_source?: string | undefined };

export { paymentLinkOfCollection, paymentLinkViewOf } from './lib/collections';
export { completionOf, orderIdOf, tokenOf } from './lib/requests';
export { paymentLinkCompletionErrorOf } from './lib/completion-error';
export { ADMIN_BUSY_MESSAGE, answerPaymentLinkConflict } from './lib/conflict';
export { PAYPAL_CHECK_LIMITS, stuckPaymentLinkOfOrder } from './lib/abandon-target';
export { PAYMENT_LINK_CREATED_EVENT } from './lib/events';
export { assertStoreSessionIsAllowed } from './lib/cart-checkout-collection';
export { assertStorefrontUrl, isPaymentLinkCollection, paymentLinkUrl, withoutPaymentLinkTokens } from './lib/token';

export const createPaymentLinkWorkflow = createWorkflow('create-payment-link', function (input: { order_id: string }) {
  const link = issuePaymentLinkTokenStep(input);
  const created = transform({ input, link }, (data) => ({
    order_id: data.input.order_id,
    payment_collection_id: data.link.payment_collection_id,
  }));
  emitEventStep({ eventName: PAYMENT_LINK_CREATED_EVENT, data: created });
  return new WorkflowResponse(link);
});

export const startPaymentLinkPayPalSessionWorkflow = createWorkflow(
  'start-payment-link-pay-pal-session',
  function (input: LinkAccess) {
    acquirePaymentLinkLockStep({ payment_collection_id: input.payment_collection_id, timeout: THIRTY_SECONDS });
    const open = assertPaymentLinkOpenStep(input);
    const reusable = reusablePaymentLinkSessionStep(input);
    const created = when('payment-link-needs-new-pay-pal-session', { reusable }, (data) => !data.reusable).then(
      function () {
        const sessionData = paymentLinkSessionDataStep(open);
        const sessionInput = transform({ open, sessionData }, (data) => ({
          payment_collection_id: data.open.payment_collection_id,
          provider_id: PAYPAL_PROVIDER_ID,
          data: data.sessionData,
        }));
        const session = createPaymentSessionsWorkflow.runAsStep({ input: sessionInput });
        return transform({ session }, (data) => storefrontSessionOf(data.session.data));
      },
    );
    const started = transform({ reusable, created }, (data) => data.reusable ?? data.created);
    releasePaymentLinkLockStep({ payment_collection_id: input.payment_collection_id });
    return new WorkflowResponse(started);
  },
);

export const completePaymentLinkWorkflow = createWorkflow('complete-payment-link', function (input: LinkCompletion) {
  acquirePaymentLinkLockStep({ payment_collection_id: input.payment_collection_id, timeout: THIRTY_SECONDS });
  const settlement = preparePaymentLinkCompletionStep(input);
  const processInput = transform({ settlement }, (data) => ({
    action: data.settlement.action,
    data: { session_id: data.settlement.session_id, amount: data.settlement.amount },
  }));
  const processed = processPaymentWorkflow.runAsStep({ input: processInput });
  const verifyInput = transform({ input, processed }, (data) => data.input);
  const paid = assertPaymentLinkPaidStep(verifyInput);
  releasePaymentLinkLockStep({ payment_collection_id: input.payment_collection_id });
  return new WorkflowResponse(paid);
});

export const abandonPaymentLinkPaymentWorkflow = createWorkflow(
  'abandon-payment-link-payment',
  function (input: { payment_collection_id: string }) {
    acquirePaymentLinkLockStep({ payment_collection_id: input.payment_collection_id, timeout: TEN_SECONDS });
    const target = assertPaymentLinkAbandonableStep(input);
    cancelStuckPaymentLinkPaymentStep(target);
    when('payment-link-needs-replacement-collection', { target }, (data) => data.target.needs_replacement).then(
      function () {
        const replacement = transform({ target }, (data) => ({
          order_id: data.target.order_id,
          amount: data.target.replacement_amount,
        }));
        return createOrderPaymentCollectionWorkflow.runAsStep({ input: replacement });
      },
    );
    cancelPaymentLinkCollectionStep(input);
    releasePaymentLinkLockStep({ payment_collection_id: input.payment_collection_id });
    return new WorkflowResponse(input);
  },
);
