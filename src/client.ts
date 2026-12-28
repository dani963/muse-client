import { MuseAccount, NOISE_HOST, object, requiredString } from './api.js';
import type { AccountOptions, MuseVM } from './api.js';
import { NoiseConnection } from './connection.js';
import { MuseError, MuseHttpError, MuseProtocolError } from './errors.js';
import { decodeChatEvents } from './events.js';
import type { ChatEvent } from './events.js';
import { ReplayScope } from './turn.js';
import type { TurnEvent } from './turn.js';
import { followTurn } from './turn-stream.js';
import type { ChatOptions } from './turn-stream.js';
import { chatRequest } from './message.js';
import type { MessageOptions } from './message.js';
export type { ChatOptions } from './turn-stream.js';
export type { ChatEvent } from './events.js';

export interface ChatAcknowledgement {
  messageId: string;
  replyToMessageId?: string;
  raw: Record<string, unknown>;
}
export interface ConnectOptions extends AccountOptions {
  vmId?: string;
  /** Called after discovery, before each WebSocket attempt, including when the connection later fails. */
  onVMSelected?: (vm: Omit<MuseVM, 'authToken'>, account: MuseAccount) => void;
}
export interface SendOptions extends MessageOptions { signal?: AbortSignal }
export interface SubscribeOptions { sessionId?: string; signal?: AbortSignal }

export interface HistoryOptions {
  /** Requested recent history size, at most six rows to bound large transcripts. */
  limit?: 2 | 4 | 6;
  signal?: AbortSignal;
}

export interface HistoryMessage {
  event_name: 'message.user' | 'message.assistant';
  seq: number;
  payload: Record<string, unknown>;
}

export interface ChatHistory {
  /** Message rows only, each verified against the requested session. */
  chat_events: HistoryMessage[];
}

/** A chat connection to a Muse VM. No local shell commands are registered. */
export class MuseClient {
  private readonly replayScope = new ReplayScope();
  private readonly ownedChats = new Set<string>();
  private constructor(
    private readonly connection: NoiseConnection,
    public readonly vm: Omit<MuseVM, 'authToken'>,
  ) {}

  static async connect(options: ConnectOptions): Promise<MuseClient> {
    const account = new MuseAccount(options);
    for (let attempt = 0; ; attempt++) {
      const vms = await account.listVMs();
      const preferred = account.credentials.preferredVmId;
      const vm = options.vmId ? vms.find((v) => v.id === options.vmId)
        : vms.find((v) => v.id === preferred) ?? vms.find((v) => v.isDefault) ?? vms[0];
      if (!vm) throw new MuseError(options.vmId ? 'Requested Muse VM was not found' : 'No Muse VM available');
      const host = account.credentials.noiseHost || NOISE_HOST;
      const { authToken, ...publicVM } = vm;
      options.onVMSelected?.({ ...publicVM }, account);
      const url = `wss://${host}/v1/noise?vm_id=${encodeURIComponent(vm.id)}`;
      try {
        const connection = await NoiseConnection.connect(url, authToken);
        return new MuseClient(connection, publicVM);
      } catch (error) {
        // Edge credentials can expire separately from the device token.
        if (attempt === 0 && error instanceof MuseHttpError && [401, 403].includes(error.status)) continue;
        throw error;
      }
    }
  }

  async sendMessage(message: string, options: SendOptions = {}): Promise<ChatAcknowledgement> {
    const timeout = AbortSignal.timeout(60000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    signal.throwIfAborted();
    const body = await chatRequest(message, options);
    signal.throwIfAborted();
    const response = await this.connection.open('/chat/stream', body, { signal });
    try {
      if (response.status < 200 || response.status >= 300) throw new MuseHttpError(response.status, '/chat/stream');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new MuseProtocolError('Chat acknowledgement exceeds size limit');
        chunks.push(chunk);
      }
      const raw = object(JSON.parse(Buffer.concat(chunks).toString()));
      const result = object(raw.result ?? raw);
      return { messageId: requiredString(result.message_id, 'message acknowledgement ID'),
        replyToMessageId: typeof result.reply_to_message_id === 'string' ? result.reply_to_message_id : undefined, raw };
    } finally { response.close(); }
  }

