import {lstat,readFile,open,unlink} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {join} from 'node:path';
import {stateDir} from './state.mjs';
const exec=promisify(execFile);
const config=join(stateDir,'mail-wake.json');
const hold=join(stateDir,'mail-wake.hold');
const script=fileURLToPath(new URL('./mail-wake.py',import.meta.url));
const python=process.env.MUSE_BRIDGE_PYTHON || 'python3';
export const EMAIL_COOLDOWN_MS=600000;
export function emailWakeEligible(state,errorStatus){return state==='SUSPENDED'&&errorStatus===422;}
export async function emailEnabled(path=config){
 try{const s=await lstat(path);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0)return false;const c=JSON.parse(await readFile(path,'utf8'));return c.enabled===true&&typeof c.sender==='string'&&/^[A-Za-z0-9._+%-]+@gmail\.com$/i.test(c.sender)&&typeof c.recipient==='string'&&/^[A-Za-z0-9._+%-]+@muse\.ai$/i.test(c.recipient);}catch{return false;}
}
// Reserve before SMTP even if the request is cancelled or the result uncertain.
// A fresh observed RUNNING connection is the only early reset. No repeated email during a held suspension.
export async function reserveEmail(path=hold,now=Date.now(),ttl=EMAIL_COOLDOWN_MS){
 for(let i=0;i<2;i++){
  let fd;try{fd=await open(path,'wx',0o600);await fd.writeFile(String(now));return true;}catch(e){if(e.code!=='EEXIST')throw e;
   const s=await lstat(path);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0)throw new Error('unsafe hold');
   const raw=await readFile(path,'utf8');const n=Number(raw);if(!raw.trim()||!Number.isFinite(n)||now-Math.max(n,s.mtimeMs)<ttl)return false;
   await unlink(path).catch(e=>{if(e.code!=='ENOENT')throw e;});
  }finally{await fd?.close();}
 }
 return false;
}
export async function clearEmailHold(path=hold){await unlink(path).catch(e=>{if(e.code!=='ENOENT')throw e;});}
async function sendEmail(signal){
 try{const r=await exec(python,[script],{signal,timeout:30000,maxBuffer:4096});return JSON.parse(r.stdout).ok===true;}catch{return false;}
}
// Per real request, never background keepalive. Only after a confirmed suspended VM
// and the SDK device wake's permission rejection; never on quota/rate limits.
export async function wakeByEmail(account,vm,signal,{enabled=emailEnabled,reserve=reserveEmail,send=sendEmail,wait=delay,now=()=>Date.now(),maxWait=90000}={}){
 if(!await enabled())return {status:'disabled'};
 signal.throwIfAborted();
 const fresh=(await account.listVMs()).find(x=>x.id===vm.id);
 if(fresh?.state==='RUNNING')return {status:'running'};
 if(fresh?.state!=='SUSPENDED')return {status:'not-suspended'};
 let accepted=null;
 if(await reserve()){accepted=await send(signal);}
 const deadline=now()+maxWait;
 do{
  signal.throwIfAborted();
  const selected=(await account.listVMs()).find(x=>x.id===vm.id);
  if(selected?.state==='RUNNING')return {status:'running'};
  if(!selected)return {status:'unavailable'};
  if(now()>=deadline)break;
  await wait(Math.min(5000,Math.max(1,deadline-now())),undefined,{signal});
 }while(now()<=deadline);
 return {status:accepted===true?'sent-not-awake':accepted===false?'unconfirmed':'held'};
}
