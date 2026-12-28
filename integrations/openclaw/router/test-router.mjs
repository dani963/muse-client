import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHmac} from 'node:crypto';
import plugin from './index.mjs';

test('router produces distinct stable session identities without exposing the key',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'muse-router-test-'));
 const previous=process.env.MUSE_BRIDGE_STATE_DIR;
 try{
  const key='a'.repeat(64);await writeFile(join(dir,'key'),key,{mode:0o600});process.env.MUSE_BRIDGE_STATE_DIR=dir;
  let provider;plugin.register({registerProvider:p=>{provider=p}});
  assert.equal(provider.id,'muse-direct');assert.deepEqual(provider.resolveTransportTurnState({}),{});
  const resolve=sessionId=>provider.resolveTransportTurnState({sessionId}).headers['X-Muse-Session'];
  assert.equal(resolve('session-a'),createHmac('sha256',key).update('muse-direct:session-a').digest('hex'));
  assert.notEqual(resolve('session-a'),resolve('session-b'));assert.notEqual(resolve('session-a'),key);
 }finally{if(previous===undefined)delete process.env.MUSE_BRIDGE_STATE_DIR;else process.env.MUSE_BRIDGE_STATE_DIR=previous;await rm(dir,{recursive:true,force:true});}
});
