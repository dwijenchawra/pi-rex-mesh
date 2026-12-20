import { execFileSync } from 'node:child_process';
import { realpathSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, lstatSync, copyFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Shared allowlist for local installs, release archives and remote sync.
export const FILES = [
  'mesh/service.mjs', 'mesh/launchers.mjs', 'mesh/tailscale.mjs', 'mesh/harnesses.mjs', 'mesh/worker.mjs', 'mesh/codex.mjs', 'mesh/mesh.mjs', 'mesh/meshctl.mjs', 'mesh/rexec.lua', 'mesh/ipc.test.mjs',
  'mesh/install.mjs', 'bin/mesh-tool', 'extensions/pi-mesh.ts', 'mesh/VERSION'
];
const src = dirname(dirname(fileURLToPath(import.meta.url)));
const dst = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent'));
const receipt = join(dst,'mesh/installed.json');
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const mode = f => f === 'bin/mesh-tool' ? 0o755 : 0o644;
function put(path, data, perm) {
  mkdirSync(dirname(path), {recursive:true});
  const tmp = path+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(tmp, data, {mode:perm});
    renameSync(tmp,path);
  } finally { rmSync(tmp,{force:true}); }
}
function run(action,...opts) {
  if (!['install','uninstall'].includes(action) || opts.some(x=>!['--force','--dry-run'].includes(x)))
    throw Error('Usage: ./install.sh or ./uninstall.sh [--dry-run] [--force]');
  const dry = opts.includes('--dry-run'), force = opts.includes('--force');
  const remove = action==='uninstall';
  if (src===dst && !remove) throw Error('Install from a separate checkout');
  if (!remove) {
    const [major,minor]=process.versions.node.split('.').map(Number);
    if (major<22 || major===22 && minor<13) throw Error('Node 22.13+ required');
    execFileSync("sh", ["-c", "(command -v rex || command -v tmux) && (command -v pi || command -v codex)"], {stdio:"ignore"});
  }
  const old = existsSync(receipt) ? JSON.parse(readFileSync(receipt,'utf8')) : {};
  if (remove && !existsSync(receipt)) throw Error('No pi-mesh installation receipt; refusing to remove unmanaged files');
  const next = {}, changed = [], conflicts = [];
  for (const f of FILES) {
    if (remove && !old[f]) continue;
    const path = join(dst,f);
    if (!remove) next[f] = hash(join(src,f));
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (stat && !stat.isFile()) throw Error('Not a regular file: '+path);
    if (!stat) { if (!remove) changed.push(f); continue; }
    const actual = hash(path);
    if (!remove && actual===next[f] && (stat.mode & 0o111)===(mode(f)&0o111)) continue;
    if (actual!==old[f] && actual!==next[f]) conflicts.push(f);
    changed.push(f);
  }
  if (conflicts.length && !force) throw Error('Unmanaged or modified files: '+conflicts.join(', ')+'; inspect first, then --force to back up and replace');
  console.log((dry?'Would ':'')+action+' in '+dst+': '+(changed.join(', ')||'no file changes'));
  if (dry) return;
  if (remove && existsSync(join(dst,'mesh/service.mjs')) && dst===join(homedir(),'.pi','agent'))
    execFileSync(process.execPath,[join(dst,'bin/mesh-tool'),'service','remove']);
  const backup = join(dst,'mesh/backups',Date.now()+'-'+process.pid);
  for (const f of changed) {
    const path=join(dst,f);
    if (!existsSync(path)) continue;
    mkdirSync(dirname(join(backup,f)),{recursive:true});
    copyFileSync(path,join(backup,f));
  }
  if (existsSync(backup)) console.log('Backup: '+backup);
  for (const f of changed) {
    if (remove) rmSync(join(dst,f));
    else put(join(dst,f),readFileSync(join(src,f)),mode(f));
  }
  if (remove) rmSync(receipt);
  else put(receipt,JSON.stringify(next,null,2)+'\n',0o600);
  console.log('Restart Pi or run /reload. Runtime data retained.');
}
if (process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { run(...process.argv.slice(2)); }
  catch(e) { console.error(e.message); process.exitCode=1; }
}
