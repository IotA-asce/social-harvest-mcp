import { nowIso, sha256, unique } from '../core/utils.js';

const SUPPORTED_MEDIA_TYPES = new Set([1, 2, 8]);
const REEL_PRODUCT_TYPES = new Set(['clips', 'reel', 'reels']);

function asNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toIso(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString();
  }
  const number = asNumber(value);
  if (number === null) return null;
  const milliseconds = number > 10_000_000_000 ? number : number * 1000;
  const parsed = new Date(milliseconds);
  return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString();
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() || null : null;
}

function parseTags(text) {
  const source = text || '';
  return {
    hashtags: unique([...source.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((match) => match[1])),
    mentions: unique([...source.matchAll(/@([a-zA-Z0-9_.]+)/g)].map((match) => match[1])),
  };
}

function normalizeUser(user) {
  if (!user || typeof user !== 'object') return null;
  const username = cleanText(user.username);
  const id = user.pk === null || user.pk === undefined
    ? (user.id === null || user.id === undefined ? null : String(user.id))
    : String(user.pk);
  if (!username && !id) return null;
  return {
    platform_id: id,
    username,
    full_name: cleanText(user.full_name),
    profile_url: username ? `https://www.instagram.com/${username}/` : null,
    profile_image_url: user.profile_pic_url || user.hd_profile_pic_url_info?.url || null,
    is_private: typeof user.is_private === 'boolean' ? user.is_private : null,
    is_verified: typeof user.is_verified === 'boolean' ? user.is_verified : null,
  };
}

function largestCandidate(candidates) {
  const valid = (Array.isArray(candidates) ? candidates : [])
    .filter((candidate) => candidate && typeof candidate.url === 'string' && candidate.url);
  if (!valid.length) return null;
  return [...valid].sort((left, right) => {
    const leftArea = (asNumber(left.width) || 0) * (asNumber(left.height) || 0);
    const rightArea = (asNumber(right.width) || 0) * (asNumber(right.height) || 0);
    return rightArea - leftArea;
  })[0];
}

function normalizeMediaAsset(node, carouselIndex = null) {
  const mediaType = asNumber(node?.media_type);
  const image = largestCandidate(node?.image_versions2?.candidates)
    || (node?.display_uri ? { url: node.display_uri } : null);
  const base = {
    platform_id: node?.pk === null || node?.pk === undefined ? null : String(node.pk),
    width: asNumber(node?.original_width),
    height: asNumber(node?.original_height),
    alt: cleanText(node?.accessibility_caption),
  };
  if (carouselIndex !== null) base.carousel_index = carouselIndex;

  if (mediaType === 2) {
    const video = largestCandidate(node?.video_versions);
    return {
      ...base,
      type: 'video',
      source_url: video?.url || null,
      thumbnail_url: image?.url || null,
      width: asNumber(video?.width) || base.width,
      height: asNumber(video?.height) || base.height,
      duration_seconds: asNumber(node?.video_duration),
      has_audio: typeof node?.has_audio === 'boolean' ? node.has_audio : null,
    };
  }

  return {
    ...base,
    type: 'image',
    source_url: image?.url || null,
    thumbnail_url: null,
  };
}

function normalizeMedia(node) {
  if (asNumber(node?.media_type) === 8 && Array.isArray(node.carousel_media)) {
    return node.carousel_media.map((child, index) => normalizeMediaAsset(child, index));
  }
  return [normalizeMediaAsset(node)];
}

function parseCount(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().replace(/,/g, '').match(/^([0-9]+(?:\.[0-9]+)?)([KMB])?$/i);
  if (!match) return null;
  const multiplier = { K: 1_000, M: 1_000_000, B: 1_000_000_000 }[match[2]?.toUpperCase()] || 1;
  return Math.round(Number(match[1]) * multiplier);
}

function descriptionCount(description, label) {
  const match = String(description || '').match(new RegExp(`([0-9][0-9,.]*[KMB]?)\\s+${label}`, 'i'));
  return match ? parseCount(match[1]) : null;
}

export function getTimelineConnection(payload) {
  const direct = payload?.data?.xdt_api__v1__feed__user_timeline_graphql_connection;
  if (direct?.edges && direct?.page_info) return direct;

  const seen = new Set();
  const queue = [payload];
  while (queue.length) {
    const value = queue.shift();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value.edges) && value.page_info && value.edges.some((edge) => edge?.node?.code)) {
      return value;
    }
    queue.push(...(Array.isArray(value) ? value : Object.values(value)));
  }
  return null;
}

