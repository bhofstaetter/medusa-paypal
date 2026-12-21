import { sessionData } from '../_testing';

export const getOrder = (body: unknown) => ({ 'GET /v2/checkout/orders/ORDER1': { body } });
export const authorized = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });
