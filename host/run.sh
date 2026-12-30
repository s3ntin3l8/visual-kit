#!/usr/bin/env bash
# Host side of visual-kit. The demo needs the host's toolchain, so it cannot run in the image:
# this script boots it, runs the image against it and tears it down again.
#
#   run.sh <landing|readme|audit|check|baseline> [--routes a,b] [--out DIR] [--base REF] [--slug S] [--fresh] [--force] [--repeat N]
#
# An output folder is replaced wholesale, so it must be one this tool wrote (it leaves a .visual-kit file),
# an empty one, or --force. It can never be the repository, one of its parents, or inside .git.
#
# Needs bash, git and docker; flock is optional but recommended. Runs on Linux and macOS (no GNU coreutils needed).
# Environment: VISUAL_KIT_IMAGE (required, set by the Makefile), VISUAL_CONFIG (default visual/scenes.json),
# VISUAL_KIT_HOST_NETWORK=host|bridge (default: host on Linux, bridge elsewhere; see CONTRACT.md).
set -euo pipefail

die() { echo "visual-kit: $*" >&2; exit 1; }

# realpath -m (the path need not exist) without GNU coreutils: absolute, with . and .. folded away, and the part
# that exists resolved through symlinks (so a link to the repository is still the repository). It folds `..`
# lexically before resolving, so `link/..` is the link's own parent here and the link target's parent for GNU
# realpath; both are checked against the repository, which is all the guards need.
realpath_m() {
  if realpath -m / >/dev/null 2>&1; then realpath -m "$1"; return; fi
  local path=$1 part out=() head tail=""
  case "$path" in /*) ;; *) path="$PWD/$path" ;; esac
  local IFS=/
  set -f
  for part in $path; do
    case "$part" in
      "" | .) ;;
      ..) [ ${#out[@]} -eq 0 ] || unset 'out[${#out[@]}-1]' ;;
      *) out+=("$part") ;;
    esac
  done
  set +f
  head="/${out[*]-}"
  unset IFS
  while [ ! -d "$head" ] && [ "$head" != / ]; do tail="/${head##*/}$tail"; head=${head%/*}; [ -n "$head" ] || head=/; done
  head=$(cd -P "$head" && pwd -P)
  echo "${head%/}$tail" | sed 's#^$#/#'
}

# sha256 of stdin, as the bare hex digest.
sha256() {
  if command -v sha256sum >/dev/null 2>&1 && echo | sha256sum >/dev/null 2>&1; then sha256sum | cut -d' ' -f1
  else shasum -a 256 | cut -d' ' -f1
  fi
}

MODE=${1:-}; shift || true
case "$MODE" in landing | readme | audit | check | baseline) ;; *) die "usage: run.sh <landing|readme|audit|check|baseline> [options]" ;; esac

ROUTES="" OUT="" BASE_REF="origin/main" SLUG="" FRESH=0 FORCE=0 REPEAT=${REPEAT:-1} REPEAT_FLAG=0
while [ $# -gt 0 ]; do
  case "$1" in
    --routes) ROUTES=$2; shift 2 ;;
    --out) OUT=$2; shift 2 ;;
    --base) BASE_REF=$2; shift 2 ;;
    --slug) SLUG=$2; shift 2 ;;
    --fresh) FRESH=1; shift ;;
    --force) FORCE=1; shift ;;
    --repeat) REPEAT=$2 REPEAT_FLAG=1; shift 2 ;;
    *) die "unknown option: $1" ;;
  esac
done

# A list with no entry in it (",") narrows nothing: a full render, as the runner reads it.
[ -n "${ROUTES//[[:space:],]/}" ] || ROUTES=""

# Only check reads REPEAT (like HEALTH_GATE), so an unrelated REPEAT in the environment cannot break the other modes.
[ "$MODE" = check ] || [ "$REPEAT_FLAG" = 0 ] || die "--repeat is for the check mode"
if [ "$MODE" = check ]; then
  case "$REPEAT" in
    [1-9] | [1-9][0-9]) ;;
    # REPEAT is a generic name another tool may export: from the environment a bad value is skipped, not fatal.
    *) if [ "$REPEAT_FLAG" = 1 ]; then die "--repeat must be a whole number from 1 to 99, got \"$REPEAT\""; fi
       echo "visual-kit: ignoring REPEAT=\"$REPEAT\" (not a whole number from 1 to 99); capturing once" >&2; REPEAT=1 ;;
  esac
