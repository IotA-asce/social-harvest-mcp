import { sleep } from '../core/utils.js';
import {
  collectMediaNodes,
  getTimelineConnection,
  mediaNodeToItem,
} from './adapters.js';

const CONTENT_RE = /^https:\/\/(?:www\.)?instagram\.com\/(p|reel)\/([^/?#]+)\/?/i;
const PROFILE_TIMELINE_QUERY = 'PolarisProfilePostsQuery';
const FORWARDED_HEADERS = [
  'x-fb-lsd',
  'x-asbd-id',
  'x-ig-app-id',
  'x-root-field-name',
  'x-csrftoken',
];

export function classifyContentUrl(url) {
  const match = String(url).match(CONTENT_RE);
  if (!match) return null;
  return {
    type: match[1] === 'reel' ? 'reels' : 'posts',
    shortcode: match[2],
    url: `https://www.instagram.com/${match[1]}/${match[2]}/`,
  };
}

function requestForm(request) {
  return new URLSearchParams(request?.postData?.() || '');
}

export function isProfileTimelineResponse(response) {
  try {
    const url = new URL(response.url());
    if (url.hostname !== 'www.instagram.com' || url.pathname !== '/graphql/query') return false;
    return requestForm(response.request()).get('fb_api_req_friendly_name') === PROFILE_TIMELINE_QUERY;
  } catch {
    return false;
  }
}

export function parseTimelinePayload(payload) {
  const connection = getTimelineConnection(payload);
  if (!connection) {
    return { items: [], pageInfo: null, profileUser: null };
  }

  const nodes = collectMediaNodes(connection.edges);
  return {
    items: nodes.map(mediaNodeToItem).filter(Boolean),
    pageInfo: connection.page_info || null,
    profileUser: nodes.find((node) => node.user)?.user || null,
  };
}

export function buildPaginationForm(template, cursor, count) {
  const form = new URLSearchParams(template instanceof URLSearchParams ? template : String(template || ''));
  const variables = JSON.parse(form.get('variables') || '{}');
  variables.after = cursor;
  variables.before = null;
  variables.first = count;
  variables.last = null;
  variables.data = { ...(variables.data || {}), count };
  form.set('variables', JSON.stringify(variables));
  return form;
}

async function captureRequestTemplate(response, referer) {
  const request = response.request();
  const sourceHeaders = await request.allHeaders();
  const headers = { origin: 'https://www.instagram.com', referer };
  for (const name of FORWARDED_HEADERS) {
    if (sourceHeaders[name]) headers[name] = sourceHeaders[name];
  }
  return {
    url: response.url(),
    form: requestForm(request),
    headers,
  };
}

async function replayTimelinePage(page, template, cursor, count) {
  const form = buildPaginationForm(template.form, cursor, count);
  const response = await page.context().request.post(template.url, {
    form: Object.fromEntries(form),
    headers: template.headers,
  });
  if (!response.ok()) {
    throw new Error(`Instagram timeline pagination returned HTTP ${response.status()}.`);
  }
  const payload = await response.json();
  if (Array.isArray(payload?.errors) && payload.errors.length) {
    throw new Error(`Instagram timeline pagination returned ${payload.errors.length} GraphQL error(s).`);
  }
  return payload;
}

async function discoverDomContentUrls(page, {
  username,
  maxItems,
  maxScrolls,
  scrollDelayMs,
  onProgress,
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

      onProgress({
        stage: 'discover',
        source: 'instagram_dom',
        page: targetUrl,
        discovered: found.size,
        scroll,
      });
      stagnant = found.size === previousSize ? stagnant + 1 : 0;
      previousSize = found.size;
      if (stagnant >= 5) break;
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await sleep(scrollDelayMs);
    }
  }

  if (found.size >= maxItems) capped = true;
  return { items: [...found.values()].slice(0, maxItems), capped };
}

export async function discoverContentUrls(page, {
  username,
  maxItems = 30,
  maxScrolls = 50,
  scrollDelayMs = 1200,
  onProgress = () => {},
}) {
  const targetUrl = `https://www.instagram.com/${username}/`;
  const responsePromise = page.waitForResponse(
    isProfileTimelineResponse,
    { timeout: 20_000 },
  ).catch(() => null);

  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(Math.min(Math.max(scrollDelayMs, 0), 1800));
  if (/\/accounts\/login/.test(page.url())) {
    throw new Error('Instagram redirected to the login page. Run `npm run login` first.');
  }

  const initialResponse = await responsePromise;
  const notes = [];
  if (!initialResponse) {
    notes.push('The current Instagram profile timeline response was not observed; used DOM discovery fallback.');
  } else {
    try {
      const template = await captureRequestTemplate(initialResponse, targetUrl);
      let parsed = parseTimelinePayload(await initialResponse.json());
      let profileUser = parsed.profileUser;
      const found = new Map();
      const cursors = new Set();
      let pageNumber = 0;
      let capped = false;
      let exhausted = false;

      while (parsed && pageNumber < maxScrolls) {
        pageNumber += 1;
        const availableBefore = found.size;
        for (const item of parsed.items) {
          if (!found.has(item.shortcode)) found.set(item.shortcode, item);
          if (found.size >= maxItems) break;
        }
        profileUser ||= parsed.profileUser;

        onProgress({
          stage: 'discover',
          source: 'instagram_web_graphql',
          page: pageNumber,
          discovered: found.size,
        });

        const hasNext = parsed.pageInfo?.has_next_page === true;
        if (found.size >= maxItems) {
          capped = hasNext || parsed.items.length > maxItems - availableBefore;
          break;
        }
        if (!hasNext) {
          exhausted = true;
          break;
        }

        const cursor = parsed.pageInfo?.end_cursor;
        if (!cursor || cursors.has(cursor)) {
          notes.push('Instagram returned a missing or repeated pagination cursor.');
          break;
        }
        cursors.add(cursor);
        if (pageNumber >= maxScrolls) {
          capped = true;
          notes.push(`Discovery stopped at maxScrolls=${maxScrolls} timeline pages.`);
          break;
        }

        if (scrollDelayMs > 0) await sleep(scrollDelayMs);
        const pageSize = Math.min(50, Math.max(12, maxItems - found.size));
        const payload = await replayTimelinePage(page, template, cursor, pageSize);
        parsed = parseTimelinePayload(payload);
        if (!parsed.items.length && parsed.pageInfo?.has_next_page) {
          notes.push('Instagram returned an empty timeline page with another page indicated.');
          break;
        }
      }

      if (found.size) {
        return {
          items: [...found.values()].slice(0, maxItems),
          capped,
          exhausted,
          source: 'instagram_web_graphql',
          profileUser,
          notes,
        };
      }
      notes.push('The observed Instagram timeline response contained no supported media records.');
    } catch (error) {
      notes.push(`Timeline response adapter failed: ${error.message}`);
    }
  }

  const fallback = await discoverDomContentUrls(page, {
    username,
    maxItems,
    maxScrolls,
    scrollDelayMs,
    onProgress,
  });
  return {
    ...fallback,
    exhausted: !fallback.capped,
    source: 'instagram_dom',
    profileUser: fallback.items.find((item) => item.node?.user)?.node?.user || null,
    notes,
  };
}
