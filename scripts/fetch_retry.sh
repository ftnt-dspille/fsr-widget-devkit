#!/usr/bin/env bash
# Sourced by integrate.sh and batch_ship.sh. fetch_retry <repo> <remote> <refs...>: git fetch that survives a
# ref-lock race. Two agents fetching the same shared repo at once make git fail with "cannot lock ref ...:
# is at X but expected Y"; the loser just tries again (FETCH_TRIES, default 5; FETCH_RETRY_SLEEP seconds, default 2).
# A failure that is not a ref-lock race (no network, no such remote) is not retried.
fetch_retry() {
    local d="$1" rem="$2" try=1 max="${FETCH_TRIES:-5}" err rc
    shift 2
    while :; do
        err="$(GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" fetch -q "$rem" "$@" 2>&1)" && return 0
        rc=$?
        if (( try >= max )) || ! grep -qiE "cannot lock ref|unable to (create|update) .*lock|another git process" <<<"$err"; then
            echo "$err" >&2; return "$rc"
        fi
        echo "fetch: ref-lock race on $rem (try $try/$max); retrying" >&2
        try=$((try + 1)); sleep "${FETCH_RETRY_SLEEP:-2}"
    done
}
