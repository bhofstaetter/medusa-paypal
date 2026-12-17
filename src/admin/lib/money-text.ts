// Dashboard language codes such as enGB or ptBR are not BCP 47; Intl throws RangeError for them
const intlLocaleOf = (language: string) => language.replace(/^([a-z]{2})([A-Z]{2})$/, '$1-$2');

export const moneyText = (amount: number | string, currencyCode: string, language: string) =>
  new Intl.NumberFormat(intlLocaleOf(language), { style: 'currency', currency: currencyCode.toUpperCase() }).format(
    Number(amount),
  );
