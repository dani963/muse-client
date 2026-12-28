import {homedir} from 'node:os';
import {resolve,join} from 'node:path';
// All runtime state and credentials live outside the repository by default.
export const stateDir=resolve(process.env.MUSE_BRIDGE_STATE_DIR || join(homedir(),'.local/state/muse-openclaw'));
