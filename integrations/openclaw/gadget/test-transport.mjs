import {test} from 'node:test';import assert from 'node:assert/strict';import {selectFinal,wakeRejection,wakeDelay} from './transport.mjs';
const sid='12345678-1234-1234-1234-123456789012',mark='abcdef0123456789abcdef0123456789';
const u=(seq=1,m=mark)=>({event_name:'message.user',seq,payload:{session_id:sid,role:'user',display_text:`[OPENCLAW REQUEST ${m}]\nprueba`,message_id:'user'+seq}});
const a=(seq,status='completed',text='{"answer":"ok"}',metadata={})=>({event_name:'message.assistant',seq,payload:{session_id:sid,role:'assistant',message_id:'assistant'+seq,display_text:text,status,display_text_ready:true,metadata}});
const h=(...chat_events)=>({result:{chat_events}});
test('anchored final',()=>assert.equal(selectFinal(h(u(),a(2)),sid,mark).text,'{"answer":"ok"}'));
test('old or missing marker is not a reply',()=>assert.equal(selectFinal(h(u(1,'old'),a(2)),sid,mark),null));
test('commentary is ignored',()=>assert.equal(selectFinal(h(u(),a(2,'completed','working',{message_kind:'commentary'})),sid,mark),null));
test('incomplete latest row prevents old completion',()=>assert.equal(selectFinal(h(u(),a(2),a(3,'running')),sid,mark),null));
test('another user turn blocks',()=>assert.throws(()=>selectFinal(h(u(),a(2),u(3,'different')),sid,mark)));
test('wrong session fails closed',()=>assert.throws(()=>selectFinal(h(u(),{...a(2),payload:{...a(2).payload,session_id:'other'}}),sid,mark)));

test('unauthorized wake is user-actionable and non-transient',()=>{for(const status of [401,403]){const e=wakeRejection(status);assert.equal(e.status,422);assert.match(e.message,/Abre Muse/);}assert.equal(wakeRejection(429).status,429);assert.equal(wakeRejection(503).status,503);});

test("wake hold respects refused wake and retry-after",()=>{assert.equal(wakeDelay(401,null,0,0),600000);assert.equal(wakeDelay(404,null,0,0.2),630000);assert.equal(wakeDelay(429,"120",0,0),120000);assert.equal(wakeDelay(503,"1",0,0),30000);assert.equal(wakeDelay(429,null,0,0),60000);});
