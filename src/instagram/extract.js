import { nowIso, sha256, unique } from '../core/utils.js';

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : null;
}

function parseTags(text) {
  const source = text || '';
  return {
    hashtags: unique([...source.matchAll(/#([\p{L}\p{N}_.]+)/gu)].map((m) => m[1])),
    mentions: unique([...source.matchAll(/@([a-zA-Z0-9_.]+)/g)].map((m) => m[1])),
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

export async function extractProfile(page, username) {
  const url = `https://www.instagram.com/${username}/`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(1200);

  const title = await page.title().catch(() => null);
  const description = await meta(page, 'meta[name="description"]');
  const ogImage = await meta(page, 'meta[property="og:image"]');

  return {
    schema_version: '1.0.0',
    platform: 'instagram',
    record_type: 'profile',
    username,
    canonical_url: url,
    collected_at: nowIso(),
    title: cleanText(title),
    description: cleanText(description),
    profile_image_url: ogImage,
    access: { mode: 'authenticated_browser', visibility: 'session_accessible' },
  };
}

export async function extractContent(page, item, {
  includeComments = true,
  maxComments = 100,
  commentScrolls = 10,
  commentDelayMs = 700,
}) {
  await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(1600);

  if (/\/accounts\/login/.test(page.url())) {
    throw new Error('Session is not authenticated. Run `npm run login`.');
  }

  const jsonLdRaw = await readJsonLd(page);
  const jsonLd = jsonLdRaw.flatMap(flattenJsonLd);
  const primary = jsonLd.find((node) =>
    ['VideoObject', 'ImageObject', 'SocialMediaPosting'].includes(node['@type']),
  ) || jsonLd[0] || {};

  const ogTitle = await meta(page, 'meta[property="og:title"]');
  const ogDescription = await meta(page, 'meta[property="og:description"]');
  const ogImage = await meta(page, 'meta[property="og:image"]');
  const ogVideo = await meta(page, 'meta[property="og:video"]');
  const canonical = await page.locator('link[rel="canonical"]').first().getAttribute('href').catch(() => item.url);

  const time = await page.locator('time[datetime]').first().getAttribute('datetime').catch(() => null);
  const articleText = cleanText(await page.locator('article').first().innerText().catch(() => ''));
  const caption = cleanText(
    primary.caption || primary.description || ogDescription || articleText || ogTitle,
  );
  const { hashtags, mentions } = parseTags(caption);

  const media = [];
  const imageUrl = primary.contentUrl && primary['@type'] === 'ImageObject'
    ? primary.contentUrl
    : primary.thumbnailUrl || ogImage;
  const videoUrl = primary.contentUrl && primary['@type'] === 'VideoObject'
    ? primary.contentUrl
    : primary.embedUrl || ogVideo;
  if (videoUrl) media.push({ type: 'video', source_url: videoUrl });
  if (imageUrl) media.push({ type: 'image', source_url: imageUrl });

  const record = {
    schema_version: '1.0.0',
    platform: 'instagram',
    record_type: item.type === 'reels' ? 'reel' : 'post',
    platform_id: item.shortcode,
    canonical_url: canonical || item.url,
    collected_at: nowIso(),
    access: { mode: 'authenticated_browser', visibility: 'session_accessible' },
    content: {
      caption,
      hashtags,
      mentions,
      created_at: primary.uploadDate || primary.datePublished || time || null,
    },
    media,
    metrics: {
      comment_count_reported: Number(primary.commentCount) || null,
      interaction_count_reported:
        Number(primary.interactionStatistic?.userInteractionCount) || null,
      captured_at: nowIso(),
    },
    extraction: {
      source: Object.keys(primary).length ? 'json_ld_and_meta' : 'meta_and_dom',
      fingerprint: sha256(`${item.url}|${caption || ''}`),
    },
  };

  const comments = includeComments
    ? await extractComments(page, {
        contentId: item.shortcode,
        contentUrl: item.url,
        maxComments,
        maxScrolls: commentScrolls,
        delayMs: commentDelayMs,
      })
    : [];

  record.comments = {
    retrieved: comments.length,
    complete: false,
    note: includeComments
      ? 'Best-effort DOM extraction; Instagram may expose only a subset of comments.'
      : 'Not requested.',
  };

  return { record, comments };
}

export async function extractComments(page, {
  contentId,
  contentUrl,
  maxComments,
  maxScrolls,
  delayMs,
}) {
  const seen = new Set();
  const results = [];

  for (let attempt = 0; attempt < maxScrolls && results.length < maxComments; attempt += 1) {
    const candidates = await page.locator('article ul li, article div[role="button"] + div').evaluateAll((nodes) =>
      nodes.map((node) => ({
        text: (node.innerText || '').replace(/\s+/g, ' ').trim(),
        links: [...node.querySelectorAll('a[href]')].map((a) => ({ text: a.textContent?.trim(), href: a.href })),
        time: node.querySelector('time')?.getAttribute('datetime') || null,
      })),
    ).catch(() => []);

    for (const candidate of candidates) {
      const text = cleanText(candidate.text);
      if (!text || text.length < 2 || text.length > 5000) continue;
      const authorLink = candidate.links.find((link) => /instagram\.com\/[a-zA-Z0-9_.]+\/?$/.test(link.href || ''));
      const key = sha256(`${contentId}|${authorLink?.text || ''}|${text}|${candidate.time || ''}`);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        schema_version: '1.0.0',
        platform: 'instagram',
        record_type: 'comment',
        comment_id: null,
        parent_content_id: contentId,
        parent_content_url: contentUrl,
        author: authorLink ? { username: authorLink.text || null, profile_url: authorLink.href } : null,
        text,
        created_at: candidate.time,
        collected_at: nowIso(),
        extraction_fingerprint: key,
      });
      if (results.length >= maxComments) break;
    }

    const moreButtons = page.getByRole('button', { name: /view all|load more|more comments/i });
    if ((await moreButtons.count().catch(() => 0)) > 0) {
      await moreButtons.first().click({ timeout: 2000 }).catch(() => {});
    }

    await page.mouse.wheel(0, 900);
    await page.waitForTimeout(delayMs);
  }

  return results;
}

export async function extractStories(page, {
  username,
  maxStories = 20,
  delayMs = 900,
}) {
  const target = `https://www.instagram.com/stories/${username}/`;
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(1800);

  if (/\/accounts\/login/.test(page.url())) {
    throw new Error('Stories require a logged-in Instagram session.');
  }

  const records = [];
  const fingerprints = new Set();
  let noChange = 0;

  for (let index = 0; index < maxStories; index += 1) {
    const snapshot = await page.evaluate(() => {
      const main = document.querySelector('main') || document.body;
      const video = main.querySelector('video');
      const image = [...main.querySelectorAll('img')]
        .map((img) => ({ src: img.currentSrc || img.src, width: img.naturalWidth, height: img.naturalHeight, alt: img.alt }))
        .sort((a, b) => b.width * b.height - a.width * a.height)[0] || null;
      const time = main.querySelector('time')?.getAttribute('datetime') || null;
      return {
        url: location.href,
        video: video ? { src: video.currentSrc || video.src, poster: video.poster || null } : null,
        image,
        text: (main.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 5000),
        time,
      };
    }).catch(() => null);

    if (!snapshot) break;
    const mediaUrl = snapshot.video?.src || snapshot.image?.src || null;
    const fingerprint = sha256(`${snapshot.url}|${mediaUrl}|${snapshot.time}|${snapshot.text}`);

    if (!fingerprints.has(fingerprint) && mediaUrl) {
      fingerprints.add(fingerprint);
      noChange = 0;
      records.push({
        schema_version: '1.0.0',
        platform: 'instagram',
        record_type: 'story',
        platform_id: null,
        canonical_url: snapshot.url,
        collected_at: nowIso(),
        created_at: snapshot.time,
        content: { text: cleanText(snapshot.text) },
        media: snapshot.video
          ? [{ type: 'video', source_url: snapshot.video.src, thumbnail_url: snapshot.video.poster }]
          : [{ type: 'image', source_url: snapshot.image.src, alt: snapshot.image.alt || null }],
        extraction: {
          fingerprint,
          note: 'Experimental active-story extraction; expired stories and inaccessible slides cannot be recovered.',
        },
      });
    } else {
      noChange += 1;
    }

    if (noChange >= 3) break;
    await page.keyboard.press('ArrowRight').catch(() => {});
    await page.waitForTimeout(delayMs);
  }

  return records;
}
