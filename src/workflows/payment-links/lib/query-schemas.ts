import { z } from '@medusajs/framework/zod';

export const Metadata = z.record(z.string(), z.unknown()).nullish();
