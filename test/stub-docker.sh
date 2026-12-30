#!/bin/bash
# A stand-in for `docker` in the launcher tests. Logs every call (STUB_LOG), answers `env` with a demo that is only
# an echo and a sleep, and, for a capture with the host-hook channel mounted, plays the container: it files the
# request in $STUB_HOSTCALL (printf %b format) and copies the launcher's answer to $STUB_LOG.res. Without an answer
# it withdraws the request like the runner does (STUB_KEEP_REQUEST=1 keeps it), then lingers STUB_LINGER seconds.
echo "$*" >>"$STUB_LOG"
case " $* " in
  *" env --config "*)
    printf "DEMO_START='%secho DEMO_READY; exec sleep 60'\nDEMO_URL='http://127.0.0.1:1'\nDEMO_READY='DEMO_READY'\nDEMO_TIMEOUT='5'\nBASE_DEPS='%s'\nBASE_DEPS_SETUP='%s'\nCACHE_KEY_FILES='%s'\nBASE_HARNESS='%s'\n" "${STUB_DEMO_PREFIX-}" "${STUB_BASE_DEPS-}" "${STUB_BASE_DEPS_SETUP-}" "$STUB_KEY_FILES" "${STUB_BASE_HARNESS-}" ;;
  # `narrow`, and `compare` with STUB_REAL_COMPARE=1, run the real CLI: the launcher's cwd is the repo, /out is the mount.
  *" narrow --config "* | *" compare --base /out/base "*)
    case "$*" in *" compare "*) [ -n "${STUB_REAL_COMPARE-}" ] || exit 0 ;; esac
    host_out=$(printf '%s\n' "$@" | sed -n 's#^\(.*\):/out$#\1#p')
    args=() seen=
    for a in "$@"; do
      [ -z "$seen" ] || args+=("${a/#\/out\//$host_out/}")
      [ "$a" != stub ] || seen=1
    done
    exec node "$STUB_CLI" "${args[@]}" ;;
  *" compare "*"--fail-on-unstable"*) exit "${STUB_UNSTABLE_RC:-0}" ;; # STUB_UNSTABLE_RC=4 plays a nondeterministic capture
  # STUB_IMAGE_CONTENT plays the image's layers and config, STUB_IMAGE_ID its id (a rebuild changes only the id).
  # The launcher no longer asks for `{{.Id}}`: this arm is reached only if it is changed back to keying on the id, and
  # then it makes the "rebuild keeps the cached base" test fail. Keep it.
  *" image inspect --format {{.Id}} "*) echo "${STUB_IMAGE_ID:-sha256:stubimage}" ;;
  *" image inspect "*) echo "${STUB_IMAGE_CONTENT:-[\"sha256:layer\"]{}}" ;;
  *" capture "*)
    case "$*" in *"/out/${STUB_FAIL_CAPTURE:-no-such-dir}"*) exit 1 ;; esac # STUB_FAIL_CAPTURE=<dir under /out> makes that capture fail
    # STUB_WRITE_PNG=1: the capture leaves one shot in its --out folder, as a real one would.
    if [ -n "${STUB_WRITE_PNG-}" ]; then
      host_out=$(printf '%s\n' "$@" | sed -n 's#^\(.*\):/out$#\1#p')
      sub=$(printf '%s\n' "$@" | sed -n 's#^/out/\(.*\)$#\1#p' | head -1)
      # STUB_SHOTS="x.png y.png" names them; STUB_PNG is the file each is a copy of.
      if [ -n "$host_out" ] && [ -n "$sub" ]; then
        mkdir -p "$host_out/$sub"
        echo stub >"$host_out/$sub/.visual-kit"
        for shot in ${STUB_SHOTS:-a.png}; do
          if [ -n "${STUB_PNG-}" ]; then cp "$STUB_PNG" "$host_out/$sub/$shot"; else echo png >"$host_out/$sub/$shot"; fi
        done
      fi
    fi
    if [ -n "${STUB_HOSTCALL-}" ]; then
      dir=$(printf '%s\n' "$@" | sed -n 's#^\(.*\):/hostcall$#\1#p')
      if [ -n "$dir" ]; then
        printf '%b' "$STUB_HOSTCALL" >"$dir/req-t.tmp" && mv "$dir/req-t.tmp" "$dir/req-t"
        for _ in $(seq "${STUB_HOSTCALL_WAIT:-100}"); do [ -f "$dir/res-t" ] && break; sleep 0.1; done
        if [ -f "$dir/res-t" ]; then cp "$dir/res-t" "$STUB_LOG.res"
        elif [ -z "${STUB_KEEP_REQUEST-}" ]; then rm -f "$dir/req-t"; fi # the runner withdraws a request it gave up on
        # The capture outlives the request for STUB_LINGER seconds, then says whether the hook (pid in STUB_PIDFILE) is still alive.
        # A second request, filed once the first was answered: proves the watcher went on serving.
        if [ -n "${STUB_HOSTCALL2-}" ] && [ -f "$dir/res-t" ]; then
          printf '%b' "$STUB_HOSTCALL2" >"$dir/req-u.tmp" && mv "$dir/req-u.tmp" "$dir/req-u"
          for _ in $(seq 100); do [ -f "$dir/res-u" ] && break; sleep 0.1; done
          cp "$dir/res-u" "$STUB_LOG.res2" 2>/dev/null
        fi
        sleep "${STUB_LINGER:-0}"
        if [ -n "${STUB_PIDFILE-}" ]; then
          if kill -0 "$(cat "$STUB_PIDFILE" 2>/dev/null)" 2>/dev/null; then echo alive; else echo gone; fi >"$STUB_LOG.alive"
        fi
      fi
    fi ;;
esac
