import { describe, expect, it } from 'vitest';

import { refusingLocking } from '../lib/refusing-locking';

const busy = new Error('busy');
const lockFree = { execute: async <T>(_keys: string | string[], job: () => Promise<T>) => job() };

describe('refusingLocking', () => {
  it('returns the result of the job', async () => {
    await expect(refusingLocking(lockFree, () => busy).execute('k', async () => 'done')).resolves.toBe('done');
  });

  it('refuses when execute fails before the job started, whatever the error says', async () => {
    const locked = {
      execute: () => Promise.reject(new Error('"k" is already locked.')),
    };

    await expect(refusingLocking(locked, () => busy).execute('k', async () => 'done')).rejects.toBe(busy);
  });

  it('passes on an error of the job unchanged', async () => {
    const failed = new Error('Timed-out acquiring lock.');

    await expect(
      refusingLocking(lockFree, () => busy).execute('k', async () => {
        throw failed;
      }),
    ).rejects.toBe(failed);
  });
});
