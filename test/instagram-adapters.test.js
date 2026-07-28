import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  collectMediaNodes,
  classifyMediaNode,
  mediaNodeToItem,
  mediaNodeToRecord,
  parseProfileMetadata,
} from '../src/instagram/adapters.js';

const timeline = JSON.parse(fs.readFileSync(
  new URL('./fixtures/instagram-profile-timeline.json', import.meta.url),
  'utf8',
));

test('collectMediaNodes finds and deduplicates supported media payloads', () => {
  const nodes = collectMediaNodes(timeline);
  assert.deepEqual(nodes.map((node) => node.code), ['IMG123', 'REEL456', 'CAR789']);
});

test('classifyMediaNode distinguishes posts and reels', () => {
  const [image, reel, carousel] = collectMediaNodes(timeline);
  assert.equal(classifyMediaNode(image), 'posts');
  assert.equal(classifyMediaNode(reel), 'reels');
  assert.equal(classifyMediaNode(carousel), 'posts');
});

test('mediaNodeToItem creates canonical Instagram URLs', () => {
  const [, reel] = collectMediaNodes(timeline);
  assert.deepEqual(mediaNodeToItem(reel), {
    type: 'reels',
    shortcode: 'REEL456',
    url: 'https://www.instagram.com/reel/REEL456/',
    node: reel,
  });
});

test('mediaNodeToRecord normalizes image metadata, tags and metrics', () => {
  const [image] = collectMediaNodes(timeline);
  const record = mediaNodeToRecord(image, { source: 'instagram_web_graphql' });

  assert.equal(record.record_type, 'post');
  assert.equal(record.platform_id, '1001');
  assert.equal(record.shortcode, 'IMG123');
  assert.equal(record.content.created_at, '2023-11-14T22:13:20.000Z');
  assert.deepEqual(record.content.hashtags, ['Space', 'NASA']);
  assert.deepEqual(record.content.mentions, ['crew_member']);
  assert.equal(record.media[0].source_url, 'https://cdn.example/image-large.jpg');
  assert.equal(record.media[0].alt, 'A synthetic spacecraft image');
  assert.equal(record.metrics.like_count, 345);
  assert.equal(record.metrics.comment_count_reported, 12);
  assert.equal(record.location.name, 'Test Launch Site');
  assert.equal(record.author.username, 'example.account');
});

test('mediaNodeToRecord chooses high resolution video and expands carousels', () => {
  const [, reel, carousel] = collectMediaNodes(timeline);
  const reelRecord = mediaNodeToRecord(reel, { source: 'instagram_web_graphql' });
  const carouselRecord = mediaNodeToRecord(carousel, { source: 'instagram_web_graphql' });

  assert.equal(reelRecord.record_type, 'reel');
  assert.equal(reelRecord.media[0].source_url, 'https://cdn.example/reel-high.mp4');
  assert.equal(reelRecord.media[0].thumbnail_url, 'https://cdn.example/reel-cover.jpg');
  assert.equal(reelRecord.media[0].duration_seconds, 12.5);
  assert.equal(reelRecord.metrics.play_count, 2000);
  assert.equal(carouselRecord.media.length, 2);
  assert.deepEqual(carouselRecord.media.map((media) => media.type), ['image', 'video']);
  assert.equal(carouselRecord.media[1].carousel_index, 1);
  assert.equal(carouselRecord.collaborators[0].username, 'collaborator');
});

test('parseProfileMetadata extracts counts, identity, biography and links', () => {
  const profile = parseProfileMetadata({
    username: 'example.account',
    title: '(2) Instagram',
    description: '1.2M Followers, 95 Following, 4,860 Posts - Example Account (@example.account) on Instagram: "A synthetic biography"',
    imageUrl: 'https://cdn.example/profile.jpg',
    links: ['https://example.com', 'https://example.com'],
    user: {
      pk: '42',
      username: 'example.account',
      full_name: 'Example Account',
      is_private: false,
      is_verified: true,
    },
  });

  assert.equal(profile.platform_id, '42');
  assert.equal(profile.full_name, 'Example Account');
  assert.equal(profile.biography, 'A synthetic biography');
  assert.equal(profile.metrics.followers, 1_200_000);
  assert.equal(profile.metrics.following, 95);
  assert.equal(profile.metrics.posts, 4860);
  assert.deepEqual(profile.external_urls, ['https://example.com']);
  assert.equal(profile.is_verified, true);
});
