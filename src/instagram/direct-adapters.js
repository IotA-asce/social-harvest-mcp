import { nowIso, sha256, unique } from '../core/utils.js';

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() || null : null;
}

function identifier(value) {
  return value === null || value === undefined ? null : String(value);
}

function timestampNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function timestampIso(value) {
  let number = timestampNumber(value);
  if (number === null) return null;
  if (number > 100_000_000_000_000) number /= 1000;
  else if (number < 100_000_000_000) number *= 1000;
  const date = new Date(number);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

function normalizeDirectUser(user, { isViewer = false } = {}) {
  if (!user || typeof user !== 'object') return null;
  const platformId = identifier(user.pk ?? user.pk_id ?? user.id ?? user.fbid_v2);
  const username = cleanText(user.username);
  if (!platformId && !username) return null;
  return {
    platform_id: platformId,
    username,
    full_name: cleanText(user.full_name || user.name),
    profile_url: username ? `https://www.instagram.com/${username}/` : null,
    profile_image_url: user.profile_pic_url || null,
    is_verified: typeof user.is_verified === 'boolean' ? user.is_verified : null,
    is_viewer: isViewer,
  };
}

function threadUsers(thread) {
  return Array.isArray(thread?.users) ? thread.users : [];
}

export function findDirectThread(payload, username) {
  const expected = String(username || '').replace(/^@/, '').trim().toLowerCase();
  if (!expected) return null;
  const threads = payload?.inbox?.threads || payload?.threads || [];
  return threads.find((thread) => thread?.is_group !== true && threadUsers(thread).some(
    (user) => String(user?.username || '').toLowerCase() === expected,
  )) || null;
}

function largest(candidates) {
  const values = (Array.isArray(candidates) ? candidates : []).filter((entry) => entry?.url);
  return [...values].sort((left, right) => {
    const leftArea = Number(left.width || 0) * Number(left.height || 0);
    const rightArea = Number(right.width || 0) * Number(right.height || 0);
    return rightArea - leftArea;
  })[0] || null;
}

function attachmentType(url, hint) {
  if (/audio|voice/i.test(hint)) return 'audio';
  if (/animated|gif|sticker/i.test(hint) || /\.gif(?:$|\?)/i.test(url)) return 'gif';
  if (/image|thumbnail|preview|poster/i.test(hint) || /\.(?:jpe?g|png|webp)(?:$|\?)/i.test(url)) return 'image';
  if (/video|clip/i.test(hint) || /\.(?:mp4|mov|webm)(?:$|\?)/i.test(url)) return 'video';
  return 'image';
}

export function directAttachments(item) {
  const output = [];
  const urls = new Set();
  const seen = new Set();

  function add(url, hint, dimensions = {}) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || urls.has(url)) return;
    urls.add(url);
    output.push({
      type: attachmentType(url, hint),
      source_url: url,
      width: Number(dimensions.width) || null,
      height: Number(dimensions.height) || null,
    });
  }

  function visit(value, trail = '') {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);

    const image = largest(value.image_versions2?.candidates);
    if (image) add(image.url, `${trail}.image`, image);
    const video = largest(value.video_versions);
    if (video) add(video.url, `${trail}.video`, video);
    const animated = value.images?.fixed_height || value.images?.fixed_height_small;
    if (animated?.url && /animated|gif|sticker/i.test(trail)) {
      add(animated.url, `${trail}.animated`, animated);
    }

    for (const [key, child] of Object.entries(value)) {
      const next = `${trail}.${key}`;
      if (key === 'image_versions2' || key === 'video_versions') continue;
      if (/profile_pic/i.test(key)) continue;
      if (typeof child === 'string' && /^https?:\/\//i.test(child)) {
        if (/^(?:audio_src|audio_url|video_url|image_url|preview_image_url|thumbnail_url)$/i.test(key)) {
          add(child, next);
        } else if (/\.(?:gif|jpe?g|m4a|mov|mp3|mp4|ogg|png|webm|webp)(?:$|\?)/i.test(child)) {
          add(child, next);
        }
      } else {
        visit(child, next);
      }
    }
  }

  for (const key of [
    'media',
    'visual_media',
    'raven_media',
    'direct_media_share',
    'media_share',
    'clip',
    'reel_share',
    'story_share',
    'animated_media',
    'voice_media',
    'xma_media_share',
  ]) {
    if (item?.[key]) visit(item[key], key);
  }
  return output;
}

function normalizeReactions(value) {
  const candidates = Array.isArray(value)
    ? value
    : (Array.isArray(value?.emojis) ? value.emojis : []);
  return candidates.map((reaction) => ({
    emoji: cleanText(reaction.emoji),
    sender_id: identifier(reaction.sender_id ?? reaction.user_id),
    reacted_at: timestampIso(reaction.timestamp),
  })).filter((reaction) => reaction.emoji);
}

const SUPPORTED_ITEM_TYPES = new Set([
  'animated_media',
  'clip',
  'link',
  'media',
  'media_share',
  'reel_share',
  'story_share',
  'text',
  'visual_media',
  'voice_media',
  'xma_media_share',
]);

