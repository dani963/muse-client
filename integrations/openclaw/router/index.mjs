import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
export default {
  id:'muse-direct-router',name:'Muse Direct local session identity',
  register(api){
    const key=readFileSync(join(process.env.MUSE_BRIDGE_STATE_DIR || join(homedir(),'.local/state/muse-openclaw'),'key'),'utf8').trim();
    api.registerProvider({
      id:'muse-direct',label:'Muse Direct',auth:[],
      resolveTransportTurnState(ctx){
        if(!ctx.sessionId) return {};
        const session=createHmac('sha256',key).update('muse-direct:'+ctx.sessionId).digest('hex');
        return {headers:{'X-Muse-Session':session}};
      }
    });
  }
};
