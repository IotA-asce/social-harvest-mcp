import { nowIso, sha256, unique } from '../core/utils.js';
import { mediaNodeToRecord, parseProfileMetadata } from './adapters.js';

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() || null : null;
}

function parseTags(text) {
  const source = text || '';
  return {
    hashtags: unique([...source.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((match) => match[1])),
    mentions: unique([...source.matchAll(/@([a-zA-Z0-9_.]+)/g)].map((match) => match[1])),
  };
}

function flattenJsonLd(value) {
  const queue = Array.isArray(value) ? [...value] : [value];
  const output = [];
  while (queue.length) {
    const item = queue.shift();
    if (!item || typeof item !== 'object') continue;
    output.push(item);
    if (Array.isArray(item['@graph'])) queue.push(...item['@graph']);
  }
  return output;
}

async function readJsonLd(page) {
  return page.locator('script[type="application/ld+json"]').evaluateAll((nodes) => {
    const out = [];
    for (const node of nodes) {
      try {
        out.push(JSON.parse(node.textContent || 'null'));
      } catch {
        // Ignore malformed page-provided JSON-LD.
      }
    }
    return out;
  });
}

async function meta(page, selector) {
  return page.locator(selector).first().getAttribute('content').catch(() => null);
}

function unwrapExternalLink(value) {
  try {
    const original = new URL(value);
    const url = original.hostname === 'l.instagram.com'
      ? new URL(original.searchParams.get('u'))
      : original;
    if (/^(?:www\.)?instagram\.com$/i.test(url.hostname)) return null;
    if (/(?:^|\.)(?:meta\.com|meta\.ai|facebook\.com|threads\.com)$/i.test(url.hostname)) return null;
    url.searchParams.delete('fbclid');
    return url.href;
  } catch {
    return null;
  }
}

export async function extractProfile(page, username, { user = null } = {}) {
  const url = `https://www.instagram.com/${username}/`;
  let currentPath = '';
  try {
    currentPath = new URL(page.url()).pathname;
  } catch {
    // Navigate below when the page has no valid current URL.
  }
  if (currentPath !== `/${username}/`) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(1200);
  }

  const title = await page.title().catch(() => null);
  const description = await meta(page, 'meta[name="description"]');
  const ogImage = await meta(page, 'meta[property="og:image"]');
  const rawLinks = await page.locator('main a[href], header a[href]').evaluateAll((anchors) =>
    anchors.map((anchor) => anchor.href).filter(Boolean),
  ).catch(() => []);
  const linksTrigger = page.getByText(/and \d+ more$/i).first();
  if ((await linksTrigger.count().catch(() => 0)) > 0) {
    await linksTrigger.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(250);
    rawLinks.push(...await page.locator('[role="dialog"] a[href]').evaluateAll((anchors) =>
      anchors.map((anchor) => anchor.href).filter(Boolean),
    ).catch(() => []));
    await page.keyboard.press('Escape').catch(() => {});
  }
  const links = rawLinks.map(unwrapExternalLink).filter(Boolean);

  return parseProfileMetadata({
    username,
    title,
    description,
    imageUrl: ogImage,
    links,
    user,
  });
}

async function readEmbeddedMediaNode(page, shortcode) {
  return page.locator('script[type="application/json"]').evaluateAll((scripts, expectedCode) => {
    const candidates = [];
    const seen = new Set();
    const visit = (value) => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      if (!Array.isArray(value) && value.code === expectedCode && [1, 2, 8].includes(Number(value.media_type))) {
        const score = [
          value.caption,
          value.user,
          value.image_versions2,
          value.video_versions,
          value.carousel_media,
          value.taken_at,
          value.comment_count,
        ].filter((entry) => entry !== null && entry !== undefined).length;
        candidates.push({ score, value });
      }
      for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child);
    };

    for (const script of scripts) {
      try {
        visit(JSON.parse(script.textContent || 'null'));
      } catch {
        // Ignore malformed page-provided bootstrap JSON.
      }
    }
    candidates.sort((left, right) => right.score - left.score);
    return candidates[0]?.value || null;
  }, shortcode).catch(() => null);
}