fi
IMAGE=${VISUAL_KIT_IMAGE:?VISUAL_KIT_IMAGE is not set}
if [ -n "${VISUAL_KIT_HOST_NETWORK:-}" ]; then NETWORK=$VISUAL_KIT_HOST_NETWORK
elif [ "$(uname -s)" = Linux ]; then NETWORK=host
else NETWORK=bridge
fi
[ "$NETWORK" != bridge ] || [ "$(uname -s)" != Linux ] || echo "visual-kit: bridge networking on Linux reaches the demo through docker0, so it must listen beyond 127.0.0.1; host networking is the default there" >&2
case "$NETWORK" in host | bridge) ;; *) die "VISUAL_KIT_HOST_NETWORK must be host or bridge, got \"$NETWORK\"" ;; esac
ROOT=$(git rev-parse --show-toplevel)
CONFIG=${VISUAL_CONFIG:-visual/scenes.json}
cd "$ROOT"

# A folder this tool writes into and later replaces: empty, or carrying its marker, or --force.
claim_dir() {
  local dir=$1
  if [ -d "$dir" ] && [ ! -e "$dir/.visual-kit" ] && [ -n "$(ls -A "$dir")" ] && [ "$FORCE" != 1 ]; then
    die "$dir exists, is not empty and was not written by visual-kit; refusing to use it (pass --force to allow it once)"
  fi
  mkdir -p "$dir"
  printf 'visual-kit output: this folder is replaced wholesale on every run\n' >"$dir/.visual-kit"
}

