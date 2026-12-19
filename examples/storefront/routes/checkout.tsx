import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';

import { getPayPalCheckout } from '../checkout';
import { PayPalCheckout } from '../PayPalCheckout';
import { PayPalRedirect } from '../PayPalRedirect';

export const Route = createFileRoute('/checkout')({
  loader: () => getPayPalCheckout(),
  component: CheckoutPage,
});

function CheckoutPage() {
  const { currencyCode, paypalClientId, placedOrderId } = Route.useLoaderData();
  const [orderId, setOrderId] = useState(placedOrderId);
  if (orderId) return <p>Danke für deine Bestellung {orderId}.</p>;
  if (!paypalClientId) return <p role="alert">Die Online-Zahlung ist gerade nicht möglich.</p>;
  return (
    <>
      <PayPalCheckout clientId={paypalClientId} currencyCode={currencyCode} onPaid={setOrderId} />
      <PayPalRedirect onPaid={setOrderId} />
    </>
  );
}
