import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { MedusaError } from '@medusajs/framework/utils';
import { chromium } from 'playwright';
import type { Locator, Page } from 'playwright';

import { requiredEnv } from './required-env';

// The buyer's login cookies stay outside the repo, so a full re-record logs in once instead of once per order
const STATE_FILE =
  process.env['PAYPAL_BUYER_STATE'] ?? join(homedir(), '.cache', 'medusa-paypal-recorder', 'buyer-state.json');
const APPROVE_BUTTONS = '[data-testid="submit-button-initial"], #payment-submit-btn';
const TIMEOUT_MS = 120_000;

// PayPal locks the buyer after a few failed logins; never submit the password twice in one scenario file (each *.record.ts
// runs in its own module scope, so a full run of several files can log in once per file)
let passwordSubmitted = false;

async function logIn(page: Page): Promise<void> {
  if (passwordSubmitted) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'PayPal asks for the buyer login again; stopping');
  }
  const email = page.locator('#email').first();
  const password = page.locator('#password').first();
  if ((await email.isVisible()) && (await email.inputValue()) === '') {
    await email.fill(requiredEnv('PAYPAL_BUYER_EMAIL'));
    const next = page.locator('#btnNext');
    if (await next.isVisible()) {
      await next.click();
    }
  }
  await password.waitFor({ state: 'visible', timeout: 20_000 });
  passwordSubmitted = true;
  // Fill and submit in one go; nothing reads the page while the password is in the field
  await password.fill(requiredEnv('PAYPAL_BUYER_PASSWORD'));
  await page.locator('#btnLogin').click();
  await password.waitFor({ state: 'hidden', timeout: 25_000 }).catch(async () => {
    await password.fill('');
    const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    throw new MedusaError(
      MedusaError.Types.UNEXPECTED_STATE,
      `PayPal did not accept the buyer login${/maximale Anzahl|maximum number/i.test(text) ? ' (too many attempts, wait before retrying)' : ''}`,
    );
  });
}

async function approvalIsDone(page: Page, clicked: boolean, isApproved?: () => Promise<boolean>) {
  return (
    (clicked && isApproved && (await isApproved())) || page.isClosed() || !page.url().includes('sandbox.paypal.com')
  );
}

async function nextStep(
  page: Page,
  clicked: boolean,
  isApproved?: () => Promise<boolean>,
  fundingSourceSelector?: string,
) {
  if (await approvalIsDone(page, clicked, isApproved)) {
    return { clicked, done: true };
  }
  if (await page.locator('#password, #email').first().isVisible()) {
    await logIn(page);
    mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
    await page.context().storageState({ path: STATE_FILE });
    return { clicked, done: false };
  }
  // Pay Later first asks the buyer to confirm address and phone number in an iframe over the page
  const confirm = page.frameLocator('[data-testid="cap-iframe"]').getByRole('button', { name: 'Weiter' });
  if (await confirm.isVisible()) {
    await confirm.click();
    await page.waitForTimeout(4000);
    return { clicked, done: false };
  }
  const button = page.locator(APPROVE_BUTTONS).first();
  const visible = await button.isVisible();
  if (visible) {
    await clickApprove(page, button, clicked, fundingSourceSelector);
  }
  await page.waitForTimeout(2000);
  return { clicked: clicked || visible, done: false };
}

async function clickApprove(page: Page, button: Locator, clicked: boolean, fundingSourceSelector?: string) {
  if (fundingSourceSelector && !clicked) {
    await page.locator(fundingSourceSelector).first().check({ force: true });
  }
  await button.click();
}

// Approves a PayPal order on its payer-action page as the sandbox buyer; true once PayPal reports it APPROVED
export async function approveAsBuyer(
  orderId: string,
  isApproved?: () => Promise<boolean>,
  fundingSourceSelector?: string,
): Promise<boolean> {
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      ...(existsSync(STATE_FILE) ? { storageState: STATE_FILE } : {}),
    });
    const page = await context.newPage();
    await page.goto(`https://www.sandbox.paypal.com/checkoutnow?token=${orderId}`, { waitUntil: 'domcontentloaded' });
    const deadline = Date.now() + TIMEOUT_MS;
    let clicked = false;
    let done = false;
    while (!done && Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- one browser page, steps in order
      ({ clicked, done } = await nextStep(page, clicked, isApproved, fundingSourceSelector));
    }
    await context.storageState({ path: STATE_FILE }).catch(() => {});
    // Login cookies of the sandbox buyer: readable by this user only
    if (existsSync(STATE_FILE)) {
      chmodSync(STATE_FILE, 0o600);
    }
    return clicked;
  } finally {
    await browser.close();
  }
}