async function extractLegacyContent(page, item) {
  const jsonLdRaw = await readJsonLd(page);
  const jsonLd = jsonLdRaw.flatMap(flattenJsonLd);
  const primary = jsonLd.find((node) =>
    ['VideoObject', 'ImageObject', 'SocialMediaPosting'].includes(node['@type']))
    || jsonLd[0]
    || {};
  const ogTitle = await meta(page, 'meta[property="og:title"]');
  const ogDescription = await meta(page, 'meta[property="og:description"]');
  const ogImage = await meta(page, 'meta[property="og:image"]');
  const ogVideo = await meta(page, 'meta[property="og:video"]');
  const canonical = await page.locator('link[rel="canonical"]').first()
    .getAttribute('href').catch(() => item.url);
  const time = await page.locator('time[datetime]').first().getAttribute('datetime').catch(() => null);
  const pageText = cleanText(await page.locator('main').first().innerText().catch(() => ''));
  const caption = cleanText(
    primary.caption || primary.description || ogDescription || pageText || ogTitle,
  );
  const { hashtags, mentions } = parseTags(caption);
  const media = [];
  const imageUrl = primary.contentUrl && primary['@type'] === 'ImageObject'
    ? primary.contentUrl
    : primary.thumbnailUrl || ogImage;
  const videoUrl = primary.contentUrl && primary['@type'] === 'VideoObject'
    ? primary.contentUrl
    : primary.embedUrl || ogVideo;
  if (videoUrl) media.push({ type: 'video', source_url: videoUrl, thumbnail_url: imageUrl || null });
  else if (imageUrl) media.push({ type: 'image', source_url: imageUrl, thumbnail_url: null });

  return {
    schema_version: '1.0.0',
    platform: 'instagram',
    record_type: item.type === 'reels' ? 'reel' : 'post',
    platform_id: item.shortcode,
    shortcode: item.shortcode,
    canonical_url: canonical || item.url,
    collected_at: nowIso(),
    access: { mode: 'authenticated_browser', visibility: 'session_accessible' },
    content: {
      caption,
      hashtags,
      mentions,
      created_at: primary.uploadDate || primary.datePublished || time || null,
      title: null,
    },
    media,
    metrics: {
      like_count: null,
      comment_count_reported: Number(primary.commentCount) || null,
      view_count: null,
      play_count: Number(primary.interactionStatistic?.userInteractionCount) || null,
      repost_count: null,
      captured_at: nowIso(),
      hidden: false,
    },
    extraction: {
      source: Object.keys(primary).length ? 'json_ld_and_meta' : 'meta_and_dom',
      fingerprint: sha256(`${item.url}|${caption || ''}`),
    },
  };
}

export async function extractContent(page, item, {
  includeComments = true,
  maxComments = 100,
  commentScrolls = 10,
  commentDelayMs = 700,
}) {
  let node = item.node || null;
  if (includeComments || !node) {
    const detailUrl = includeComments ? commentPageUrl(item) : item.url;
    await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(1600);
    if (/\/accounts\/login/.test(page.url())) {
      throw new Error('Session is not authenticated. Run `npm run login`.');
    }
    node = await readEmbeddedMediaNode(page, item.shortcode) || node;
  }

  const record = node
    ? mediaNodeToRecord(node, {
        source: item.node ? 'instagram_web_graphql_and_embedded' : 'instagram_embedded_json',
      })
    : await extractLegacyContent(page, item);
  const comments = includeComments
    ? await extractComments(page, {
        contentId: record.platform_id || item.shortcode,
        shortcode: item.shortcode,
        contentUrl: record.canonical_url || item.url,
        maxComments,
        maxScrolls: commentScrolls,
        delayMs: commentDelayMs,
      })
    : [];
  const reportedComments = record.metrics?.comment_count_reported;
  const limitedByConfiguration = includeComments
    && reportedComments !== null
    && reportedComments > maxComments;

  record.comments = {
    retrieved: comments.length,
    complete: includeComments
      && !limitedByConfiguration
      && reportedComments !== null
      && comments.length >= reportedComments,
    limited_by_configuration: limitedByConfiguration,
    note: includeComments
      ? 'Best-effort extraction from comments rendered by the authenticated Instagram session.'
      : 'Not requested.',
  };
  return { record, comments };
}

export function commentPageUrl(item) {
  return item?.shortcode
    ? `https://www.instagram.com/p/${item.shortcode}/`
    : item?.url;
}

