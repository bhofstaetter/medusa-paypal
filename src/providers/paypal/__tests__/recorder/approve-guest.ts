import { randomInt } from 'node:crypto';

import { MedusaError } from '@medusajs/framework/utils';
import { chromium } from 'playwright';
import type { Page } from 'playwright';

const ATTEMPTS = 3;
const APPROVAL_TIMEOUT_MS = 90_000;
const DECLINED =
  /andere Zahlungsquelle|Karte nicht hinzufügen|different payment (method|source)|couldn'?t add (your|this) card/i;
const NO_ACCOUNT = /^\s*(Nein danke\.?|No thanks\.?)\s*$/i;
const SUBMIT = /^\s*(Jetzt zahlen|Pay Now|Weiter|Continue|Kauf abschließen|Zahlen)\s*$/i;

function isLuhnValid(number: string): boolean {
  const digits = Array.from(number, Number).toReversed();
  const sum = digits.reduce((total, digit, index) => {
    const weighted = digit * ((index % 2) + 1);
    return total + (weighted > 9 ? weighted - 9 : weighted);
  }, 0);
  return sum % 10 === 0;
}

function randomTestCard(): string {
  const number = `4032${String(randomInt(10 ** 12)).padStart(12, '0')}`;
  return isLuhnValid(number) ? number : randomTestCard();
}

async function fillGuestForm(page: Page): Promise<void> {
  await page.locator('#cardNumber').fill(randomTestCard(), { timeout: 45_000 });
  await page.locator('#cardExpiry').fill('12/30');
  await page.locator('#cardCvv').fill('123');
  await page.locator('#firstName').fill('John');
  await page.locator('#lastName').fill('Doe');
  await page.locator('#billingLine1').fill('Teststrasse 1');
  await page.locator('#billingPostalCode').fill('10115');
  await page.locator('#billingCity').fill('Berlin');
  await page.locator('#phone').fill('015112345678');
  await page.locator('#email').fill(`recorder-guest-${Date.now()}@example.com`);
  await page.getByText(NO_ACCOUNT).first().click();
}

async function submitUntilApproved(page: Page, isApproved: () => Promise<boolean>, deadline: number): Promise<boolean> {
  if (await isApproved()) {
    return true;
  }
  if (Date.now() > deadline) {
    return false;
  }
  if (await page.getByText(DECLINED).first().isVisible()) {
    await page.locator('#cardNumber').fill(randomTestCard());
  }
  const submit = page.getByRole('button', { name: SUBMIT }).first();
  if (await submit.isVisible()) {
    await submit.click();
  }
  await page.waitForTimeout(3000);
  return submitUntilApproved(page, isApproved, deadline);
}

async function payInFreshBrowser(orderId: string, isApproved: () => Promise<boolean>): Promise<boolean> {
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'de-DE' });
    page.setDefaultTimeout(15_000);
    await page.goto(`https://www.sandbox.paypal.com/checkoutnow?token=${orderId}&fundingSource=card`, {
      waitUntil: 'domcontentloaded',
    });
    await fillGuestForm(page);
    return await submitUntilApproved(page, isApproved, Date.now() + APPROVAL_TIMEOUT_MS);
  } catch {
    // Playwright's message can quote the card number it was typing
    return isApproved();
  } finally {
    await browser.close();
  }
}

// The sandbox sometimes declines a random card or serves its sign-up page instead of the guest form
export async function approveAsGuest(
  orderId: string,
  isApproved: () => Promise<boolean>,
  attempts = ATTEMPTS,
): Promise<void> {
  if (await payInFreshBrowser(orderId, isApproved)) {
    return;
  }
  if (attempts === 1) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'PayPal did not approve the guest card payment');
  }
  await approveAsGuest(orderId, isApproved, attempts - 1);
}
