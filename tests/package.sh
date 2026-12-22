#!/bin/sh
set -eu
tmp=$(mktemp -d /tmp/mesh-test.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
unset PI_CODING_AGENT_DIR REX_BLOCK REX_SESSION GIT_DIR GIT_WORK_TREE
export HOME="$tmp/home" npm_config_offline=true PI_SKIP_VERSION_CHECK=1 GIT_TERMINAL_PROMPT=0
repo="$tmp/upstream"
mkdir "$HOME" "$repo"
cp -R bin extensions mesh package.json "$repo/"
ln -s "$repo" "$repo.git"
cd "$repo"
git init -q -b main
git config user.name Test
git config user.email test@example.invalid
git config gpg.format ssh
git config user.signingkey "$tmp/key"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/key"
echo "mesh-release $(cat "$tmp/key.pub")" > release-signers
git config --global url."file://$repo".insteadOf https://github.com/dwijenchawra/pi-rex-mesh
release(){
  node -e 'const p=require("./package.json"); p.version=process.argv[1]; require("fs").writeFileSync("package.json",JSON.stringify(p))' "$1"
  git add .
  git commit -qm "$1"
  git tag -s "v$1" -m "version $1"
}
release 0.25.0
first=$(git rev-parse HEAD)
release 0.26.0
cd "$HOME"
src=git:github.com/dwijenchawra/pi-rex-mesh
root="$HOME/.pi/agent/git/github.com/dwijenchawra/pi-rex-mesh"
pi install "$src@$first" --no-approve
node "$root/bin/mesh-tool" setup test --rex-only
export PATH="$HOME/.local/bin:$PATH"
mesh-tool status
printf '%s\n' '{"id":"smoke","type":"get_commands"}' | pi --mode rpc --offline --no-session > "$tmp/rpc"
grep -q '"name":"mesh"' "$tmp/rpc" || { head -c 600 "$tmp/rpc"; exit 1; }
mesh-tool update --dry-run
test "$(mesh-tool version)" = 0.25.0
mesh-tool update
test "$(mesh-tool version)" = 0.26.0
mesh-tool rollback
test "$(mesh-tool version)" = 0.25.0
cd "$repo"
echo 'throw Error("broken CLI")' >> bin/mesh-tool
release 0.27.0
cd "$HOME"
if mesh-tool update > "$tmp/result"; then exit 1; fi
grep -q 'restored v0.25.0' "$tmp/result"
git -C "$repo" tag v0.28.0
if mesh-tool update; then exit 1; fi
test "$(mesh-tool version)" = 0.25.0
mesh-tool uninstall
test ! -e "$root"
test ! -L "$HOME/.local/bin/mesh-tool"
test -f "$HOME/.rex-mesh/mesh.json"
