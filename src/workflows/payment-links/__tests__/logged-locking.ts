import type { ILockingModule } from '@medusajs/framework/types';

import { inMemoryLocking } from '../../paypal-reconciliation/_testing';

type Locking = Pick<ILockingModule, 'acquire' | 'release'>;
type AcquireArgs = NonNullable<Parameters<ILockingModule['acquire']>[1]>;
type LockCall = { call: 'acquire' | 'release'; key: string } & Pick<AcquireArgs, 'ownerId' | 'expire'>;

export function loggedLocking() {
  const real = inMemoryLocking();
  const calls: LockCall[] = [];
  const locking: Locking = {
    acquire: (key, args) => {
      calls.push({ call: 'acquire', key: String(key), ...args });
      return real.acquire(key, args);
    },
    release: (key, args) => {
      calls.push({ call: 'release', key: String(key), ...args });
      return real.release(key, args);
    },
  };
  return { real, locking, calls };
}
