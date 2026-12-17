import type { BigNumberInput } from '@medusajs/framework/types';
import { BigNumber } from '@medusajs/framework/utils';

import type { NotificationLocale } from './locale';

type Amount = BigNumberInput | null | undefined;

export const formatMoney = (value: Amount, currencyCode: string, locale: NotificationLocale) =>
  new Intl.NumberFormat(locale, { style: 'currency', currency: currencyCode.toUpperCase() }).format(
    new BigNumber(value ?? 0).numeric,
  );
