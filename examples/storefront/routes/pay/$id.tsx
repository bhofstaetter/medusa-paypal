import { createFileRoute, notFound, useLocation, useRouter } from '@tanstack/react-router';

import { getPaymentLink, paymentLinkTokenOf } from '../../payment-link';
import { PaymentLink } from '../../PaymentLink';

export const Route = createFileRoute('/pay/$id')({
  // The token is in the URL fragment, which only the browser knows: docs/storefront.md#payment-link-page
  ssr: false,
  shouldReload: true,
  loader: ({ params, location }) => {
    const token = paymentLinkTokenOf(location.hash);
    if (!token) notFound({ throw: true });
    return getPaymentLink({ data: { id: params.id, token } });
  },
  head: () => ({
    meta: [
      { name: 'robots', content: 'noindex' },
      { name: 'referrer', content: 'no-referrer' },
    ],
  }),
  pendingComponent: () => <p>Zahlung wird geladen …</p>,
  notFoundComponent: () => <p>Dieser Zahlungslink ist ungültig.</p>,
  errorComponent: PaymentLinkRouteError,
  component: PaymentLinkPage,
});

function PaymentLinkPage() {
  const { id } = Route.useParams();
  const token = paymentLinkTokenOf(useLocation({ select: (location) => location.hash }));
  return <PaymentLink linkId={id} token={token} paymentLink={Route.useLoaderData()} />;
}

function PaymentLinkRouteError() {
  const router = useRouter();
  return (
    <p role="alert">
      Die Zahlung konnte nicht geladen werden.{' '}
      <button type="button" onClick={() => void router.invalidate()}>
        Erneut versuchen
      </button>
    </p>
  );
}
