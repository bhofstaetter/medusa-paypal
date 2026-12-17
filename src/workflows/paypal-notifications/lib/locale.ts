import { deMessages } from './messages/de';
import { enMessages } from './messages/en';

const MESSAGES = { de: deMessages, en: enMessages };

export type NotificationLocale = keyof typeof MESSAGES;

export const messagesOf = (locale: NotificationLocale) => MESSAGES[locale];

const isNotificationLocale = (language: string | undefined): language is NotificationLocale =>
  language !== undefined && Object.hasOwn(MESSAGES, language);

export function notificationLocaleOf(tag: string | null | undefined): NotificationLocale | undefined {
  const language = tag?.trim().split(/[-_]/)[0]?.toLowerCase();
  return isNotificationLocale(language) ? language : undefined;
}
