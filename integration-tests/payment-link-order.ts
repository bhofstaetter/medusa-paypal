import { asValue } from '@medusajs/framework/awilix';
import type {
  CreateOrderDTO,
  ILockingModule,
  IPaymentModuleService,
  MedusaContainer,
  PaymentSessionDTO,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { createOrderPaymentCollectionWorkflow } from '@medusajs/medusa/core-flows';
import { onTestFinished } from 'vitest';

import { first } from './helpers';
import { idOnly } from './http';

export async function orderWithOpenCollection(
  container: MedusaContainer,
  amount: number,
  order: Pick<CreateOrderDTO, 'transactions'> = {},
) {
  const { id: orderId } = await container.resolve(Modules.ORDER).createOrders({
    currency_code: 'eur',
    email: 'erika@example.com',
    items: [{ title: 'Ofen', quantity: 1, unit_price: amount }],
    ...order,
  });
  const { result } = await createOrderPaymentCollectionWorkflow(container).run({
    input: { order_id: orderId, amount },
  });
  return { orderId, collectionId: first(result).id };
}

export async function sessionOf(
  container: MedusaContainer,
  collectionId: string,
  { provider_id, status, amount }: Pick<PaymentSessionDTO, 'provider_id' | 'status'> & { amount: number },
) {
  const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT);
  const input = { currency_code: 'eur', amount, data: {} };
  const { id } = await payment.createPaymentSession(collectionId, { ...input, provider_id });
  if (status !== 'pending') {
    await payment.updatePaymentSession({ ...input, id, status });
  }
  return id;
}

const orderCollections = z.array(z.looseObject({ payment_collections: z.array(idOnly.nullable()).nullish() }));

export async function collectionIdsOfOrder(container: MedusaContainer, orderId: string) {
  const { data } = await container
    .resolve(ContainerRegistrationKeys.QUERY)
    .graph({ entity: 'order', fields: ['payment_collections.id'], filters: { id: orderId } });
  const [order] = orderCollections.parse(data);
  return (order?.payment_collections ?? []).map((collection) => collection?.id);
}

const loggedWrites = z.object({ rows: z.array(z.object({ seq: z.number(), event: z.string() })) });

export async function locksAndRowChangesInOrder(container: MedusaContainer) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  await pg.raw(`
    create table link_write (seq serial, event text);
    create function log_link_write() returns trigger language plpgsql as $$ begin
      insert into link_write (event) values (case tg_op when 'DELETE' then 'delete ' || old.id else 'write token' end);
      return null;
    end $$;
    create trigger log_link_write after delete on payment_session for each row execute function log_link_write();
    create trigger log_link_write after update on payment_collection for each row execute function log_link_write();
  `);
  onTestFinished(async () => {
    await pg.raw('drop function if exists log_link_write() cascade; drop table if exists link_write');
  });
  const events: string[] = [];
  const collectWrites = async () => {
    const { rows } = loggedWrites.parse(await pg.raw('delete from link_write returning seq, event'));
    events.push(...rows.toSorted((a, b) => a.seq - b.seq).map(({ event }) => event));
  };
  const locking = container.resolve<ILockingModule>(Modules.LOCKING);
  const recorded: Pick<ILockingModule, 'acquire' | 'release'> = {
    acquire: async (key, args) => {
      await collectWrites();
      events.push(`lock ${String(key)}`);
      await locking.acquire(key, args);
    },
    release: async (key, args) => {
      await collectWrites();
      events.push(`unlock ${String(key)}`);
      return locking.release(key, args);
    },
  };
  const scope = createMedusaContainer({}, container);
  scope.register(Modules.LOCKING, asValue(recorded));
  return {
    scope,
    allEvents: async () => {
      await collectWrites();
      return events;
    },
  };
}

export async function refuseSessionDeletes(container: MedusaContainer) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  await pg.raw(`
    create function refuse_session_delete() returns trigger language plpgsql as $$ begin raise exception 'provider down'; end $$;
    create trigger refuse_session_delete before delete on payment_session for each row execute function refuse_session_delete();
  `);
  onTestFinished(async () => {
    await pg.raw('drop function if exists refuse_session_delete() cascade');
  });
}
