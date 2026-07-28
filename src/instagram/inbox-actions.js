import { nowIso } from '../core/utils.js';
import { sendInstagramMessage } from './direct.js';
import { instagramSessionManager } from './session-manager.js';

export class InboxActionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InboxActionError';
    this.code = code;
    this.details = details;
  }
}

function stableId(value, name) {
  const normalized = String(value || '').trim();
  if (!/^[a-zA-Z0-9._:-]{1,200}$/.test(normalized)) {
    throw new InboxActionError('inbox_action_invalid_target', `${name} is required and contains unsupported characters.`);
  }
  return normalized;
}

export function createInstagramMutationRequest(page) {
  return async (requestPath, fields = {}) => {
    const response = await page.evaluate(async ({ path, bodyFields }) => {
      const csrf = document.cookie.split('; ').find((value) => value.startsWith('csrftoken='))?.split('=').slice(1).join('=') || '';
      const body = new URLSearchParams();
      for (const [key, value] of Object.entries(bodyFields)) {
        if (value !== null && value !== undefined) body.set(key, String(value));
      }
      const result = await fetch(new URL(path, location.origin), {
        method: 'POST', credentials: 'include', body,
        headers: { 'x-csrftoken': decodeURIComponent(csrf), 'x-ig-app-id': '936619743392459',
          'x-requested-with': 'XMLHttpRequest' },
      });
      let payload = null;
      try { payload = await result.json(); } catch {}
      return { ok: result.ok, status: result.status, payload };
    }, { path: requestPath, bodyFields: fields });
    if ([401, 403].includes(response.status)) {
      throw new InboxActionError('instagram_auth_required', 'Instagram authentication is required. Run `npm run login`.');
    }
    if (!response.ok || (response.payload?.status && response.payload.status !== 'ok')) {
      throw new InboxActionError('inbox_action_rejected', `Instagram rejected the inbox action (HTTP ${response.status}).`,
        { http_status: response.status, response_status: response.payload?.status || null });
    }
    return response.payload || { status: 'ok' };
  };
}

export class InstagramInboxActions {
  constructor({ database, sessionManager = instagramSessionManager, sendMessage = sendInstagramMessage,
    profileDir = './.playwright-profile/instagram', headless = true } = {}) {
    if (!database) throw new TypeError('InstagramInboxActions requires a database.');
    this.database = database;
    this.sessionManager = sessionManager;
    this.sendMessage = sendMessage;
    this.profileDir = profileDir;
    this.headless = headless;
  }

  async send(input, dependencies = {}) {
    return this.#audited(input.clientRequestId, 'send_message', async () => this.sendMessage(input, {}, {
      sessionManager: dependencies.sessionManager || this.sessionManager,
      ...dependencies,
    }));
  }

  async setReaction(input, dependencies = {}) {
    const threadId = stableId(input.threadId, 'threadId');
    const messageId = stableId(input.messageId, 'messageId');
    const emoji = input.emoji === null ? null : String(input.emoji || '').trim();
    if (emoji !== null && (!emoji || emoji.length > 32)) {
      throw new InboxActionError('inbox_action_invalid_reaction', 'emoji must be null or a non-empty value up to 32 characters.');
    }
    return this.#audited(input.clientRequestId, 'set_reaction', async () => this.#withMutation(dependencies,
      `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/items/${encodeURIComponent(messageId)}/reactions/`,
      { reaction_status: emoji === null ? 'deleted' : 'created', emoji: emoji || '' },
      { operation: emoji === null ? 'reaction_removed' : 'reaction_set', thread_id: threadId,
        message_id: messageId, emoji }));
  }

  async setConversationState(input, dependencies = {}) {
    const threadId = stableId(input.threadId, 'threadId');
    const state = String(input.state || '').toLowerCase();
    if (!['read', 'unread'].includes(state)) {
      throw new InboxActionError('inbox_action_invalid_state', 'state must be read or unread.');
    }
    let requestPath = `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/mark_unread/`;
    if (state === 'read') {
      const conversation = this.database.getConversation(threadId, { limit: 1 });
      const messageId = conversation?.messages?.at(-1)?.message_id;
      if (!messageId) throw new InboxActionError('conversation_not_found', `No synchronized messages exist for thread ${threadId}.`);
      requestPath = `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/items/${encodeURIComponent(messageId)}/seen/`;
    }
    return this.#audited(input.clientRequestId, 'set_conversation_state', async () => this.#withMutation(
      dependencies, requestPath, {}, { operation: `marked_${state}`, thread_id: threadId, state }));
  }

  async handleRequest(input, dependencies = {}) {
    const threadId = stableId(input.threadId, 'threadId');
    const action = String(input.action || '').toLowerCase();
    if (!['accept', 'decline'].includes(action)) {
      throw new InboxActionError('inbox_action_invalid_request_action', 'action must be accept or decline.');
    }
    const route = action === 'accept' ? 'approve' : 'decline';
    return this.#audited(input.clientRequestId, 'handle_message_request', async () => this.#withMutation(
      dependencies, `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/${route}/`, {},
      { operation: `request_${action}ed`, thread_id: threadId, action }));
  }

  async #withMutation(dependencies, requestPath, fields, result) {
    if (dependencies.mutate) {
      await dependencies.mutate(requestPath, fields);
    } else {
      const lease = await (dependencies.sessionManager || this.sessionManager).acquire({
        profileDir: dependencies.profileDir || this.profileDir,
        headless: dependencies.headless ?? this.headless,
        purpose: 'inbox-action',
      });
      try {
        await lease.page.goto('https://www.instagram.com/direct/inbox/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await lease.page.waitForTimeout(500);
        await createInstagramMutationRequest(lease.page)(requestPath, fields);
      } finally {
        await lease.release();
      }
    }
    return { platform: 'instagram', status: 'submitted', submitted_at: nowIso(), ...result };
  }

  async #audited(clientRequestId, operation, callback) {
    if (!clientRequestId) return callback();
    const requestId = stableId(clientRequestId, 'clientRequestId');
    const started = this.database.beginMutation(requestId, operation);
    if (!started.inserted) {
      if (started.mutation.operation !== operation) {
        throw new InboxActionError('client_request_id_conflict', 'clientRequestId was already used for another operation.');
      }
      if (started.mutation.status === 'pending') {
        throw new InboxActionError('mutation_in_progress', 'A mutation with this clientRequestId is still pending.');
      }
      if (started.mutation.status === 'failed') {
        throw new InboxActionError('mutation_previously_failed', 'This clientRequestId previously failed.', {
          previous_error: started.mutation.error,
        });
      }
      return { ...started.mutation.result, idempotent_replay: true, client_request_id: requestId };
    }
    try {
      const result = await callback();
      this.database.completeMutation(requestId, { status: 'submitted', result });
      return { ...result, client_request_id: requestId, idempotent_replay: false };
    } catch (error) {
      this.database.completeMutation(requestId, { status: 'failed', error: {
        code: error.code || 'inbox_action_failed', message: error.message || String(error),
      } });
      throw error;
    }
  }
}
