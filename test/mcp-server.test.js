import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createSocialHarvestServer } from '../src/mcp-server.js';

async function connectedServer(options = {}) {
  const server = createSocialHarvestServer(options);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

test('MCP server exposes direct-message capture with explicit annotations', async () => {
  const { client, server } = await connectedServer();
  try {
    const listing = await client.listTools();
    assert.deepEqual(listing.tools.map((tool) => tool.name), [
      'social_capabilities',
      'instagram_start_export',
      'instagram_start_inbox_sync',
      'social_job_status',
      'social_export_status',
      'instagram_send_message',
      'instagram_get_messages',
      'instagram_list_conversations',
      'instagram_get_conversation',
      'instagram_search_messages',
      'instagram_set_message_reaction',
      'instagram_set_conversation_state',
      'instagram_handle_message_request',
      'instagram_start_inbox_monitor',
      'instagram_inbox_monitor_status',
      'instagram_stop_inbox_monitor',
      'instagram_list_inbox_events',
      'instagram_ack_inbox_events',
      'instagram_purge_inbox_data',
      'social_read_export',
      'social_list_export_files',
    ]);
    const capabilitiesTool = listing.tools.find((tool) => tool.name === 'social_capabilities');
    assert.equal(capabilitiesTool.annotations.readOnlyHint, true);

    const result = await client.callTool({ name: 'social_capabilities', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.platforms.instagram.status, 'supported');
    assert.equal(result.structuredContent.platforms.instagram.features.direct_message_history, true);

    const directTool = listing.tools.find((tool) => tool.name === 'instagram_get_messages');
    assert.equal(directTool.annotations.readOnlyHint, false);
    assert.equal(directTool.annotations.destructiveHint, false);
    const sendTool = listing.tools.find((tool) => tool.name === 'instagram_send_message');
    assert.equal(sendTool.annotations.readOnlyHint, false);
    assert.equal(sendTool.annotations.idempotentHint, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test('MCP inbox surface delegates bounded reads, immediate actions, monitor lifecycle, events, and purge', async () => {
  const calls = [];
  const inboxService = {
    sync: async (args, hooks) => { hooks.onProgress?.({ stage: 'fixture-sync' }); return { folders: args.folders }; },
    listConversations: (args) => ({ conversations: [{ thread_id: 'thread-1', folder: args.folder }], has_more: false }),
    getConversation: (threadId) => ({ thread: { thread_id: threadId }, messages: [] }),
    searchMessages: (args) => ({ matches: [{ message_id: 'message-1', text: args.query }], has_more: false }),
    listEvents: () => ({ events: [{ event_id: 1 }] }),
    acknowledgeEvents: () => ({ acknowledged: 1 }),
    purge: (args) => ({ removed_threads: args.threadId ? 1 : 0 }),
    close() {},
  };
  const inboxActions = {
    send: async (args) => ({ status: 'submitted', thread_id: args.threadId, recipient: args.username }),
    setReaction: async (args) => { calls.push(['reaction', args.emoji]); return { status: 'submitted' }; },
    setConversationState: async (args) => { calls.push(['state', args.state]); return { status: 'submitted' }; },
    handleRequest: async (args) => { calls.push(['request', args.action]); return { status: 'submitted' }; },
  };
  let monitorState = 'stopped';
  const inboxMonitor = {
    async start() { monitorState = 'running'; return this.status(); },
    status() { return { status: monitorState }; },
    async stop() { monitorState = 'stopped'; return this.status(); },
  };
  const { client, server } = await connectedServer({ inboxService, inboxActions, inboxMonitor });
  try {
    const listed = await client.callTool({ name: 'instagram_list_conversations', arguments: { folder: 'general' } });
    assert.equal(listed.structuredContent.conversations[0].folder, 'general');
    const conversation = await client.callTool({ name: 'instagram_get_conversation', arguments: { threadId: 'thread-1' } });
    assert.equal(conversation.structuredContent.thread.thread_id, 'thread-1');
    const search = await client.callTool({ name: 'instagram_search_messages', arguments: { query: 'fixture' } });
    assert.equal(search.structuredContent.matches[0].text, 'fixture');
    await client.callTool({ name: 'instagram_set_message_reaction', arguments: {
      threadId: 'thread-1', messageId: 'message-1', emoji: '🔥', clientRequestId: 'reaction-1',
    } });
    await client.callTool({ name: 'instagram_set_conversation_state', arguments: {
      threadId: 'thread-1', state: 'unread',
    } });
    await client.callTool({ name: 'instagram_handle_message_request', arguments: {
      threadId: 'thread-1', action: 'accept',
    } });
    assert.deepEqual(calls, [['reaction', '🔥'], ['state', 'unread'], ['request', 'accept']]);
    assert.equal((await client.callTool({ name: 'instagram_start_inbox_monitor', arguments: {} })).structuredContent.status, 'running');
    assert.equal((await client.callTool({ name: 'instagram_inbox_monitor_status', arguments: {} })).structuredContent.status, 'running');
    assert.equal((await client.callTool({ name: 'instagram_stop_inbox_monitor', arguments: {} })).structuredContent.status, 'stopped');
    assert.equal((await client.callTool({ name: 'instagram_list_inbox_events', arguments: {} })).structuredContent.events[0].event_id, 1);
    assert.equal((await client.callTool({ name: 'instagram_ack_inbox_events', arguments: { eventIds: [1] } })).structuredContent.acknowledged, 1);
    assert.equal((await client.callTool({ name: 'instagram_purge_inbox_data', arguments: {
      threadId: 'thread-1', confirm: true,
    } })).structuredContent.removed_threads, 1);

    const started = await client.callTool({ name: 'instagram_start_inbox_sync', arguments: { downloadMedia: false } });
    await new Promise((resolve) => setImmediate(resolve));
    const status = await client.callTool({ name: 'social_job_status', arguments: { jobId: started.structuredContent.job_id } });
    assert.equal(status.structuredContent.kind, 'instagram_inbox_sync');
    assert.equal(status.structuredContent.status, 'completed');
  } finally {
    await client.close();
    await server.close();
  }
});

test('MCP send tool delegates an explicit immediate send and returns structured parts', async () => {
  const sendMessage = async (args) => ({
    recipient: args.username,
    parts: [{ type: 'text', status: 'submitted' }],
  });
  const { client, server } = await connectedServer({ sendMessage });
  try {
    const result = await client.callTool({
      name: 'instagram_send_message',
      arguments: { username: 'fixture.friend', text: 'fixture text' },
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.recipient, 'fixture.friend');
    assert.equal(result.structuredContent.parts[0].status, 'submitted');
  } finally {
    await client.close();
    await server.close();
  }
});

test('MCP message capture returns a bounded injected result', async () => {
  const captureMessages = async (args) => ({
    manifest: { status: 'completed', target: args.username },
    messages: [{ message_id: 'fixture-message' }],
    messages_saved: 1,
  });
  const { client, server } = await connectedServer({ captureMessages });
  try {
    const result = await client.callTool({
      name: 'instagram_get_messages',
      arguments: { username: 'fixture.friend', limit: 10 },
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.manifest.target, 'fixture.friend');
    assert.equal(result.structuredContent.messages.length, 1);
  } finally {
    await client.close();
    await server.close();
  }
});

test('MCP status returns a structured error for unknown jobs', async () => {
  const { client, server } = await connectedServer();
  try {
    const result = await client.callTool({
      name: 'social_export_status',
      arguments: { jobId: '2f1bfae8-2ad0-4bf2-bff0-51ba7846f636' },
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'job_not_found');
  } finally {
    await client.close();
    await server.close();
  }
});

test('MCP export job transitions to completed with injected scraper', async () => {
  const scrape = async (args, hooks) => {
    hooks.onProgress({ stage: 'fixture' });
    return { manifest: { status: 'completed', target: args.username }, files: [] };
  };
  const { client, server } = await connectedServer({ scrape });
  try {
    const started = await client.callTool({
      name: 'instagram_start_export',
      arguments: { username: 'example.account' },
    });
    const jobId = started.structuredContent.job_id;
    await new Promise((resolve) => setImmediate(resolve));
    const status = await client.callTool({
      name: 'social_export_status',
      arguments: { jobId },
    });
    assert.equal(status.structuredContent.status, 'completed');
    assert.equal(status.structuredContent.result.manifest.target, 'example.account');
  } finally {
    await client.close();
    await server.close();
  }
});

test('MCP export job captures synchronous scraper failures', async () => {
  const { client, server } = await connectedServer({
    scrape: () => { throw new Error('fixture failure'); },
  });
  try {
    const started = await client.callTool({
      name: 'instagram_start_export',
      arguments: { username: 'example.account' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const status = await client.callTool({
      name: 'social_export_status',
      arguments: { jobId: started.structuredContent.job_id },
    });
    assert.equal(status.structuredContent.status, 'failed');
    assert.equal(status.structuredContent.error.message, 'fixture failure');
  } finally {
    await client.close();
    await server.close();
  }
});
