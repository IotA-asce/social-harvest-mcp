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

test('MCP server exposes five annotated tools and structured capabilities', async () => {
  const { client, server } = await connectedServer();
  try {
    const listing = await client.listTools();
    assert.deepEqual(listing.tools.map((tool) => tool.name), [
      'social_capabilities',
      'instagram_start_export',
      'social_export_status',
      'social_read_export',
      'social_list_export_files',
    ]);
    const capabilitiesTool = listing.tools.find((tool) => tool.name === 'social_capabilities');
    assert.equal(capabilitiesTool.annotations.readOnlyHint, true);

    const result = await client.callTool({ name: 'social_capabilities', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.platforms.instagram.status, 'supported');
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