# Refuse an output path that would take the checkout (or its parents) with it.
check_out() {
  local out; out=$(realpath_m "$1")
  [ "$out" != / ] || die "refusing --out /"
  case "$ROOT/" in "$out"/*) die "refusing --out $1: it is the repository or one of its parents" ;; esac
  case "$out/" in "$ROOT/.git/"*) die "refusing --out $1: it is inside .git" ;; esac
}

# Run the image with the repo mounted read-only at /work; $1 is an optional writable host dir at /out.
kit() {
  local out_dir=$1; shift
  local mounts=(-v "$ROOT:/work:ro") net=(--network host)
  # Docker Desktop (macOS, Windows) has no usable host networking: reach the demo through host.docker.internal.
  if [ "$NETWORK" = bridge ]; then net=(--add-host host.docker.internal:host-gateway -e VISUAL_KIT_HOST_ALIAS=host.docker.internal); fi
  [ -n "$out_dir" ] && mounts+=(-v "$out_dir:/out")
  docker run --rm --ipc=host "${net[@]}" --user "$(id -u):$(id -g)" -e HOME=/tmp -e "VISUAL_KIT_FORCE=$FORCE" "${mounts[@]}" ${KIT_EXTRA[@]+"${KIT_EXTRA[@]}"} -w /work "$IMAGE" "$@"
}

# DEMO_START DEMO_URL DEMO_READY DEMO_TIMEOUT BASE_DEPS BASE_DEPS_SETUP CACHE_KEY_FILES BASE_HARNESS (+ the demo's exported env).
# Assigned first: a failure inside `eval "$(…)"` would be swallowed.
BASE_DEPS_SETUP="" # an older image does not emit it; never take it from the environment
HOST_ENV=$(kit "" env --config "$CONFIG") || die "cannot read $CONFIG"
eval "$HOST_ENV"

# Host hooks: with a visual/host-hooks.sh, hooks.mjs may call host(name, ...args) during a capture. The image
# writes req-<n> files (name, then one argument per line) into a directory mounted at /hostcall; this watcher
# runs `bash host-hooks.sh <name> <demo-dir> <args…>` from the checkout's copy of the script and answers with
# res-<n> (the exit code, then stdout cut at 64 KiB). Requests are served one at a time. The hook's stdout goes
# through a FIFO (pipe-<n>) into a sink that stores the first 64 KiB in out-<n> and drains the rest, so a chatty
# hook neither fills the temp dir nor is interrupted. The runner removes req-<n> when it gives up
# (hostTimeoutSec): the watcher notices while the hook runs and stops its process group. See CONTRACT.md.
HOST_HOOKS=$(realpath_m "$(dirname "$CONFIG")/host-hooks.sh")
WATCH_PID="" HOSTCALL="" DEMO_DIR="" KIT_EXTRA=() CAPTURE_ARGS=()
# Replaces a subshell with the command in its own process group (setsid, or perl where macOS has none).
in_group() {
  if command -v setsid >/dev/null 2>&1; then exec setsid "$@"; fi
  exec perl -e 'setpgrp(0, 0); exec @ARGV' "$@"
}
# Takes a process group down: TERM, a grace period, then KILL.
stop_group() {
  local pid=$1 i
  kill -TERM -- "-$pid" 2>/dev/null || true
  for i in $(seq 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.05; done
  kill -KILL -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
hostcall_watch() {
  local dir=$1 demo=$2 req n line name args code pid="" sink="" abandoned i
  # A hook still running when the launcher stops is taken down with its whole process group.
  trap '[ -z "$pid" ] || stop_group "$pid"; [ -z "$sink" ] || stop_group "$sink"; exit 0' TERM
  while :; do
    for req in "$dir"/req-*; do
      case "$req" in *.tmp) continue ;; esac
      [ -f "$req" ] || continue
      n=${req##*/req-}
      args=()
      # A request withdrawn between the test above and this read must not end the watcher.
      { while IFS= read -r line || [ -n "$line" ]; do args+=("$line"); done <"$req"; } 2>/dev/null || continue
      name=${args[0]-}
      [ ${#args[@]} -eq 0 ] || unset 'args[0]'
      rm -f "$dir/pipe-$n"
      if ! mkfifo "$dir/pipe-$n" 2>/dev/null; then
        { printf '1\n'; echo "visual-kit: cannot create a pipe in $dir"; } >"$dir/res-$n.tmp"
        mv "$dir/res-$n.tmp" "$dir/res-$n"
        rm -f "$req"
        continue
      fi
      # The sink copies byte by byte (dd bs=1: unbuffered, so what a hook printed is on disk the moment it is
      # read, even if the sink is stopped later) until 64 KiB, then drains the rest.
      ( in_group bash -c 'dd bs=1 count=65536 of="$1" 2>/dev/null; cat >/dev/null' sink "$dir/out-$n" ) <"$dir/pipe-$n" &
      sink=$!
      ( cd "$demo" && in_group bash "$HOST_HOOKS" "$name" "$demo" ${args[@]+"${args[@]}"} ) >"$dir/pipe-$n" &
      pid=$!
      code=0 abandoned=0
      while kill -0 "$pid" 2>/dev/null; do
        [ -f "$req" ] || { abandoned=1; break; }
        sleep 0.1
      done
      if [ "$abandoned" = 1 ]; then
        stop_group "$pid"
        echo "visual-kit: host hook '$name' stopped: the capture gave up on it" >&2
      else
        wait "$pid" || code=$?
      fi
      pid=""
      # The sink ends when every writer has closed the FIFO; a process the hook left behind may hold it open, so
      # give it a second to finish and then stop it (its output is already on disk).
      for i in $(seq 20); do kill -0 "$sink" 2>/dev/null || break; sleep 0.05; done
      stop_group "$sink"
      sink=""
      if [ "$abandoned" = 0 ]; then
        { printf '%s\n' "$code"; cat "$dir/out-$n" 2>/dev/null || true; } >"$dir/res-$n.tmp"
        mv "$dir/res-$n.tmp" "$dir/res-$n"
      fi
      rm -f "$req" "$dir/out-$n" "$dir/pipe-$n"
    done
    sleep 0.1
  done
}
stop_hostcall() {
  [ -z "$WATCH_PID" ] || { kill "$WATCH_PID" 2>/dev/null || true; wait "$WATCH_PID" 2>/dev/null || true; }
  [ -z "$HOSTCALL" ] || rm -rf "$HOSTCALL"
  WATCH_PID="" HOSTCALL=""
}

DEMO_PID="" DEMO_LOG=$(mktemp)
# Starts the demo in <dir>. One that exits early or is not ready in time leaves the reason in DEMO_ERROR, prints the
# log's tail and returns 1 (the caller stops it); anything else wrong is fatal.
DEMO_ERROR=""
try_demo() {
  local dir=$1
  DEMO_DIR=$dir
  : >"$DEMO_LOG"
  # Own process group, so stop_demo can take the demo's children down with it (macOS has no setsid).
  command -v setsid >/dev/null 2>&1 || command -v perl >/dev/null 2>&1 || die "neither setsid nor perl found; one of them is needed to start the demo in its own process group"
  if command -v setsid >/dev/null 2>&1; then ( cd "$dir" && exec setsid bash -c "$DEMO_START" ) >"$DEMO_LOG" 2>&1 &
  else ( cd "$dir" && exec perl -e 'setpgrp(0, 0); exec @ARGV' bash -c "$DEMO_START" ) >"$DEMO_LOG" 2>&1 &
  fi
  DEMO_PID=$!
  local deadline=$((SECONDS + DEMO_TIMEOUT))
  until grep -Eq "$DEMO_READY" "$DEMO_LOG"; do
    kill -0 "$DEMO_PID" 2>/dev/null || { tail -40 "$DEMO_LOG" >&2; DEMO_ERROR="the demo exited before it was ready"; return 1; }
    [ "$SECONDS" -lt "$deadline" ] || { tail -40 "$DEMO_LOG" >&2; DEMO_ERROR="the demo was not ready after ${DEMO_TIMEOUT}s"; return 1; }
    sleep 1
  done
}
start_demo() { try_demo "$1" || die "$DEMO_ERROR"; }
stop_demo() {
  [ -n "$DEMO_PID" ] || return 0
  kill -TERM -- "-$DEMO_PID" 2>/dev/null || true
  # The demo tears down its own containers on SIGTERM; give that time before moving on.
  # Wait for the whole group, not only its leader: children (compose, a server) tear their own state down.
  local i=0
  while kill -0 -- "-$DEMO_PID" 2>/dev/null && [ "$i" -lt 90 ]; do sleep 1; i=$((i + 1)); done
  kill -KILL -- "-$DEMO_PID" 2>/dev/null || true
  # KILL is not instant: the next demo must not find this one still holding the port.
  i=0
  while kill -0 -- "-$DEMO_PID" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  DEMO_PID=""
}
WORKTREE="" SETUP_PID="" SETUP_LOG=""
# Runs baseDepsSetup in <dir>. In its own process group and waited for, so an interrupted check stops it (and what it
# started) at once; its output is kept back and only its end shown, when it fails.
setup_base_deps() {
  local dir=$1 rc=0
  echo "visual-kit: installing the base's own dependencies (baseDepsSetup)"
  SETUP_LOG=$(mktemp)
  ( cd "$dir" && in_group bash -c "$BASE_DEPS_SETUP" ) </dev/null >"$SETUP_LOG" 2>&1 9>&- &
  SETUP_PID=$!
  wait "$SETUP_PID" || rc=$?
  stop_group "$SETUP_PID"
  SETUP_PID=""
  [ "$rc" = 0 ] || { tail -40 "$SETUP_LOG" >&2; die "baseDepsSetup failed (exit $rc; the end of its output is above): $BASE_DEPS_SETUP"; }
}
cleanup() {
  stop_hostcall
  [ -z "$SETUP_PID" ] || stop_group "$SETUP_PID"
  stop_demo
  [ -z "$WORKTREE" ] || git worktree remove --force "$WORKTREE" 2>/dev/null || true
  rm -f "$DEMO_LOG" ${SETUP_LOG:+"$SETUP_LOG"}
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# capture <profile> <dir>: run the image against the demo that is up, writing into <dir>.
capture() {
  local profile=$1 dir=$2 rc=0
  mkdir -p "$(dirname "$dir")"
  KIT_EXTRA=()
  if [ -f "$HOST_HOOKS" ]; then
    HOSTCALL=$(mktemp -d)
    KIT_EXTRA=(-v "$HOSTCALL:/hostcall" -e VISUAL_KIT_HOSTCALL=/hostcall)
    hostcall_watch "$HOSTCALL" "$DEMO_DIR" &
    WATCH_PID=$!
  fi
  kit "$(dirname "$dir")" capture "$profile" --config "$CONFIG" --url "$DEMO_URL" --out "/out/$(basename "$dir")" ${ROUTES:+--routes "$ROUTES"} ${CAPTURE_ARGS[@]+"${CAPTURE_ARGS[@]}"} || rc=$?
  stop_hostcall
  KIT_EXTRA=()
  return "$rc"
}

case "$MODE" in
  landing)
    [ -n "$OUT" ] || die "landing needs --out DIR"
    check_out "$OUT"
    start_demo "$ROOT"; capture landing "$(realpath_m "$OUT")" ;;
  readme)
    check_out "${OUT:-docs/screenshots}"
    start_demo "$ROOT"; capture readme "$(realpath_m "${OUT:-docs/screenshots}")" ;;
  audit)
    [ -n "$SLUG" ] || die "audit needs --slug YYYY-MM-<scope>-<topic>"
    [[ "$SLUG" =~ ^[0-9]{4}-[0-9]{2}-[a-z0-9]+(-[a-z0-9]+)*$ ]] || die "slug must look like YYYY-MM-<scope>-<topic>, got \"$SLUG\""
    start_demo "$ROOT"; capture audit "$ROOT/docs/audit/assets/$SLUG" ;;
  baseline)
    # The committed baselines of the scenes flagged "baseline": true, replaced as a whole, so never narrowed.
    [ -z "$ROUTES" ] || die "baseline regenerates every flagged scene; --routes would drop the others"
    BASELINES="$(dirname "$CONFIG")/baselines"
    check_out "$BASELINES"
    claim_dir "$(realpath_m "$BASELINES")"
    CAPTURE_ARGS=(--baseline-only)
    start_demo "$ROOT"; capture check "$(realpath_m "$BASELINES")" ;;
  check)
    check_out "${OUT:-visual/.out/check}"
    OUT=$(realpath_m "${OUT:-visual/.out/check}")
    claim_dir "$OUT"
    # Says which dependencies the base was rendered with (below); none is left behind by a check that has no base.
    rm -f "$OUT/base-deps"
    MERGE_BASE=$(git merge-base HEAD "$BASE_REF") || die "no merge base with $BASE_REF (git fetch origin?)"
    # What the image is, not which build of it: a repo's visual/Dockerfile is a one-line `FROM`, and every fresh
    # `docker build` of it gets a new image id (BuildKit's build metadata changes it) with the same layers and config.
    # Keyed on the id, a CI runner, which always builds fresh, would never find the base a previous run cached.
    IMAGE_KEY=$(docker image inspect --format '{{json .RootFS.Layers}}{{json .Config}}' "$IMAGE" | sha256) || die "cannot inspect $IMAGE"
    HOOKS="$(dirname "$CONFIG")/hooks.mjs"
    # What the base was built from but the key would not otherwise see: the listed files. KEY_FILES has them as the
    # working tree does, OWN_KEY_FILES as the merge base does (the key of a base rendered with its own dependencies, and
    # the one CACHE_HEAD filed the merge base's render under). CHANGED names the files on which the two differ.
    KEY_FILES="" OWN_KEY_FILES="" CHANGED=""
    set -f # the schema allows no glob characters; never expand one anyway
    for f in $CACHE_KEY_FILES; do
      if [ -f "$f" ]; then h=$(git hash-object -- "$f") || die "cannot hash $f (cacheKeyFiles)"; else h=absent; fi
      # A path that baseHarness copies into the base is the working tree's on both sides (an ignored file is not copied).
      covered=0
      for harness in $BASE_HARNESS; do
        case "${f#./}" in "$harness" | "$harness"/*) git check-ignore -q -- "$f" || covered=1 ;; esac
      done
      own=$h
      if [ "$covered" = 0 ]; then
        # Symlinks are followed, as `-f` and hash-object do in the working tree. Anything but a file counts as absent.
        entry=$(printf '%s\n' "$MERGE_BASE:$f" | git cat-file --batch-check --follow-symlinks) || die "cannot read $f at the merge base (cacheKeyFiles)"
        read -r oid type _ <<<"$entry"
        if [ "$type" = blob ]; then own=$oid; else own=absent; fi
      fi
      KEY_FILES="$KEY_FILES$f=$h "
      OWN_KEY_FILES="$OWN_KEY_FILES$f=$own "
      [ "$h" = "$own" ] || CHANGED="$CHANGED${CHANGED:+, }$f"
    done
    # baseHarness: the base is rendered with the working tree's copy of these paths, so what they hold is part of the key.
    # Tracked and untracked-but-not-ignored files, as the working tree has them.
    for f in $BASE_HARNESS; do
      while IFS= read -r -d '' file; do
        [ -f "$file" ] || continue
        h=$(git hash-object -- "$file") || die "cannot hash $file (baseHarness)"
        KEY_FILES="$KEY_FILES$file=$h "
        OWN_KEY_FILES="$OWN_KEY_FILES$file=$h "
      done < <(git ls-files -z -co --exclude-standard -- ":(literal)$f")
    done
    set +f
    # The cache entry for a render of <commit>, narrowed to <routes> (empty: every scene), with this working tree's
    # harness and <key files>: the base looks itself up by it, and CACHE_HEAD files a clean, full head render under its
    # own commit (below).
    cache_key() {
      printf '%s\n' "$1" "$IMAGE_KEY" "$2" "$(git hash-object "$CONFIG")" "$([ -f "$HOOKS" ] && git hash-object "$HOOKS")" "$([ -f "$HOST_HOOKS" ] && git hash-object "$HOST_HOOKS")" "${DEMO_NOW:-}" "$3" | sha256 | cut -c1-16
    }
    CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/visual-kit/$(basename "$ROOT")-$(printf '%s' "$ROOT" | sha256 | cut -c1-8)"
    mkdir -p "$CACHE_ROOT"
    # One check at a time per checkout: they share the cache, the worktree, the output and the demo port.
    if command -v flock >/dev/null; then
      exec 9>"$CACHE_ROOT/lock"
      flock -n 9 || die "another visual check is running in this checkout"
    else
      echo "visual-kit: flock not found; two checks at once in this checkout would collide (cache, worktree, demo port)" >&2
    fi
    # A CACHE_HEAD filing killed mid-copy leaves `<key>.tmp`; nothing reads it, so drop any (under the lock above when
    # flock exists).
    rm -rf "$CACHE_ROOT"/*.tmp
    # BASE_ENTRY is what the base is read from; a capture only ever writes $CACHE, the entry of these routes. A narrowed
    # check without one of its own reads the full render of the same commit and harness, if there is one.
    find_base() {
      local key_files=$1 full
      CACHE="$CACHE_ROOT/$(cache_key "$MERGE_BASE" "$ROUTES" "$key_files")"
      BASE_ENTRY=$CACHE NARROW=0
      if [ "$FRESH" = 0 ] && [ -n "$ROUTES" ] && [ ! -d "$CACHE/shots" ]; then
        full="$CACHE_ROOT/$(cache_key "$MERGE_BASE" "" "$key_files")"
        if [ -d "$full/shots" ]; then BASE_ENTRY=$full NARROW=1; fi
      fi
    }
    # The base under its own key first. Without it, and with no way to install the merge base's dependencies, the base
    # is the working tree's: rendered with links into its folders, and looked up and filed under its key.
    find_base "$OWN_KEY_FILES"
    BASE_KIND=own
    if [ -n "$CHANGED" ] && [ -z "$BASE_DEPS_SETUP" ] && { [ "$FRESH" = 1 ] || [ ! -d "$BASE_ENTRY/shots" ]; }; then
      echo "visual-kit: warning: $CHANGED changed since the merge base and baseDepsSetup is not set: both sides use the working tree's dependencies, so the visual effect of that change is not shown" >&2
      BASE_KIND=working-tree
      find_base "$KEY_FILES"
    fi
    # Why the merge base's demo did not start, when it did not: there is then nothing to compare with.
    BASE_DOWN=""
    rm -f "$OUT/base-log.txt"
    if [ "$FRESH" = 1 ] || [ ! -d "$BASE_ENTRY/shots" ]; then
      echo "visual-kit: capturing the base ($(git rev-parse --short "$MERGE_BASE"), merge-base with $BASE_REF)"
      WORKTREE="$CACHE.wt"
      mkdir -p "$(dirname "$WORKTREE")"
      # A SIGKILLed earlier run leaves its worktree behind: drop that one (and only that one) first.
      git worktree remove --force "$WORKTREE" 2>/dev/null || true
      rm -rf "$WORKTREE"
      git worktree add --detach --force "$WORKTREE" "$MERGE_BASE" >/dev/null
      # baseHarness: the head's copy of the harness replaces the merge base's, so only the app differs between the sides.
      # Before the baseDeps links below: replacing a folder must not delete a dependency link inside it.
      set -f
      for f in $BASE_HARNESS; do
        rm -rf "${WORKTREE:?}/$f"
        n=0
        while IFS= read -r -d '' file; do
          [ -f "$file" ] || continue
          mkdir -p "$WORKTREE/$(dirname "$file")"
          cp -p "$file" "$WORKTREE/$file"
          n=$((n + 1))
        done < <(git ls-files -z -co --exclude-standard -- ":(literal)$f")
        [ "$n" -gt 0 ] || echo "visual-kit: baseHarness \"$f\" matches no file in the working tree; the base gets none of it (typo?)" >&2
      done
      set +f
      # With changed files and a command, the base installs its own dependencies and gets no link at all: the command
      # must not be able to write into the working tree's folders.
      if [ -n "$CHANGED" ] && [ -n "$BASE_DEPS_SETUP" ]; then
        setup_base_deps "$WORKTREE"
      else
        for dep in $BASE_DEPS; do
          [ -e "$ROOT/$dep" ] || continue
          mkdir -p "$WORKTREE/$(dirname "$dep")"
          [ -e "$WORKTREE/$dep" ] || ln -s "$ROOT/$dep" "$WORKTREE/$dep"
        done
      fi
      # A base that does not start leaves no cache entry, so the next check tries it again.
      rm -rf "$CACHE/shots" "$CACHE/complete"
      # Only the start of this demo may fail: the default branch may be what the change under check repairs.
      if try_demo "$WORKTREE"; then
        # Scenes are read from the working tree's config, so one that needs a selector the base does not have
        # yet fails here. That is expected for new UI: it shows up as "new" in the report.
        # `complete` marks a base where every scene rendered: only such a base can stand in for the head (below).
        if capture check "$CACHE/shots"; then touch "$CACHE/complete"
        else echo "visual-kit: some scenes failed on the base; they will show as new" >&2; fi
        stop_demo
        # Only a base that rendered something is worth keeping: an empty one (broken demo, no scene matched)
        # would be reused forever and make every shot look new.
        if ! compgen -G "$CACHE/shots/*.png" >/dev/null; then
          rm -rf "$CACHE/shots" "$CACHE/complete"
          echo "visual-kit: the base rendered no shots; it is not cached and everything will show as new" >&2
        fi
      else
        BASE_DOWN=$DEMO_ERROR
        # The tail as printed above, capped in size for the report; compare takes the escape sequences out.
        tail -40 "$DEMO_LOG" | tail -c 16384 >"$OUT/base-log.txt"
        stop_demo
        echo "visual-kit: the merge base does not start ($BASE_DOWN); there is no comparison, going on with the working tree" >&2
      fi
      git worktree remove --force "$WORKTREE"; WORKTREE=""
    else
      echo "visual-kit: reusing the cached base ($(git rev-parse --short "$MERGE_BASE"))"
      [ "$NARROW" = 0 ] || echo "visual-kit: it is a full render; only the scenes of --routes are compared"
    fi
    # For a caller that saves the cache (the shared CI workflow): which key this base belongs under.
    if [ -z "$BASE_DOWN" ] && compgen -G "$BASE_ENTRY/shots/*.png" >/dev/null; then echo "$BASE_KIND" >"$OUT/base-deps"; fi
    rm -rf "$OUT/base"
    if [ -z "$BASE_DOWN" ] && [ -d "$BASE_ENTRY/shots" ]; then cp -R "$BASE_ENTRY/shots" "$OUT/base"; else mkdir -p "$OUT/base"; fi
    # A full render holds more than was asked for: drop the other scenes' shots, or the report would call them removed.
    # The image does it, as only it knows which scenes a route selects.
    [ "$NARROW" = 0 ] || kit "$OUT" narrow --config "$CONFIG" --routes "$ROUTES" --dir /out/base
    rm -rf "$OUT/head" "$OUT/cached-head"
    # CACHE_HEAD (below) files full renders only: a narrowed one must never stand in for a full one.
    FILE_HEAD=0
    if [ "${CACHE_HEAD:-0}" != 0 ]; then
      if [ -z "$ROUTES" ]; then FILE_HEAD=1
      else echo "visual-kit: CACHE_HEAD is set, but --routes narrows this render; only a full render is cached" >&2
      fi
    fi
    HEAD_RC=0
    # A check of the merge base itself (a push to the default branch, run to fill the base cache) would render the same
    # tree twice. When HEAD is the merge base, nothing is changed or
    # untracked, no listed file differs from it (an ignored one can), every scene rendered on the base and no --repeat
    # asks for a second capture, the base render is the head render.
    SAME_TREE=0
    if [ "$REPEAT" = 1 ] && [ -z "$CHANGED" ] && [ -f "$BASE_ENTRY/complete" ] && [ "$(git rev-parse HEAD)" = "$MERGE_BASE" ]; then
      # An unreadable status counts as changed: only a tree known to be clean may skip its own render.
      if ! STATUS=$(git status --porcelain); then
        echo "visual-kit: HEAD is the merge base, but git status failed; capturing the working tree anyway" >&2
      elif [ -n "$STATUS" ]; then
        echo "visual-kit: HEAD is the merge base, but the tree has changes ($(printf '%s\n' "$STATUS" | head -3 | sed 's/^...//' | paste -sd, -)); capturing it"
      else
        SAME_TREE=1
      fi
    fi
    if [ "$SAME_TREE" = 1 ]; then
      echo "visual-kit: the working tree is the merge base ($(git rev-parse --short "$MERGE_BASE")) with no changes; its base render is the head"
      cp -R "$OUT/base" "$OUT/head"
      # The head is the base entry, already filed under this commit's key: CACHE_HEAD's marker says so too.
      if [ "$FILE_HEAD" = 1 ]; then git rev-parse HEAD > "$OUT/cached-head"; fi
    else
      echo "visual-kit: capturing the working tree"
      start_demo "$ROOT"
      capture check "$OUT/head" || HEAD_RC=$?
      stop_demo
    fi
    # --repeat N: capture the working tree N-1 more times and hold each against the first run (below).
    rm -rf "$OUT"/repeat-* "$OUT"/determinism-*
    REPEAT_RC=0
    if [ "$REPEAT" -gt 1 ] && [ "$HEAD_RC" = 0 ]; then
      for i in $(seq 2 "$REPEAT"); do
        echo "visual-kit: capturing the working tree again ($i of $REPEAT, determinism)"
        start_demo "$ROOT"
        capture check "$OUT/repeat-$i" || REPEAT_RC=$?
        stop_demo
      done
    fi
    # Committed baselines (visual/baselines) are a second comparison for the scenes that have one (the merge base still
    # decides the verdict); the config lets the report tell whether they were rendered with today's viewport table.
    # The config also carries the pixel tolerance (maxDiffPixels, threshold), which compare resolves per scene.
    BASELINES="$(dirname "$CONFIG")/baselines" BASELINE_ARGS=()
    if [ -d "$BASELINES" ]; then BASELINE_ARGS=(--baselines "/work/$BASELINES"); fi
    # HEALTH_GATE=1 (any non-empty value but 0) adds --fail-on-health: a new console error or serious/critical axe node exits 3.
    [ "${HEALTH_GATE:-0}" = 0 ] || BASELINE_ARGS+=(--fail-on-health)
    [ -z "$BASE_DOWN" ] || BASELINE_ARGS+=(--no-base "$BASE_DOWN" --base-log /out/base-log.txt)
    COMPARE_RC=0; kit "$OUT" compare --base /out/base --head /out/head --out /out/report ${BASELINE_ARGS[@]+"${BASELINE_ARGS[@]}"} --config "$CONFIG" || COMPARE_RC=$?
    # Two captures of one tree must agree (same tolerance as the real compare); no baselines, no health: only pixels and presence.
    UNSTABLE=0
    if [ "$REPEAT" -gt 1 ] && [ "$HEAD_RC" = 0 ]; then
      for i in $(seq 2 "$REPEAT"); do
        DET_RC=0; kit "$OUT" compare --base /out/head --head "/out/repeat-$i" --out "/out/determinism-$i" --config "$CONFIG" --fail-on-unstable || DET_RC=$?
        [ "$DET_RC" = 0 ] || UNSTABLE=1
      done
    fi
    # CACHE_HEAD=1 (any non-empty value but 0; `false` counts as set), without --routes: file this render as the base for
    # its own commit too, so a later check with the same cache key (same commit, image, config, hooks, harness and
    # DEMO_NOW: the next push to the default branch checked against its parent, or a pull request branching from this
    # commit that leaves the harness alone) reuses it instead of rendering it again. Only a clean tree where every scene
    # rendered and every --repeat capture agreed is that commit. Staged and moved into place, so a run killed mid-copy
    # leaves no partial entry (a leftover `.tmp` is dropped at the next check). `$OUT/cached-head` (the commit) tells a
    # caller the render is filed; a head that is the base render already is filed under that key, and gets the marker too.
    if [ "$FILE_HEAD" = 1 ] && [ "$SAME_TREE" = 0 ]; then
      WHY=""
      if [ "$HEAD_RC" != 0 ]; then WHY="a scene failed to render"
      elif [ "$REPEAT_RC" != 0 ]; then WHY="a scene failed to render on a --repeat capture"
      elif [ "$UNSTABLE" != 0 ]; then WHY="the --repeat captures did not agree"
      elif ! STATUS=$(git status --porcelain); then WHY="git status failed"
      elif [ -n "$STATUS" ]; then WHY="the tree has changes ($(printf '%s\n' "$STATUS" | head -3 | sed 's/^...//' | paste -sd, -))"
      elif ! compgen -G "$OUT/head/*.png" >/dev/null; then WHY="nothing rendered"
      fi
      if [ -z "$WHY" ]; then
        HEAD_SHA=$(git rev-parse HEAD)
        HEAD_CACHE="$CACHE_ROOT/$(cache_key "$HEAD_SHA" "" "$KEY_FILES")"
        rm -rf "$HEAD_CACHE.tmp"
        mkdir -p "$HEAD_CACHE.tmp"
        cp -R "$OUT/head" "$HEAD_CACHE.tmp/shots"
        touch "$HEAD_CACHE.tmp/complete"
        rm -rf "$HEAD_CACHE"
        mv "$HEAD_CACHE.tmp" "$HEAD_CACHE"
        printf '%s\n' "$HEAD_SHA" > "$OUT/cached-head"
        echo "visual-kit: cached this commit's render ($(git rev-parse --short HEAD)) as the base for checks that start from it"
      else
        echo "visual-kit: CACHE_HEAD is set, but $WHY; this render is not cached" >&2
      fi
    fi
    echo "visual-kit: report at ${OUT#"$ROOT"/}/report/index.html (summary: ${OUT#"$ROOT"/}/report/summary.md)"
    # The report exists even when a scene failed on the working tree, but the failure is not forgotten.
    [ "$HEAD_RC" = 0 ] || die "some scenes failed to render on the working tree (see above)"
    if [ "$COMPARE_RC" != 0 ]; then
      echo "visual-kit: the report's verdict failed the check (exit $COMPARE_RC; see summary.md)" >&2
    fi
    # A capture that does not repeat says nothing reliable about the verdict above, so it decides the exit code.
    if [ "$UNSTABLE" = 1 ]; then
      echo "visual-kit: not deterministic: two captures of this tree differ (reports: ${OUT#"$ROOT"/}/determinism-*/index.html; there \"base\" is the first capture, \"head\" the repeat)" >&2
      exit 4
    fi
    # A scene that failed on a repeat only is not a verdict on the first run; if the shots still compared equal, say so.
    [ "$REPEAT_RC" = 0 ] || die "some scenes failed to render on a repeat capture of the working tree (see above)"
    [ "$COMPARE_RC" = 0 ] || exit "$COMPARE_RC"
    ;;
esac
