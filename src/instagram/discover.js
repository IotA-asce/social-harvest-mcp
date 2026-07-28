import { sleep, unique } from '../core/utils.js';

const CONTENT_RE = /^https:\/\/(?:www\.)?instagram\.com\/(p|reel)\/([^/?#]+)\/?/i;

export function classifyContentUrl(url) {
  const match = String(url).match(CONTENT_RE);
  if (!match) return null;
  return {
    type: match[1] === 'reel' ? 'reels' : 'posts',
    shortcode: match[2],
    url: `https://www.instagram.com/${match[1]}/${match[2]}/`,
  };
}

export async function discoverContentUrls(page, {
  username,
  maxItems = 30,
  maxScrolls = 50,
  scrollDelayMs = 1200,
  onProgress = () => {},
}) {
  const pages = [
    `https://www.instagram.com/${username}/`,
    `https://www.instagram.com/${username}/reels/`,
  ];

  const found = new Map();
  let capped = false;

  for (const targetUrl of pages) {
    if (found.size >= maxItems) {
      capped = true;
      break;
    }

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(1800);

    if (/\/accounts\/login/.test(page.url())) {
      throw new Error('Instagram redirected to the login page. Run `npm run login` first.');
    }

    let stagnant = 0;
    let previousSize = found.size;

    for (let scroll = 0; scroll < maxScrolls && found.size < maxItems; scroll += 1) {
      const hrefs = await page.locator('a[href]').evaluateAll((nodes) =>
        nodes.map((node) => node.href).filter(Boolean),
      );

      for (const href of hrefs) {
        const item = classifyContentUrl(href);
        if (item) found.set(item.url, item);
        if (found.size >= maxItems) break;
      }

      onProgress({ stage: 'discover', page: targetUrl, discovered: found.size, scroll });

      if (found.size === previousSize) stagnant += 1;
      else stagnant = 0;
      previousSize = found.size;

      if (stagnant >= 5) break;

      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await sleep(scrollDelayMs);
    }
  }

  if (found.size >= maxItems) capped = true;
  return { items: unique([...found.values()].map((item) => JSON.stringify(item))).map(JSON.parse), capped };
}