export function collectMediaNodes(value) {
  const found = [];
  const mediaKeys = new Set();
  const seen = new Set();

  function visit(current) {
    if (!current || typeof current !== 'object' || seen.has(current)) return;
    seen.add(current);

    if (
      !Array.isArray(current)
      && current.code
      && SUPPORTED_MEDIA_TYPES.has(asNumber(current.media_type))
    ) {
      const key = String(current.code || current.pk);
      if (!mediaKeys.has(key)) {
        mediaKeys.add(key);
        found.push(current);
      }
    }

    for (const child of Array.isArray(current) ? current : Object.values(current)) visit(child);
  }

  visit(value);
  return found;
}

export function classifyMediaNode(node) {
  const productType = String(node?.product_type || '').toLowerCase();
  return REEL_PRODUCT_TYPES.has(productType) ? 'reels' : 'posts';
}

export function mediaNodeToItem(node) {
  if (!node?.code) return null;
  const type = classifyMediaNode(node);
  const route = type === 'reels' ? 'reel' : 'p';
  return {
    type,
    shortcode: String(node.code),
    url: `https://www.instagram.com/${route}/${node.code}/`,
    node,
  };
}

export function mediaNodeToRecord(node, { source = 'instagram_web_payload' } = {}) {
  if (!node?.code) throw new Error('Instagram media payload is missing a shortcode.');
  const type = classifyMediaNode(node);
  const route = type === 'reels' ? 'reel' : 'p';
  const caption = cleanText(typeof node.caption === 'string' ? node.caption : node.caption?.text);
  const tags = parseTags(caption);
  const author = normalizeUser(node.user || node.owner);
  const collaborators = (node.coauthor_producers || []).map(normalizeUser).filter(Boolean);
  const media = normalizeMedia(node).filter((asset) => asset.source_url || asset.thumbnail_url);
  const platformId = node.pk === null || node.pk === undefined
    ? (node.id === null || node.id === undefined ? null : String(node.id).split('_')[0])
    : String(node.pk);

  return {
    schema_version: '1.0.0',
    platform: 'instagram',
    record_type: type === 'reels' ? 'reel' : 'post',
    platform_id: platformId,
    shortcode: String(node.code),
    canonical_url: `https://www.instagram.com/${route}/${node.code}/`,
    collected_at: nowIso(),
    access: { mode: 'authenticated_browser', visibility: 'session_accessible' },
    author,
    collaborators,
    content: {
      caption,
      hashtags: tags.hashtags,
      mentions: tags.mentions,
      created_at: toIso(node.taken_at || node.caption?.created_at),
      title: cleanText(node.title || node.headline),
    },
    media,
    location: node.location ? {
      platform_id: node.location.pk === null || node.location.pk === undefined
        ? null
        : String(node.location.pk),
      name: cleanText(node.location.name),
      address: cleanText(node.location.address),
      city: cleanText(node.location.city),
      latitude: asNumber(node.location.lat),
      longitude: asNumber(node.location.lng),
    } : null,
    metrics: {
      like_count: asNumber(node.like_count),
      comment_count_reported: asNumber(node.comment_count),
      view_count: asNumber(node.view_count),
      play_count: asNumber(node.play_count || node.video_play_count),
      repost_count: asNumber(node.media_repost_count),
      captured_at: nowIso(),
      hidden: node.like_and_view_counts_disabled === true,
    },
    extraction: {
      source,
      fingerprint: sha256(`${node.code}|${platformId || ''}|${caption || ''}`),
    },
  };
}

export function parseProfileMetadata({
  username,
  title,
  description,
  imageUrl,
  links = [],
  user = null,
}) {
  const escapedUsername = String(username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const identityMatch = String(description || '').match(
    new RegExp(`-\\s+(.+?)\\s+\\(@${escapedUsername}\\)\\s+on Instagram`, 'i'),
  );
  const biographyMatch = String(description || '').match(/on Instagram:\s*["“]([\s\S]*?)["”]\s*$/i);
  const normalizedUser = normalizeUser(user);
  const profileUsername = normalizedUser?.username || String(username).replace(/^@/, '');

  return {
    schema_version: '1.0.0',
    platform: 'instagram',
    record_type: 'profile',
    platform_id: normalizedUser?.platform_id || null,
    username: profileUsername,
    full_name: normalizedUser?.full_name || cleanText(identityMatch?.[1]),
    biography: cleanText(biographyMatch?.[1]),
    canonical_url: `https://www.instagram.com/${profileUsername}/`,
    collected_at: nowIso(),
    title: cleanText(title),
    description: cleanText(description),
    profile_image_url: imageUrl || normalizedUser?.profile_image_url || null,
    external_urls: unique(links.filter((link) => typeof link === 'string' && /^https?:\/\//i.test(link))),
    is_private: normalizedUser?.is_private ?? null,
    is_verified: normalizedUser?.is_verified ?? null,
    metrics: {
      followers: descriptionCount(description, 'followers'),
      following: descriptionCount(description, 'following'),
      posts: descriptionCount(description, 'posts'),
      captured_at: nowIso(),
    },
    access: { mode: 'authenticated_browser', visibility: 'session_accessible' },
  };
}
