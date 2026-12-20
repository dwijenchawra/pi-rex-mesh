#!/bin/sh
# Exercises the real installer and remote shell payload, not a live Rex server.
set -eu
cd "$(dirname "$0")/.."
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
export HOME="$t/local home" REX_BIN_DIR="$t/bin" PEER="$t/peer home"
unset PI_CODING_AGENT_DIR MESH_TRANSPORT
mkdir -p "$HOME" "$REX_BIN_DIR" "$PEER"
export PATH="$REX_BIN_DIR:$PATH"
ln -s /usr/bin/true "$REX_BIN_DIR/pi"
cat > "$REX_BIN_DIR/rex" <<'JS'
#!/usr/bin/env node
const a=process.argv.slice(2),peer=a.includes('worker');
let reply;
if(a.includes('hosts.list'))reply={hosts:[{label:'local'},{label:'worker'}]};
else if(a.includes('whoami'))reply={host_id:peer?'2':'1'};
else if(peer&&a.includes('session'))reply={sessions:[{session_id:'test'}]};
else if(peer&&a.includes('do')){
 const [cmd,...args]=JSON.parse(a.at(-1)).argv;
 const out=require('node:child_process').execFileSync(cmd,args,{env:{...process.env,HOME:process.env.PEER}}).toString();
 reply=out.match(/MESH>(.*)<MESH/)[1];
}else throw Error(a.join(' '));
console.log(JSON.stringify(reply));
JS
chmod +x "$REX_BIN_DIR/rex"
d="$HOME/.rex-mesh"
./install.sh --dry-run
test ! -e "$d"
./install.sh
legacy="$HOME/.pi/agent"
mv "$d/mesh" "$d/bin" "$legacy/"
echo '{"self":"local"}' > "$legacy/mesh.json"
touch "$legacy/mesh/keep"
./install.sh --dry-run
test ! -L "$legacy/mesh"
./install.sh
test -L "$legacy/mesh"
test -e "$d/mesh/keep"
test -x "$legacy/bin/mesh-tool"
cmp "$legacy/mesh.json" "$d/mesh.json"
./install.sh | grep 'no file changes'
test "$("$d/bin/mesh-tool" version)" = "$(cat mesh/VERSION)"
"$d/bin/mesh-tool" sync worker
cmp "$PEER/.pi/agent/extensions/pi-mesh.ts" extensions/pi-mesh.ts
for f in harnesses worker codex launchers service tailscale; do cmp "$PEER/.rex-mesh/mesh/$f.mjs" "mesh/$f.mjs"; done
test -x "$PEER/.rex-mesh/bin/mesh-tool"
"$d/bin/mesh-tool" sync worker | grep 'Already at'
if "$d/bin/mesh-tool" sync missing; then exit 1; fi
printf '\n// personal edit\n' >> "$d/mesh/meshctl.mjs"
if ./install.sh; then exit 1; fi
if ./uninstall.sh; then exit 1; fi
./install.sh --force
grep 'personal edit' "$d"/mesh/backups/*/mesh/meshctl.mjs
mkdir -p "$d/mesh/inbox"
touch "$d/mesh/inbox/keep" "$HOME/.pi/agent/extensions/other.ts"
./uninstall.sh
test ! -e "$d/bin/mesh-tool"
test ! -e "$HOME/.pi/agent/extensions/pi-mesh.ts"
test -e "$d/mesh/inbox/keep"
test -e "$HOME/.pi/agent/extensions/other.ts"
echo 'Package tests passed.'
