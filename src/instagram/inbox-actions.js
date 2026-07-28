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
      prepareReply: dependencies.prepareReply || (({ page, messageId }) => this.#prepareReply(page, messageId, input.threadId)),
    }));
  }

  async setReaction(input, dependencies = {}) {
    const threadId = stableId(input.threadId, 'threadId');
    const messageId = stableId(input.messageId, 'messageId');
    const emoji = input.emoji === null ? null : String(input.emoji || '').trim();
    if (emoji !== null && (!emoji || emoji.length > 32)) {
      throw new InboxActionError('inbox_action_invalid_reaction', 'emoji must be null or a non-empty value up to 32 characters.');
    }
    return this.#audited(input.clientRequestId, 'set_reaction', async () => {
      if (dependencies.mutate) {
        return this.#withMutation(dependencies,
          `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/items/${encodeURIComponent(messageId)}/reactions/`,
          { reaction_status: emoji === null ? 'deleted' : 'created', emoji: emoji || '' },
          { operation: emoji === null ? 'reaction_removed' : 'reaction_set', thread_id: threadId,
            message_id: messageId, emoji });
      }
      const selectedEmoji = emoji ?? this.#viewerReaction(threadId, messageId);
      return this.#withPage(dependencies, 'inbox-reaction', async (page) => {
        await this.#openThread(page, threadId);
        const group = await this.#renderedMessageGroup(page, messageId, threadId);
        await group.hover();
        const react = page.getByRole('button', { name: /^React to message from /i });
        if (await react.count() !== 1) {
          throw new InboxActionError('message_action_mapping_ambiguous', 'Expected exactly one rendered reaction control.');
        }
        await react.click();
        let choice = page.getByRole('dialog').getByRole('button', { name: selectedEmoji, exact: true });
        if (await choice.count() === 0) {
          const chooser = page.getByRole('dialog').getByRole('button', { name: 'Choose an emoji' });
          if (await chooser.count() !== 1) {
            throw new InboxActionError('instagram_reaction_picker_changed', 'Instagram’s emoji chooser was not found.');
          }
          await chooser.click();
          const search = page.getByRole('searchbox', { name: 'Search emoji' });
          if (await search.count() === 1) await search.fill(selectedEmoji);
          choice = page.getByRole('grid', { name: 'Emoji picker' }).getByRole('button', { name: selectedEmoji, exact: true });
        }
        if (await choice.count() === 0) {
          throw new InboxActionError('instagram_reaction_unavailable', `Instagram’s picker did not expose ${selectedEmoji}.`);
        }
        await choice.first().click();
        await page.waitForTimeout(500);
        return this.#submitted({ operation: emoji === null ? 'reaction_removed' : 'reaction_set',
          thread_id: threadId, message_id: messageId, emoji });
      });
    });
  }

  async setConversationState(input, dependencies = {}) {
    const threadId = stableId(input.threadId, 'threadId');
    const state = String(input.state || '').toLowerCase();
    if (!['read', 'unread'].includes(state)) {
      throw new InboxActionError('inbox_action_invalid_state', 'state must be read or unread.');
    }
    return this.#audited(input.clientRequestId, 'set_conversation_state', async () => {
      if (dependencies.mutate) {
        const conversation = this.database.getConversation(threadId, { limit: 1 });
        const messageId = conversation?.messages?.at(-1)?.message_id;
        const requestPath = state === 'read'
          ? `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/items/${encodeURIComponent(messageId)}/seen/`
          : `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/mark_unread/`;
        return this.#withMutation(dependencies, requestPath, {}, {
          operation: `marked_${state}`, thread_id: threadId, state,
        });
      }
      if (state === 'unread') {
        return this.#withMutation(dependencies,
          `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/mark_unread/`, {},
          { operation: 'marked_unread', thread_id: threadId, state });
      }
      return this.#withPage(dependencies, 'inbox-mark-read', async (page) => {
        await this.#openThread(page, threadId);
        await page.waitForTimeout(1200);
        return this.#submitted({ operation: 'marked_read', thread_id: threadId, state });
      });
    });
  }

  async handleRequest(input, dependencies = {}) {
    const threadId = stableId(input.threadId, 'threadId');
    const action = String(input.action || '').toLowerCase();
    if (!['accept', 'decline'].includes(action)) {
      throw new InboxActionError('inbox_action_invalid_request_action', 'action must be accept or decline.');
    }
    return this.#audited(input.clientRequestId, 'handle_message_request', async () => {
      if (dependencies.mutate) {
        const route = action === 'accept' ? 'approve' : 'decline';
        return this.#withMutation(dependencies, `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/${route}/`, {},
          { operation: `request_${action}ed`, thread_id: threadId, action });
      }
      return this.#withPage(dependencies, 'inbox-message-request', async (page) => {
        await this.#openThread(page, threadId);
        const control = action === 'accept'
          ? page.getByRole('button', { name: /^Accept$/i })
          : page.getByRole('button', { name: /^(Delete|Decline)$/i });
        if (await control.count() !== 1) {
          throw new InboxActionError('message_request_mapping_ambiguous',
            `Expected exactly one rendered ${action} control for message request ${threadId}.`);
        }
        await control.click();
        if (action === 'decline') {
          const confirmation = page.getByRole('dialog').getByRole('button', { name: /^(Delete|Decline)$/i });
          if (await confirmation.count() === 1) await confirmation.click();
        }
        await page.waitForTimeout(500);
        return this.#submitted({ operation: `request_${action}ed`, thread_id: threadId, action });
      });
    });
  }

  async #withPage(dependencies, purpose, callback) {
    const lease = await (dependencies.sessionManager || this.sessionManager).acquire({
      profileDir: dependencies.profileDir || this.profileDir,
      headless: dependencies.headless ?? this.headless,
      purpose,
    });
    try { return await callback(lease.page); } finally { await lease.release(); }
  }

  async #openThread(page, threadId) {
    await page.goto(`https://www.instagram.com/direct/t/${encodeURIComponent(threadId)}/`, {
      waitUntil: 'domcontentloaded', timeout: 60_000,
    });
    await page.waitForTimeout(1200);
    if (/\/accounts\/login/.test(page.url())) {
      throw new InboxActionError('instagram_auth_required', 'Instagram authentication is required. Run `npm run login`.');
    }
  }

  async #renderedMessageGroup(page, messageId, threadId = null) {
    const found = this.database.findMessage(messageId, threadId);
    if (found.matches !== 1) {
      throw new InboxActionError(found.matches === 0 ? 'message_not_found' : 'message_target_ambiguous',
        `Expected one synchronized message for ${messageId}, found ${found.matches}.`);
    }
    if (!found.message.text) {
      throw new InboxActionError('message_render_mapping_unsupported',
        'This message has no unique text fingerprint for fail-closed rendered mapping.');
    }
    const text = page.getByText(found.message.text, { exact: true });
    const matches = await text.count();
    if (matches !== 1) {
      throw new InboxActionError(matches === 0 ? 'message_not_rendered' : 'message_target_ambiguous',
        `Expected one rendered text fingerprint for ${messageId}, found ${matches}.`);
    }
    const group = text.locator('xpath=ancestor::*[@role="group"][1]');
    if (await group.count() !== 1) {
      throw new InboxActionError('message_action_mapping_ambiguous', 'The rendered message group could not be mapped uniquely.');
    }
    return group;
  }

  async #prepareReply(page, messageId, threadId = null) {
    const group = await this.#renderedMessageGroup(page, messageId, threadId);
    await group.hover();
    const reply = page.getByRole('button', { name: /^Reply to message from /i });
    if (await reply.count() !== 1) {
      throw new InboxActionError('message_action_mapping_ambiguous', 'Expected exactly one rendered Reply control.');
    }
    await reply.click();
  }

  #viewerReaction(threadId, messageId) {
    const conversation = this.database.getConversation(threadId, { limit: 1 });
    const viewerId = conversation?.participants.find((participant) => participant.is_viewer)?.platform_id;
    const found = this.database.findMessage(messageId, threadId).message;
    const reaction = found?.reactions.find((value) => value.sender_id === viewerId);
    if (!reaction?.emoji) {
      throw new InboxActionError('viewer_reaction_not_found', 'No synchronized viewer reaction exists to remove.');
    }
    return reaction.emoji;
  }

  #submitted(value) {
    return { platform: 'instagram', status: 'submitted', submitted_at: nowIso(), ...value };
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
    return this.#submitted(result);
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
