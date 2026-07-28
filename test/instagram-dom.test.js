import test from 'node:test';
import assert from 'node:assert/strict';

import {
  commentPageUrl,
  normalizeCommentCandidate,
  parseCommentPermalink,
  storySnapshotToRecord,
} from '../src/instagram/extract.js';

test('commentPageUrl uses the post detail route for reels and posts', () => {
  assert.equal(commentPageUrl({
    type: 'reels', shortcode: 'REEL456', url: 'https://www.instagram.com/reel/REEL456/',
  }), 'https://www.instagram.com/p/REEL456/');
  assert.equal(commentPageUrl({
    type: 'posts', shortcode: 'IMG123', url: 'https://www.instagram.com/p/IMG123/',
  }), 'https://www.instagram.com/p/IMG123/');
});

test('parseCommentPermalink accepts post and reel comment permalinks', () => {
  assert.deepEqual(parseCommentPermalink('/p/ABC123/c/18001/'), {
    route: 'p', shortcode: 'ABC123', commentId: '18001',
  });
  assert.deepEqual(parseCommentPermalink('https://www.instagram.com/reel/XYZ/c/18002/?x=1'), {
    route: 'reel', shortcode: 'XYZ', commentId: '18002',
  });
  assert.equal(parseCommentPermalink('/p/ABC123/'), null);
});

test('normalizeCommentCandidate builds stable comment records', () => {
  const record = normalizeCommentCandidate({
    permalink: '/p/ABC123/c/18001/',
    authorUsername: 'commenter.one',
    authorHref: '/commenter.one/',
    text: 'A useful comment\nSee translation',
    createdAt: '2026-07-27T18:47:58.000Z',
  }, {
    contentId: '1001',
    contentUrl: 'https://www.instagram.com/p/ABC123/',
  });

  assert.equal(record.comment_id, '18001');
  assert.equal(record.platform_id, '18001');
  assert.equal(record.parent_content_id, '1001');
  assert.equal(record.author.username, 'commenter.one');
  assert.equal(record.author.profile_url, 'https://www.instagram.com/commenter.one/');
  assert.equal(record.text, 'A useful comment');
  assert.equal(record.created_at, '2026-07-27T18:47:58.000Z');
});

test('normalizeCommentCandidate rejects unrelated or empty candidates', () => {
  assert.equal(normalizeCommentCandidate({ permalink: '/p/ABC123/', text: 'no id' }, {}), null);
  assert.equal(normalizeCommentCandidate({ permalink: '/p/ABC123/c/1/', text: ' ' }, {}), null);
});

test('storySnapshotToRecord normalizes image and video stories', () => {
  const image = storySnapshotToRecord({
    url: 'https://www.instagram.com/stories/example.account/3001/',
    image: { src: 'https://cdn.example/story.jpg', width: 1080, height: 1920, alt: 'Story alt' },
    video: null,
    text: 'Story overlay',
    time: '2026-07-27T19:00:00.000Z',
  }, { username: 'example.account' });
  const video = storySnapshotToRecord({
    url: 'https://www.instagram.com/stories/example.account/3002/',
    image: null,
    video: { src: 'https://cdn.example/story.mp4', poster: 'https://cdn.example/poster.jpg' },
    text: '',
    time: null,
  }, { username: 'example.account' });

  assert.equal(image.platform_id, '3001');
  assert.equal(image.media[0].type, 'image');
  assert.equal(image.media[0].width, 1080);
  assert.equal(video.platform_id, '3002');
  assert.equal(video.media[0].type, 'video');
  assert.equal(video.media[0].thumbnail_url, 'https://cdn.example/poster.jpg');
});

test('storySnapshotToRecord rejects slides outside the requested owner', () => {
  assert.equal(storySnapshotToRecord({
    url: 'https://www.instagram.com/stories/someone.else/3003/',
    image: { src: 'https://cdn.example/other.jpg' },
  }, { username: 'example.account' }), null);
});
