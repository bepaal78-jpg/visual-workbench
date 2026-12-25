/**
 * Shell script (bash, run on the server) that keeps a project's dev server alive independent of the
 * SSH connection:
 *  - the dev command runs detached (setsid) under a supervisor loop that restarts it after a crash,
 *  - its output goes to ~/.t3-workbench/dev/<key>.log, the SSH session only follows that log,
 *  - a reconnect with the same folder/port/command attaches to the running server (no cold start),
 *  - `fresh` (user pressed restart) or another command/folder on the same port replaces it,
 *  - missing node_modules are installed once by lockfile (without them the command could never start),
 *  - it crashes again and again: slower retries, at once when a file changed,
 *  - nobody attached for `idleMin` minutes → the supervisor ends the server (nothing piles up).
 */
export function remoteDevScript(o: { dir: string; port: number; command: string; fresh: boolean; idleMin?: number }): string {
  const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  const idle = Math.max(1, Math.round((o.idleMin ?? 30) * 60));
  return `set +e
DIR=${q(o.dir)}; PORT=${o.port}; CMD=${q(o.command)}; FRESH=${o.fresh ? 1 : 0}; IDLE=${idle}
W="$HOME/.t3-workbench/dev"; mkdir -p "$W"
K=$(printf '%s|%s|%s' "$DIR" "$PORT" "$CMD" | md5sum | cut -c1-12)
L="$W/$K.log"; P="$W/$K.pid"
alive() { [ -f "$1" ] && kill -0 "$(cat "$1" 2>/dev/null)" 2>/dev/null; }
if [ "$FRESH" = 0 ] && alive "$P"; then
  echo "[workbench] Dev-Server läuft schon auf dem Server – neu verbunden, ohne Neustart."
  exec tail -n 40 -F "$L"
fi
# Replace: our own old run and every other Workbench dev server on this port.
for f in "$W"/*.pid; do
  [ -e "$f" ] || continue
  if [ "$f" = "$P" ] || [ "$(cat "\${f%.pid}.port" 2>/dev/null)" = "$PORT" ]; then
    g=$(cat "$f" 2>/dev/null); [ -n "$g" ] && kill -- -"$g" 2>/dev/null; rm -f "$f"
  fi
done
# Leftover process of this project folder still on the port (older Workbench / manual start) → end it and wait for port release.
KILLED=0
for p in $(ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do
  case "$(readlink /proc/$p/cwd)" in "$DIR"*) kill "$p" 2>/dev/null; KILLED=1;; esac
done
if [ "$KILLED" = 1 ]; then
  for i in 1 2 3 4 5 6 7 8 9 10; do
    ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q . || break
    if [ "$i" = 5 ]; then
      for p in $(ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do
        case "$(readlink /proc/$p/cwd)" in "$DIR"*) kill -9 "$p" 2>/dev/null;; esac
      done
    fi
    sleep 0.3
  done
fi
cd "$DIR" || { echo "[workbench] Ordner fehlt auf dem Server: $DIR"; exit 3; }
echo "$PORT" > "$W/$K.port"; : > "$L"
# package.json lists at least one dependency (-z: whole file at once).
export WB_DEPS='"(dependencies|devDependencies)"[[:space:]]*:[[:space:]]*[{][[:space:]]*"'
export TERM=dumb PATH="$HOME/flutter/bin:$HOME/.local/bin:$HOME/.t3/bin:/usr/local/bin:$PATH"
export WB_CMD="$CMD" WB_LOG="$L" WB_IDLE="$IDLE" NODE_OPTIONS="\${NODE_OPTIONS:---max-old-space-size=4096}"
setsid nohup bash -c '
command -v pnpm >/dev/null 2>&1 || pnpm() { [ "$1" = run ] && shift; npm run "$@"; }
command -v yarn >/dev/null 2>&1 || yarn() { [ "$1" = run ] && shift; npm run "$@"; }
export -f pnpm yarn 2>/dev/null
idle=0; fast=0; n=0; tries=0
# One second of waiting. Nobody connected for WB_IDLE seconds → end everything, also while installing or crash-looping.
tick() {
  sleep 1; n=$((n+1)); [ $((n % 10)) = 0 ] || return 0
  if pgrep -f -- "-F $WB_LOG" >/dev/null; then idle=0; else idle=$((idle+10)); fi
  [ $idle -ge $WB_IDLE ] || return 0
  echo "[workbench] $((WB_IDLE/60)) min nicht verbunden – Dev-Server wird beendet."
  kill -- -$$ 2>/dev/null; exit 0
}
# Workspace root: the folder above that owns the packages (monorepo), else this folder.
wsroot() {
  r="$PWD"
  while [ "$r" != / ] && [ "$r" != "$HOME" ]; do
    if [ -f "$r/pnpm-workspace.yaml" ] || grep -qs "\\"workspaces\\"" "$r/package.json"; then echo "$r"; return; fi
    r=$(dirname "$r")
  done
  echo "$PWD"
}
has_pkgs() { for m in .bin .package-lock.json .modules.yaml .yarn-integrity .yarn-state.yml; do [ -e "$1/node_modules/$m" ] && return 0; done; [ -e "$1/.pnp.cjs" ]; }
missing_pkgs() { [ -f package.json ] && grep -Ezq "$WB_DEPS" package.json && ! has_pkgs "$PWD" && ! has_pkgs "$(wsroot)"; }
install_with() { echo "[workbench] $*"; (cd "$ROOT" && exec nice -n 10 "$@" < /dev/null) & i=$!; while kill -0 $i 2>/dev/null; do tick; done; wait $i; }
# Packages by lockfile; the lockfile itself is never changed.
install_pkgs() {
  ROOT=$(wsroot)
  echo "[workbench] Pakete fehlen – werden auf dem Server installiert …"
  if [ -f "$ROOT/pnpm-lock.yaml" ]; then
    [ "$(type -t pnpm)" = file ] && install_with pnpm install --frozen-lockfile
    missing_pkgs && install_with npx -y pnpm@latest install --frozen-lockfile
    missing_pkgs && install_with npx -y pnpm@latest install --no-lockfile
  elif [ -f "$ROOT/yarn.lock" ]; then
    [ "$(type -t yarn)" = file ] && install_with yarn install --frozen-lockfile
    missing_pkgs && install_with npx -y yarn@1 install --frozen-lockfile
  elif { [ -f "$ROOT/bun.lock" ] || [ -f "$ROOT/bun.lockb" ]; } && command -v bun >/dev/null 2>&1; then
    install_with bun install --frozen-lockfile
  elif [ -f "$ROOT/package-lock.json" ]; then
    install_with npm ci --no-audit --no-fund
  fi
  missing_pkgs && install_with npm install --no-audit --no-fund --no-package-lock
  if missing_pkgs; then echo "[workbench] Pakete konnten nicht installiert werden."; else echo "[workbench] Pakete installiert."; fi
}
changed() { [ -n "$(find . -maxdepth 5 \\( -name node_modules -o -name .git -o -name .next -o -name dist -o -name build \\) -prune -o -type f -newer "$WB_LOG.t" -print -quit 2>/dev/null)" ] || [ node_modules -nt "$WB_LOG.t" ]; }
while :; do
  [ "$(stat -c %s "$WB_LOG" 2>/dev/null || echo 0)" -gt 5000000 ] && : > "$WB_LOG"
  if [ $tries -lt 2 ] && missing_pkgs; then tries=$((tries+1)); install_pkgs; fi
  t0=$(date +%s)
  bash -c "$WB_CMD" < /dev/null &
  c=$!
  while kill -0 $c 2>/dev/null; do tick; done
  wait $c; rc=$?
  if [ $(( $(date +%s) - t0 )) -lt 15 ]; then fast=$((fast+1)); else fast=0; fi
  d=2; [ $fast -ge 3 ] && d=20; [ $fast -ge 6 ] && d=60
  touch "$WB_LOG.t"
  echo "[workbench] Dev-Server abgestürzt (Code $rc) – startet in $d s automatisch neu."
  k=0
  while [ $k -lt $d ]; do
    tick; k=$((k+1))
    # Somebody fixed a file: try again right away instead of waiting.
    if [ $((k % 2)) = 0 ] && [ $d -gt 2 ] && changed; then
      echo "[workbench] Änderung erkannt – neuer Startversuch."; tries=0; break
    fi
  done
done' >> "$L" 2>&1 < /dev/null &
echo $! > "$P"
echo "[workbench] Dev-Server auf dem Server gestartet – läuft weiter, auch wenn die Verbindung abreißt."
exec tail -n +1 -F "$L"
`;
}
