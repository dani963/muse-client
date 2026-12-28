import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { MuseClient, MuseHttpError, MuseProtocolError } from '../src/index.js';
import { NoiseConnection } from '../src/connection.js';
import type { MuseResponse } from '../src/connection.js';

const sessionId = '00000000-0000-4000-8000-000000000001';
const otherSession = '00000000-0000-4000-8000-000000000002';
const message = (id = sessionId) => ({
  event_name: 'message.assistant', seq: 2,
  payload: { session_id: id, message_id: 'test-reply', display_text: 'test-only' },
});

async function clientWith(t: TestContext, chunks: Buffer[], status = 200) {
  let opens = 0, closed = 0;
  let call: { path: string; body: unknown; method?: string; signal?: AbortSignal } | undefined;
  const connection = {
    async open(path: string, body: unknown, options: { method?: string; signal?: AbortSignal }): Promise<MuseResponse> {
      opens++;
      call = { path, body, ...options };
      return { status, close: () => { closed++; }, body: (async function* () { yield* chunks; })() };
    },
    close() {},
  };
  t.mock.method(NoiseConnection, 'connect', async () => connection as unknown as NoiseConnection);
  const client = await MuseClient.connect({
    credentials: { accessToken: 'test-only', refreshToken: 'test-only', deviceId: 'test-only' },
    fetch: async () => Response.json({ vm_list: [{ vm_id: 'vm', vm_name: 'Muse', vm_url: 'wss://example.test', vm_auth_token: 'test-only', default: true }] }),
  });
  return { client, get call() { return call; }, get opens() { return opens; }, get closed() { return closed; } };
}

test('reads an explicitly named session using one body-less GET, and returns only matching message rows', async (t) => {
  const response = { ok: true, result: { chat_events: [{ event_name: 'unrelated' }, message()] } };
  const encoded = Buffer.from(JSON.stringify(response));
  const stub = await clientWith(t, [encoded.subarray(0, 10), encoded.subarray(10)]);
  assert.deepEqual(await stub.client.history(sessionId, { limit: 4 }), { chat_events: [message()] });
  assert.equal(stub.opens, 1);
  assert.equal(stub.closed, 1);
  assert.equal(stub.call?.method, 'GET');
  assert.equal(stub.call?.body, null);
  const path = new URL(stub.call!.path, 'https://example.test');
  assert.equal(path.pathname, '/chat/history');
  assert.deepEqual(Object.fromEntries(path.searchParams), { session_id: sessionId, limit: '4', transcript_mode: 'messages' });
});

test('rejects invalid session IDs, oversized limits and cancellation before opening a request', async (t) => {
  const stub = await clientWith(t, []);
  for (const id of ['', 'main', 'a?session_id=other']) {
    await assert.rejects(stub.client.history(id), /side chat ID/);
  }
  await assert.rejects(stub.client.history(sessionId, { limit: 8 as 6 }), /history limit/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(stub.client.history(sessionId, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(stub.opens, 0);
});

test('rejects other sessions, malformed payloads and server-declared errors', async (t) => {
  for (const value of [
    { result: { chat_events: [message(otherSession)] } },
    { chat_events: [{ ...message(), seq: '2' }] },
    { ok: false, result: { chat_events: [message()] } },
    { chat_events: null },
    { chat_events: Array.from({ length: 7 }, () => message()) },
  ]) {
    const stub = await clientWith(t, [Buffer.from(JSON.stringify(value))]);
    await assert.rejects(stub.client.history(sessionId), MuseProtocolError);
    assert.equal(stub.closed, 1);
  }
});

test('closes on HTTP errors without replaying the request', async (t) => {
  const stub = await clientWith(t, [Buffer.from('test-only')], 503);
  await assert.rejects(stub.client.history(sessionId), (error) =>
    error instanceof MuseHttpError && error.status === 503 && error.endpoint === '/chat/history');
  assert.equal(stub.opens, 1);
  assert.equal(stub.closed, 1);
});

test('rejects malformed or oversized responses and releases their streams', async (t) => {
  for (const chunks of [
    [Buffer.from('{')],
    [Buffer.from('{"x":"'), Buffer.from([0xff]), Buffer.from('"}')],
    [Buffer.alloc(1024 * 1024), Buffer.alloc(1)],
  ]) {
    const stub = await clientWith(t, chunks);
    await assert.rejects(stub.client.history(sessionId), MuseProtocolError);
    assert.equal(stub.closed, 1);
  }
});
