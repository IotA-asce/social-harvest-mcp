import path from 'node:path';
import { chromium } from 'playwright';
import { ensureDir } from '../core/utils.js';

export async function openInstagramContext({ profileDir, headless = true }) {
  const resolved = path.resolve(profileDir);
  ensureDir(resolved);
  return chromium.launchPersistentContext(resolved, {
    headless,
    viewport: { width: 1440, height: 1000 },
    locale: 'en-US',
    timezoneId: 'UTC',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });
}

export async function isLoggedIn(page) {
  await page.goto('https://www.instagram.com/', {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await page.waitForTimeout(1500);

  const url = page.url();
  if (/\/accounts\/login/.test(url)) return false;

  const loginForm = page.locator('input[name="username"], input[name="password"]');
  if ((await loginForm.count()) > 0) return false;

  return true;
}
