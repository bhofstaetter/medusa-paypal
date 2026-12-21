import { vi } from 'vitest';

import { inMemoryLocking, isLockHeld } from '../../paypal-reconciliation/_testing';

export function recordedLocking() {
  const realLocking = inMemoryLocking();
  const locking = { acquire: vi.fn(realLocking.acquire), release: vi.fn(realLocking.release) };
  return {
    locking,
    realLocking,
    acquiredKeys: () => locking.acquire.mock.calls.map(([keys]) => keys),
    releasedKeys: () => locking.release.mock.calls.map(([keys]) => keys),
    isHeld: async (key: string) => isLockHeld(realLocking, key),
  };
}
