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
      'instagram_send_message',
      'instagram_get_messages',
      'social_export_status',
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