export function normalizeDirectMessage(item, { thread, viewer = null } = {}) {
  const messageId = identifier(item?.item_id ?? item?.message_id);
  if (!messageId) return null;
  const viewerId = identifier(thread?.viewer_id ?? viewer?.pk ?? viewer?.id);
  const senderId = identifier(item?.user_id ?? item?.sender_id);
  const outgoing = item?.is_sent_by_viewer === true || (viewerId && senderId === viewerId);
  const rawSender = outgoing
    ? viewer
    : threadUsers(thread).find((user) => [user?.pk, user?.pk_id, user?.id, user?.fbid_v2]
      .some((id) => identifier(id) === senderId));
  const sender = normalizeDirectUser(rawSender || { id: senderId }, { isViewer: outgoing });
  const itemType = cleanText(item?.item_type) || 'unknown';
  const text = cleanText(item?.text ?? item?.reel_share?.text ?? item?.link?.text);
  const attachments = directAttachments(item);
  const sentAt = timestampIso(item?.timestamp);
  const explicitlyDeleted = item?.is_unsent === true
    || item?.is_deleted === true
    || ['placeholder', 'deleted', 'unsent'].includes(itemType);

  return {
    schema_version: '1.0.0',
    platform: 'instagram',
    record_type: 'direct_message',
    platform_id: messageId,
    message_id: messageId,
    transport_message_id: identifier(item?.message_id),
    thread_id: identifier(thread?.thread_id),
    item_type: itemType,
    direction: outgoing ? 'outgoing' : 'incoming',
    sender,
    text,
    sent_at: sentAt,
    collected_at: nowIso(),
    attachments,
    reactions: normalizeReactions(item?.reactions),
    reply_to_message_id: identifier(item?.replied_to_message_id ?? item?.reply_to_message_id),
    disappearing: item?.is_disappearing === true,
    unsupported: !SUPPORTED_ITEM_TYPES.has(itemType),
    deleted_at: explicitlyDeleted ? (timestampIso(item?.deleted_at ?? item?.timestamp) || nowIso()) : null,
    access: { mode: 'authenticated_browser', visibility: 'session_accessible_private' },
    extraction: {
      source: 'instagram_web_direct_v2',
      fingerprint: sha256([
        thread?.thread_id,
        messageId,
        senderId,
        item?.timestamp,
        itemType,
        text,
        ...attachments.map((attachment) => attachment.source_url),
      ].join('|')),
    },
  };
}

export function normalizeInboxThread(rawThread, { viewer = null, folder = 'primary' } = {}) {
  const normalized = normalizeDirectHistory(rawThread, {
    viewer,
    limit: Math.max(1, rawThread?.items?.length || 1),
  });
  const receipts = Object.entries(rawThread?.last_seen_at || {}).map(([participantId, receipt]) => ({
    participant_id: participantId,
    watermark_timestamp: timestampIso(receipt?.timestamp ?? receipt?.item_id ?? receipt),
  }));
  normalized.thread.folder = folder;
  normalized.thread.pending = rawThread?.pending === true || rawThread?.is_pending === true || folder === 'requests';
  normalized.thread.unread_count = Math.max(0, Number(rawThread?.read_state === 0
    ? (rawThread?.unread_count || 1)
    : (rawThread?.unread_count || 0)));
  normalized.thread.marked_unread = rawThread?.marked_unread === true;
  normalized.receipts = receipts;
  return normalized;
}

export function normalizeDirectHistory(thread, {
  viewer = null,
  targetUsername = null,
  limit = 100,
} = {}) {
  const normalizedViewer = normalizeDirectUser(viewer, { isViewer: true });
  const participants = threadUsers(thread).map(normalizeDirectUser).filter(Boolean);
  if (normalizedViewer && !participants.some(
    (user) => user.platform_id && user.platform_id === normalizedViewer.platform_id,
  )) participants.push(normalizedViewer);

  const normalized = (thread?.items || [])
    .map((item) => normalizeDirectMessage(item, { thread, viewer }))
    .filter(Boolean)
    .sort((left, right) => String(left.sent_at || '').localeCompare(String(right.sent_at || '')));
  const messages = normalized.slice(-Math.max(1, Number(limit) || 100));

  return {
    thread: {
      schema_version: '1.0.0',
      platform: 'instagram',
      record_type: 'direct_thread',
      thread_id: identifier(thread?.thread_id),
      title: cleanText(thread?.thread_title),
      target_username: cleanText(targetUsername),
      is_group: thread?.is_group === true,
      participants,
      viewer_id: identifier(thread?.viewer_id),
      last_activity_at: timestampIso(thread?.last_activity_at),
      collected_at: nowIso(),
      access: { mode: 'authenticated_browser', visibility: 'session_accessible_private' },
    },
    messages,
    page_info: {
      has_older: thread?.has_older === true,
      has_newer: thread?.has_newer === true,
      oldest_cursor: thread?.oldest_cursor || null,
      newest_cursor: thread?.newest_cursor || null,
    },
    item_types: unique(messages.map((message) => message.item_type)),
  };
}
