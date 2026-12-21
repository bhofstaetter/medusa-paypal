import { MedusaError } from '@medusajs/framework/utils';

export function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `Recording needs the environment variable ${name}`);
  }
  return value;
}