export function parseCommentPermalink(value) {
  const match = String(value || '').match(/\/(p|reel)\/([^/?#]+)\/c\/([0-9]+)\/?/i);
  if (!match) return null;
  return { route: match[1].toLowerCase(), shortcode: match[2], commentId: match[3] };
}

export function normalizeCommentCandidate(candidate, {
  contentId = null,
  contentUrl = null,
} = {}) {
  const permalink = parseCommentPermalink(candidate?.permalink);
  const text = cleanText(String(candidate?.text || '').replace(/\n?See translation\s*$/i, ''));
  if (!permalink || !text) return null;

  let authorUsername = cleanText(candidate.authorUsername);
  try {
    const authorUrl = new URL(candidate.authorHref, 'https://www.instagram.com');
    const profileMatch = authorUrl.pathname.match(/^\/([a-zA-Z0-9_.]+)\/$/);
    authorUsername ||= profileMatch?.[1] || null;
  } catch {
    // Retain the supplied username when the author URL is malformed.
  }

  return {
    schema_version: '1.0.0',
    platform: 'instagram',
    record_type: 'comment',
    platform_id: permalink.commentId,
    comment_id: permalink.commentId,
    parent_content_id: contentId === null || contentId === undefined ? null : String(contentId),
    parent_content_url: contentUrl,
    author: authorUsername ? {
      username: authorUsername,
      profile_url: `https://www.instagram.com/${authorUsername}/`,
    } : null,
    text,
    created_at: candidate.createdAt || null,
    collected_at: nowIso(),
    access: { mode: 'authenticated_browser', visibility: 'session_accessible' },
    extraction_fingerprint: sha256(
      `${contentId || permalink.shortcode}|${permalink.commentId}|${authorUsername || ''}|${text}`,
    ),
  };
}

async function renderedCommentCandidates(page) {
  return page.locator('a[href*="/c/"] time').evaluateAll((times) => times.map((time) => {
    const permalinkLink = time.closest('a[href*="/c/"]');
    const header = permalinkLink?.parentElement?.parentElement;
    const container = header?.parentElement;
    const authorLink = [...(header?.querySelectorAll('a[href]') || [])].find((link) => {
      try {
        return /^\/[a-zA-Z0-9_.]+\/$/.test(new URL(link.href, location.origin).pathname);
      } catch {
        return false;
      }
    });
    const content = container?.children?.[1];
    return {
      permalink: permalinkLink?.href || null,
      authorUsername: authorLink
        ? new URL(authorLink.href, location.origin).pathname.split('/').filter(Boolean)[0]
        : null,
      authorHref: authorLink?.href || null,
      text: content?.innerText || null,
      createdAt: time.getAttribute('datetime'),
    };
  })).catch(() => []);
}

async function advanceCommentScroller(page) {
  const times = page.locator('a[href*="/c/"] time');
  const count = await times.count().catch(() => 0);
  if (!count) return false;
  return times.last().evaluate((time) => {
    let node = time.parentElement;
    while (node) {
      const style = getComputedStyle(node);
      if (/auto|scroll/.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
        const before = node.scrollTop;
        node.scrollTop = node.scrollHeight;
        return node.scrollTop > before;
      }
      node = node.parentElement;
    }
    return false;
  }).catch(() => false);
}

export async function extractComments(page, {
  contentId,
  contentUrl,
  maxComments = 100,
  maxScrolls = 10,
  delayMs = 700,
}) {
  if (maxComments <= 0) return [];
  const records = new Map();
  let stagnant = 0;

  for (let attempt = 0; attempt <= maxScrolls && records.size < maxComments; attempt += 1) {
    const before = records.size;
    const candidates = await renderedCommentCandidates(page);
    for (const candidate of candidates) {
      const record = normalizeCommentCandidate(candidate, { contentId, contentUrl });
      if (record && !records.has(record.comment_id)) records.set(record.comment_id, record);
      if (records.size >= maxComments) break;
    }
    if (records.size >= maxComments || attempt === maxScrolls) break;

    stagnant = records.size === before ? stagnant + 1 : 0;
    const moved = await advanceCommentScroller(page);
    if (!moved || stagnant >= 3) break;
    await page.waitForTimeout(delayMs);
  }

  return [...records.values()].slice(0, maxComments);
}

export function storySnapshotToRecord(snapshot, { username }) {
  let path;
  try {
    path = new URL(snapshot?.url).pathname;
  } catch {
    return null;
  }
  const match = path.match(/^\/stories\/([^/]+)\/(\d+)\/?/i);
  if (!match || match[1].toLowerCase() !== String(username).toLowerCase()) return null;

  const videoSource = snapshot.video?.src && !String(snapshot.video.src).startsWith('blob:')
    ? snapshot.video.src
    : null;
  let media;
  if (snapshot.video && (videoSource || snapshot.video.poster)) {
    media = [{
      type: 'video',
      source_url: videoSource,
      thumbnail_url: snapshot.video.poster || null,
      width: Number(snapshot.video.width) || null,
      height: Number(snapshot.video.height) || null,
      duration_seconds: Number.isFinite(Number(snapshot.video.duration))
        ? Number(snapshot.video.duration)
        : null,
    }];
  } else if (snapshot.image?.src) {
    media = [{
      type: 'image',
      source_url: snapshot.image.src,
      thumbnail_url: null,
      width: Number(snapshot.image.width) || null,
      height: Number(snapshot.image.height) || null,
      alt: cleanText(snapshot.image.alt),
    }];
  } else {
    return null;
  }

  const text = cleanText(snapshot.text);
  return {
    schema_version: '1.0.0',
    platform: 'instagram',
    record_type: 'story',
    platform_id: match[2],
    canonical_url: snapshot.url,
    collected_at: nowIso(),
    created_at: snapshot.time || null,
    author: { username, profile_url: `https://www.instagram.com/${username}/` },
    access: {
      mode: 'authenticated_browser',
      visibility: 'session_accessible',
      view_receipt_generated: true,
    },
    content: { text },
    media,
    extraction: {
      source: 'instagram_story_viewer_dom',
      fingerprint: sha256(`${match[2]}|${media[0].source_url || media[0].thumbnail_url}|${text || ''}`),
      note: 'Active-story extraction is best-effort; collecting a story creates Instagram’s normal view receipt.',
    },
  };
}

export async function extractStories(page, {
  username,
  maxStories = 20,
  delayMs = 900,
}) {
  const target = `https://www.instagram.com/stories/${username}/`;
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(1200);
  if (/\/accounts\/login/.test(page.url())) {
    throw new Error('Stories require a logged-in Instagram session.');
  }

  const viewButton = page.getByRole('button', { name: /^view story$/i });
  if ((await viewButton.count().catch(() => 0)) > 0) {
    await viewButton.first().click({ timeout: 5000 });
    await page.waitForTimeout(1200);
  } else {
    const viewText = page.getByText(/^view story$/i);
    if ((await viewText.count().catch(() => 0)) > 0) {
      await viewText.first().click({ timeout: 5000 });
      await page.waitForTimeout(1200);
    }
  }

  const records = [];
  const fingerprints = new Set();
  let noChange = 0;
  for (let index = 0; index < maxStories; index += 1) {
    const currentPath = new URL(page.url()).pathname.toLowerCase();
    if (!currentPath.startsWith(`/stories/${String(username).toLowerCase()}/`)) break;

    const snapshot = await page.evaluate(() => {
      const root = document.querySelector('main') || document.body;
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const video = [...root.querySelectorAll('video')].find(visible);
      const image = [...root.querySelectorAll('img')]
        .filter(visible)
        .map((element) => ({
          src: element.currentSrc || element.src,
          width: element.naturalWidth,
          height: element.naturalHeight,
          alt: element.alt,
        }))
        .filter((candidate) => candidate.width >= 200 && candidate.height >= 200)
        .sort((left, right) => right.width * right.height - left.width * left.height)[0] || null;
      return {
        url: location.href,
        video: video ? {
          src: video.currentSrc || video.src,
          poster: video.poster || null,
          width: video.videoWidth,
          height: video.videoHeight,
          duration: video.duration,
        } : null,
        image,
        text: (root.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 5000),
        time: root.querySelector('time')?.getAttribute('datetime') || null,
      };
    }).catch(() => null);

    const record = storySnapshotToRecord(snapshot, { username });
    const fingerprint = record?.extraction?.fingerprint;
    if (record && fingerprint && !fingerprints.has(fingerprint)) {
      fingerprints.add(fingerprint);
      records.push(record);
      noChange = 0;
    } else {
      noChange += 1;
    }
    if (noChange >= 3 || records.length >= maxStories) break;

    await page.keyboard.press('ArrowRight').catch(() => {});
    await page.waitForTimeout(delayMs);
  }
  return records;
}
