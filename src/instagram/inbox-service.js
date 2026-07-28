import { InboxDatabase } from '../core/inbox-database.js';
import { syncInstagramInbox } from './inbox-sync.js';

export class InboxServiceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InboxServiceError';
    this.code = code;
    this.details = details;
  }
}

export class InstagramInboxService {
  constructor({ inboxDir = './inbox-data', database = null, sync = syncInstagramInbox,
    syncDependencies = {} } = {}) {
    this.database = database || new InboxDatabase({ rootDir: inboxDir });
    this.ownsDatabase = !database;
    this.syncImplementation = sync;
    this.syncDependencies = syncDependencies;
    this.closed = false;
  }

  async sync(options = {}, hooks = {}) {
    this.#open();
    return this.syncImplementation({ ...options, inboxDir: this.database.rootDir }, hooks, {
      ...this.syncDependencies,
      database: this.database,
    });
  }

  listConversations(options = {}) {
    this.#open();
    return this.database.listConversations(options);
  }

  getConversation(threadId, options = {}) {
    this.#open();
    const conversation = this.database.getConversation(threadId, options);
    if (!conversation) {
      throw new InboxServiceError('conversation_not_found', `No synchronized Instagram conversation has thread ID ${threadId}.`);
    }
    return conversation;
  }

  searchMessages(options = {}) {
    this.#open();
    return this.database.searchMessages(options);
  }

  listEvents(options = {}) {
    this.#open();
    return { events: this.database.listEvents(options) };
  }

  acknowledgeEvents(options = {}) {
    this.#open();
    if ((!Array.isArray(options.eventIds) || options.eventIds.length === 0) && !options.throughEventId) {
      throw new InboxServiceError('event_ack_target_required', 'Provide eventIds or throughEventId.');
    }
    return this.database.acknowledgeEvents(options);
  }

  purge(options = {}) {
    this.#open();
    if (options.confirm !== true) {
      throw new InboxServiceError('purge_confirmation_required', 'Set confirm=true to permanently purge synchronized inbox data.');
    }
    return this.database.purge(options);
  }

  integrityCheck() {
    this.#open();
    return this.database.integrityCheck();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDatabase) this.database.close();
  }

  #open() {
    if (this.closed) throw new InboxServiceError('inbox_service_closed', 'The Instagram inbox service is closed.');
  }
}
