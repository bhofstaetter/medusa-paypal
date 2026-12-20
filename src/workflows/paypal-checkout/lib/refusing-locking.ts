import type { ILockingModule } from '@medusajs/framework/types';

// The locking providers word "not acquired" differently (and the Postgres one in a third way), so no text is read:
// an execute that fails before its job started never held the lock; an error of the job passes on unchanged
export function refusingLocking(
  locking: Pick<ILockingModule, 'execute'>,
  busy: () => Error,
): Pick<ILockingModule, 'execute'> {
  return {
    execute: async (keys, job, args) => {
      const attempt = { started: false };
      try {
        return await locking.execute(
          keys,
          () => {
            attempt.started = true;
            return job();
          },
          args,
        );
      } catch (error) {
        throw attempt.started ? error : busy();
      }
    },
  };
}
