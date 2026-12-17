import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';

import resources from '../i18n';

export function adminI18nIn(language: string) {
  const i18n = createInstance();
  void i18n.use(initReactI18next).init({
    lng: language,
    fallbackLng: 'en',
    resources,
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  return i18n;
}