  /** Follow one request through its replies. Side chats must already exist.
   * Only bound replies are yielded; ownsChat allows parentless replies in an exclusive side chat.
   */
  async *chat(message: string, options: ChatOptions = {}): AsyncGenerator<TurnEvent> {
    const owned = options.ownsChat ? options.sessionId : undefined;
    if (owned && this.ownedChats.has(owned)) throw new MuseError('An owned chat already has an active turn');
    if (owned) this.ownedChats.add(owned);
    try {
      yield* followTurn(this, message, { ...options, replayScope: options.replayScope ?? this.replayScope });
    } finally {
      if (owned) this.ownedChats.delete(owned);
    }
  }

  /** Opens the subscription before resolving; call this before sendMessage().
   * Events may include activity from other clients. This is not a per-turn stream.
   */
  async subscribe(options: SubscribeOptions = {}): Promise<AsyncIterable<ChatEvent> & { close(): void }> {
    const response = await this.connection.open('/chat/subscribe', options.sessionId ? { session_id: options.sessionId } : {}, options);
    if (response.status < 200 || response.status >= 300) {
      response.close();
      throw new MuseHttpError(response.status, '/chat/subscribe');
    }
    let consumed = false;
    return {
      close: response.close,
      [Symbol.asyncIterator]: async function* () {
        if (consumed) throw new MuseError('Subscription supports one consumer');
        consumed = true;
        try {
          yield* decodeChatEvents(response.body);
        } finally { response.close(); }
      },
    };
  }

  /** Read recent message rows from an explicitly named side chat without sending a turn.
   * Useful after a disconnect: callers must still correlate the rows with their own request.
   */
  async history(sessionId: string, options: HistoryOptions = {}): Promise<ChatHistory> {
    if (typeof sessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sessionId)) {
      throw new MuseError('Invalid dedicated side chat ID');
    }
    const limit = options.limit ?? 6;
    if (![2, 4, 6].includes(limit)) throw new MuseError('Invalid history limit');
    const timeout = AbortSignal.timeout(60000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    signal.throwIfAborted();
    const query = new URLSearchParams({ session_id: sessionId, limit: String(limit), transcript_mode: 'messages' });
    const response = await this.connection.open('/chat/history?' + query, null, { method: 'GET', signal });
    try {
      if (response.status < 200 || response.status >= 300) throw new MuseHttpError(response.status, '/chat/history');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new MuseProtocolError('History exceeds size limit');
        chunks.push(chunk);
      }
      signal.throwIfAborted();
      let raw: Record<string, unknown>;
      try { raw = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))); }
      catch { throw new MuseProtocolError('Invalid history response'); }
      if (raw.ok === false) throw new MuseProtocolError('Muse history request was rejected');
      const rows = object(raw.result ?? raw).chat_events;
      if (!Array.isArray(rows)) throw new MuseProtocolError('Missing history message rows');
      const messages: HistoryMessage[] = [];
      for (const value of rows) {
        const row = object(value);
        if (row.event_name !== 'message.user' && row.event_name !== 'message.assistant') continue;
        const payload = object(row.payload);
        if (payload.session_id !== sessionId || typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq)) {
          throw new MuseProtocolError('History row does not match the requested session or sequence');
        }
        if (messages.length >= limit) throw new MuseProtocolError('History exceeds row limit');
        messages.push({ event_name: row.event_name, seq: row.seq, payload });
      }
      return { chat_events: messages };
    } finally { response.close(); }
  }

  close(): void { this.connection.close(); }
  [Symbol.dispose](): void { this.close(); }
}
