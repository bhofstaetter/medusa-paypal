import type { ILockingModule } from '@medusajs/framework/types';

import { inMemoryLocking } from '../../paypal-reconciliation/_testing';

type Locking = Pick<ILockingModule, 'acquire' | 'release'>;
type LockCall = { call: 'acquire' | 'release'; key: string; ownerId: string | undefined; expire?: number | undefined };

export function loggedLocking() {
  const real = inMemoryLocking();
  const calls: LockCall[] = [];
  const locking: Locking = {
    acquire: (key, args) => {
      calls.push({ call: 'acquire', key: String(key), ownerId: args?.ownerId ?? undefined, expire: args?.expire });
      return real.acquire(key, args);
    },
    release: (key, args) => {
      calls.push({ call: 'release', key: String(key), ownerId: args?.ownerId ?? undefined });
      return real.release(key, args);
    },
  };
  return { real, locking, calls };
}
