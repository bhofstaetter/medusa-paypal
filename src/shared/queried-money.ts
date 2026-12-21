import type { BigNumberInput } from '@medusajs/framework/types';
import { z } from '@medusajs/framework/zod';

// Medusa's query returns money as number or as BigNumber object (computed totals)
export const QueriedMoney = z.custom<BigNumberInput>((value) => ['number', 'string', 'object'].includes(typeof value));
