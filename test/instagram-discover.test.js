import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  buildPaginationForm,
  discoverContentUrls,
  parseTimelinePayload,
} from '../src/instagram/discover.js';

const timeline = JSON.parse(fs.readFileSync(
  new URL('./fixtures/instagram-profile-timeline.json', import.meta.url),
  'utf8',
));

function profileRequestForm() {
  return new URLSearchParams({
    fb_api_req_friendly_name: 'PolarisProfilePostsQuery',
    fb_dtsg: 'fixture-token',
    lsd: 'fixture-lsd',
    doc_id: 'fixture-document',
    variables: JSON.stringify({
      data: { count: 12, include_relationship_info: true },
      username: 'example.account',
    }),
  });
}

test('parseTimelinePayload returns normalized unique items and profile user', () => {
  const parsed = parseTimelinePayload(timeline);
  assert.deepEqual(parsed.items.map((item) => item.shortcode), ['IMG123', 'REEL456', 'CAR789']);
  assert.equal(parsed.profileUser.username, 'example.account');
  assert.equal(parsed.pageInfo.end_cursor, 'cursor-1');
  assert.equal(parsed.pageInfo.has_next_page, true);
});

test('buildPaginationForm places Relay cursor at the top level', () => {
  const form = buildPaginationForm(profileRequestForm(), 'cursor-2', 24);
  const variables = JSON.parse(form.get('variables'));

  assert.equal(variables.after, 'cursor-2');
  assert.equal(variables.before, null);
  assert.equal(variables.first, 24);
  assert.equal(variables.last, null);
  assert.equal(variables.data.count, 24);
  assert.equal(form.get('fb_dtsg'), 'fixture-token');
});

test('discoverContentUrls paginates the captured authenticated request and respects limits', async () => {
  const nextTimeline = structuredClone(timeline);
  nextTimeline.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges = [
    {
      node: {
        code: 'NEXT001',
        pk: '2001',
        media_type: 1,
        product_type: 'feed',
        user: { pk: '42', username: 'example.account' },
      },
    },
    {
      node: {
        code: 'NEXT002',
        pk: '2002',
        media_type: 2,
        product_type: 'clips',
        user: { pk: '42', username: 'example.account' },
      },
    },
  ];
  nextTimeline.data.xdt_api__v1__feed__user_timeline_graphql_connection.page_info = {
    end_cursor: 'cursor-2',
    has_next_page: true,
  };

  const request = {
    postData: () => profileRequestForm().toString(),
    allHeaders: async () => ({
      'x-fb-lsd': 'fixture-lsd-header',
      'x-ig-app-id': 'fixture-app',
      cookie: 'must-not-be-forwarded',
    }),
  };
  const initialResponse = {
    url: () => 'https://www.instagram.com/graphql/query',
    request: () => request,
    json: async () => timeline,
  };
  const posts = [];
  const page = {
    waitForResponse: async () => initialResponse,
    goto: async () => {},
    waitForTimeout: async () => {},
    url: () => 'https://www.instagram.com/example.account/',
    context: () => ({
      request: {
        post: async (url, options) => {
          posts.push({ url, options });
          return {
            ok: () => true,
            status: () => 200,
            json: async () => nextTimeline,
          };
        },
      },
    }),
  };

  const result = await discoverContentUrls(page, {
    username: 'example.account',
    maxItems: 4,
    maxScrolls: 5,
    scrollDelayMs: 0,
  });

  assert.deepEqual(result.items.map((item) => item.shortcode), [
    'IMG123', 'REEL456', 'CAR789', 'NEXT001',
  ]);
  assert.equal(result.source, 'instagram_web_graphql');
  assert.equal(result.capped, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].options.headers.cookie, undefined);
  const variables = JSON.parse(posts[0].options.form.variables);
  assert.equal(variables.after, 'cursor-1');
});
