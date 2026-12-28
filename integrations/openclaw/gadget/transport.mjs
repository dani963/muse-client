import {MuseClient,MuseHttpError,finalReplyText} from '../../../dist/index.mjs';
import {loadAccountOptions} from '../../../dist/credentials.mjs';
import {lstat,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {stateDir} from './state.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {emailWakeEligible,wakeByEmail,clearEmailHold} from './wake-mail.mjs';
const dir=join(stateDir,'pairing');
class Failure extends Error {constructor(status,message){super(message);this.status=status;}}
const fail=(s,m)=>new Failure(s,m);
const holdFile=join(stateDir,'wake-hold.json');
export function wakeDelay(status,retryAfter,now=Date.now(),random=Math.random()){
 if([401,403,404].includes(status))return Math.ceil(600000*(1+0.25*random));
 let ms=30000;
 if(retryAfter&&/^\d+$/.test(retryAfter))ms=Math.max(ms,Number(retryAfter)*1000);
 else if(retryAfter&&Number.isFinite(Date.parse(retryAfter)))ms=Math.max(ms,Date.parse(retryAfter)-now);
 else if(status===429)ms=60000;
 return Math.ceil(Math.min(3600000,ms)*(1+0.25*random));
}
async function readHolds(){
 try{return JSON.parse(await readFile(holdFile,'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}
}
async function writeHolds(holds){
 const temp=holdFile+'.'+randomUUID()+'.tmp';
 try{await writeFile(temp,JSON.stringify(holds),{mode:0o600,flag:'wx'});await rename(temp,holdFile);}finally{await unlink(temp).catch(()=>{});}
}
async function wakeOnce(account,vm,signal){
 const scope=createHash('sha256').update(account.credentials.deviceId+'\0'+vm.id).digest('hex');
 const now=Date.now(),holds=await readHolds();
 for(const k of Object.keys(holds))if(!(holds[k]?.until>now))delete holds[k];
 const held=holds[scope];if(held&&held.until>now)throw wakeRejection(held.status);
 if(holds.global?.until>now)throw wakeRejection(holds.global.status);
 holds.global={until:now+30000,status:503};await writeHolds(holds);
 const response=await account.wakeVM(vm.id,signal);
 if(!response.ok){holds[scope]={until:Date.now()+wakeDelay(response.status,response.headers?.get('Retry-After')),status:response.status};await writeHolds(holds);throw wakeRejection(response.status);}
 return response;
}
export function wakeRejection(status){
 if([401,403,404].includes(status))return fail(422,'La VM de Muse está suspendida y Meta no permite reactivarla con la credencial del dispositivo. Abre Muse en tu móvil, espera a que esté disponible y vuelve a intentarlo.');
 return fail(status===429?429:503,'Muse no ha aceptado reactivar su máquina virtual.');
}
async function privateState(){for(const f of ['identity.json','pairing.json','sdk_token']) {let s;try{s=await lstat(join(dir,f))}catch{throw fail(401,'Falta emparejar Muse.')}if(!s.isFile()||(s.mode&0o077)!==0||s.uid!==process.getuid()||s.size<1)throw fail(401,'El estado de emparejamiento no es privado o válido.');}}
export function selectFinal(h,sid,marker){
 const result=h?.result??h;
 if(!Array.isArray(result?.chat_events))throw fail(502,'Muse no devolvió un historial verificable.');
 const rows=result.chat_events.filter(e=>['message.user','message.assistant'].includes(e?.event_name)).sort((a,b)=>(a.seq??0)-(b.seq??0));
 if(rows.some(e=>e.payload?.session_id!==sid||!Number.isSafeInteger(e.seq)))throw fail(502,'El historial no corresponde a la conversación solicitada.');
 const prefix='[OPENCLAW REQUEST '+marker+']';
 const users=rows.filter(e=>e.event_name==='message.user');
 const matches=users.filter(e=>typeof e.payload.display_text==='string'&&e.payload.display_text.startsWith(prefix)||typeof e.payload.content==='string'&&e.payload.content.startsWith(prefix));
 if(matches.length>1)throw fail(409,'Hay más de una petición con el mismo identificador; se detiene.');
 if(!matches.length)return null;
 const user=matches[0];
 if(users.some(e=>e.seq>user.seq))throw fail(409,'Otra petición entró en esta conversación; no se mezclan respuestas.');
 const replies=rows.filter(e=>e.event_name==='message.assistant'&&e.seq>user.seq&&e.payload?.metadata?.message_kind!=='commentary'&&(!e.payload.reply_to_message_id||e.payload.reply_to_message_id!==e.payload.message_id));
 if(!replies.length)return null;
 const latest=replies.at(-1),p=latest.payload;
 if(p.status!=='completed'||p.display_text_ready===false)return null;
 const text=finalReplyText(p,p.message_id??latest.message_id);
 if(typeof text!=='string'||!text.trim())return null;
 return {seq:latest.seq,text};
}
async function connect(signal,allowWake){
 let selected,account,woke=false;
 for(let attempt=0;;attempt++){
  signal.throwIfAborted();selected=undefined;account=undefined;
  try {const c=await MuseClient.connect({...await loadAccountOptions(dir),onVMSelected:(vm,a)=>{selected=vm;account=a;}});if(selected?.state==='RUNNING')await clearEmailHold().catch(()=>{});return c;}
  catch(e){if(![502,503,504].includes(e.status)||!allowWake||!selected||!account||attempt>=4)throw e;
   if(!woke){woke=true;try{await wakeOnce(account,selected,signal);}catch(w){if(!emailWakeEligible(selected.state,w.status))throw w;const result=await wakeByEmail(account,selected,signal);if(result.status==='disabled'||result.status==='not-suspended')throw w;if(result.status!=='running')throw fail(422,'Muse aún está suspendida tras la reactivación por correo. No se repite el aviso; abre Muse o espera y vuelve a intentarlo.');}}
   await delay(Math.min(10000,2000*2**attempt),undefined,{signal});}
 }
}
async function run(job){
 await privateState();
 if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(job.sid)||!/^[a-f0-9]{32}$/.test(job.marker)||!['send','recover'].includes(job.action)||!Number.isFinite(job.seconds)||job.seconds<1)throw fail(400,'Trabajo local no válido.');
 const signal=AbortSignal.timeout(Math.max(1000,Math.floor(Math.min(295,job.seconds)*1000)));
 let client,previous=null,stable=0,reconnected=0,historyLimit=6;
 let attempted=false;
 try {
  client=await connect(signal,true);
  if(job.action==='send'){
   if(typeof job.message!=='string'||!job.message.startsWith('[OPENCLAW REQUEST '+job.marker+']'))throw fail(400,'Identificador de petición no válido.');
   try{attempted=true;const ack=await client.sendMessage(job.message,{sessionId:job.sid,signal});const a=ack.raw?.result??ack.raw;if(a?.session_id!==job.sid||a?.is_thread!==true)throw fail(409,'Muse no confirmó la conversación independiente; no se reenvía.');}
   catch(e){if(e instanceof Failure)throw e;if([400,401,403,429].includes(e.status))throw fail(e.status,'Muse rechazó la petición; no se reenvía.');client.close();client=undefined;}
  }
  while(!signal.aborted){
   try{
    if(!client)client=await connect(signal,reconnected++===0);
    const h=await client.history(job.sid,{signal,limit:historyLimit});const r=selectFinal(h,job.sid,job.marker);
    if(r&&previous&&r.seq===previous.seq&&r.text===previous.text){if(performance.now()-stable>=3000)return r.text;}
    else{previous=r;stable=performance.now();}
   }catch(e){if(e instanceof Failure)throw e;if(e.status===401||e.status===403)throw fail(e.status,'Muse no permite consultar el historial de esta sesión.');if(e.status===429)throw fail(429,'Muse ha alcanzado un límite; no se reenviará.');if((e.status===502||e.name==='MuseProtocolError')&&historyLimit>2){historyLimit=historyLimit===6?4:2;continue;}if(e.status!==404){client?.close();client=undefined;if(reconnected>=5)throw fail(502,'Conexión interrumpida; petición pendiente de recuperar sin reenviar.');}}
   await delay(800,undefined,{signal});
  }
  throw fail(504,'Muse no confirmó la respuesta; queda pendiente de recuperar sin reenviar.');
 }catch(e){const err=e instanceof Failure?e:signal.aborted?fail(504,'Muse no confirmó la respuesta; queda pendiente de recuperar sin reenviar.'):fail([401,403,429].includes(e.status)?e.status:502,'Conexión directa de Muse no disponible; no se reenvía automáticamente.');if(job.action==='send'&&!attempted)err.notSent=true;throw err;}
 finally{client?.close();}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 process.umask(0o077);try{const chunks=[];let size=0;for await(const c of process.stdin){size+=c.length;if(size>1048576)throw fail(400,'Trabajo demasiado grande.');chunks.push(c);}const input=JSON.parse(Buffer.concat(chunks).toString());const text=await run(input);console.log(JSON.stringify({text}));}catch(e){console.log(JSON.stringify({error:e instanceof Failure?e.message:'Fallo local del cliente directo.',status:e instanceof Failure?e.status:502,notSent:e instanceof Failure&&e.notSent===true}));}
}
