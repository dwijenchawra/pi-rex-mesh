// Executed on the target host. The network cannot supply executables or shell fragments.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { statSync, existsSync } from 'node:fs';
import { harnesses, validName, launchCommand } from './harnesses.mjs';

const exec = promisify(execFile);
const binDir = join(homedir(), '.pi/agent/bin');
const path = [binDir, join(homedir(), '.local/share/pi-node/current/bin'),
  join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin','/bin',process.env.PATH].join(':');
const env = {...process.env, PATH:path};
const run = async (file,args) => (await exec(file,args,{timeout:15000,env})).stdout.trim();
const q = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function normalizeLaunch(spec) {
  const {name, harness='pi', launcher='rex', transport='rex', cwd='-', prompt=''}=spec;
  validName(name);
  if (!Object.hasOwn(harnesses,harness) || typeof harness !== 'string') throw Error('Unknown harness');
  if (!['tmux','rex'].includes(launcher)) throw Error('Unknown launcher');
  if (!['rex','tailscale'].includes(transport)) throw Error('Unknown transport');
  if (typeof cwd !== 'string' || cwd.includes('\0') || cwd.length>4096) throw Error('Invalid cwd');
  if (typeof prompt !== 'string' || prompt.length>64000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(prompt))
    throw Error('Invalid prompt encoding or length');
  const dir = resolve(homedir(), cwd === '-' || cwd === '~' ? '.' : cwd.replace(/^~\//,''));
  return {name,harness,launcher,transport,dir,prompt};
}

async function rexTab(name,script) {
  const app = join(homedir(),'Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex');
  const bin = existsSync(app) ? app : 'rex';
  const rex = args=>run(bin,args);
  const session = async () => JSON.parse(await rex(['session','ls','--json'])).sessions.find(s=>s.label==='pi-agents');
  let current = await session();
  const cmd = ['--keep-open','--shell=none','--','sh','-c',script];
  let window;
  if (!current) {
    await rex(['new','pi-agents',...cmd]);
    current = await session();
    window = JSON.parse(await rex(['window','ls','-s',current.session_id,'--json'])).windows[0];
  } else {
    window = JSON.parse(await rex(['run','-s',current.session_id,'--json','--focus=false','--label',name,...cmd]));
  }
  if (window.window_id) await rex(['window','rename','-s',current.session_id,window.window_id,name]).catch(()=>{});
  return {session_id:current.session_id,window_id:window.window_id};
}

async function tmuxSession(name,script,dir) {
  const session = 'mesh-'+name.replaceAll('_','__').replaceAll('.','_d');
  await run('tmux',['-L','rex-mesh','-f','/dev/null','new-session','-d','-s',session,
    '-c',dir,'-x','120','-y','36','sh','-c',script]);
  return {session_id:session,attach:'tmux -L rex-mesh attach -t '+session};
}

export async function launch(spec) {
  const {name,harness,launcher,transport,dir,prompt}=normalizeLaunch(spec);
  if (!statSync(dir).isDirectory()) throw Error('Invalid working directory');
  const {command} = harnesses[harness];
  await run('sh',['-c','command -v "$1"','check',command]).catch(()=>{throw Error(command+' is missing')});
  if (harness==='codex') await run('codex',['login','status']).catch(()=>{throw Error('Run codex login on this host')});
  const script = [
    launcher==='tmux' ? 'unset REX_BLOCK REX_SESSION REX_BIN_DIR' : ':',
    'export PATH='+q(path)+' MESH_TRANSPORT='+transport+' MESH_LAUNCHER='+launcher,
    'cd '+q(dir)+' || exit 1',
    launchCommand(harness,name,prompt)
  ].join('; ');
  const handle=launcher==='tmux' ? await tmuxSession(name,script,dir) : await rexTab(name,script);
  return {...handle,launcher,harness,transport};
}
