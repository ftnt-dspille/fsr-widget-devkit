#!/usr/bin/env bash
# The per-box deploy record, and the ADDITIVE rule every deploy path shares:
# a deploy to a shared experimental box must contain what is already running there.
#
# The record is ~/.cache/fsr-dev-ship/<box>.json ($FSR_DEV_SHIP_DIR overrides the dir). Backward
# compatible with what dev-ship always wrote: top-level `box` and one deployed sha per repo
# (framework, connector, agenticAssistant, agenticAssistantMonitor, root). New, alongside them:
#   "meta": { "<repo>": { "mode": "integration"|"worktree", "by": "<agent tree or user>",
#                         "branch": "...", "dirty": true|false, "at": "<utc>", "head": "<deployer HEAD>",
#                         "parts": [ { "sha", "by", "branch", "dirty", "tree", "kind" } ... ] } }
# `sha` is what the box runs. A working-tree deploy records a SNAPSHOT commit (the deployer's HEAD plus
# its uncommitted and untracked files, built with a temporary index: nothing is stashed, staged or
# moved), kept alive under refs/fsr-deployed/<box>/<repo>. `parts` lists whose work that sha contains.
#
# WORKING-TREE DEPLOY (connector dev-push / ship-dev, a widget): br_prepare <repo> <dir>
#   1. snapshot the deployer's tree; 2. if every recorded part by someone else is already contained
#   in the snapshot, deploy the deployer's own tree; 3. otherwise build a temporary detached worktree
#   at the snapshot, merge the other parts (and origin/integration) into it, and deploy THAT.
#   The deployer's own working tree, index and branch are never touched. A merge conflict stops the
#   deploy (nothing is copied) and names the files and the other agent's branch.
#   br_commit <repo> records the result once it landed.
#
# Sourced: br_init BOX, br_lock_take, br_prepare, br_commit, br_cleanup, br_replaced_parts.
# Run:     box_record.sh warn BOX REPO DIR HEAD_SHA   (parts a deploy of HEAD_SHA would replace)
#          box_record.sh write BOX REPO=SHA...        (integration-mode record, used by dev-ship)
#          box_record.sh show BOX
. "${RB4_HELPER:-$(dirname "${BASH_SOURCE[0]}")/require_bash4.sh}"  # bash 4+ guard, first: see the helper
BR_BASH_SOURCED=1; [[ "${BASH_SOURCE[0]}" == "$0" ]] && BR_BASH_SOURCED=0

_bg() { env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR git "$@"; }
_br_die() { echo "box-record: $*" >&2; return 1; }
_br_say() { echo ">> $*"; }

br_init() {  # br_init <box>
    BR_BOX="$1"
    [[ -n "$BR_BOX" ]] || { _br_die "no box given"; return 1; }
    command -v jq >/dev/null || { _br_die "jq is required"; return 1; }
    BR_DIR="${FSR_DEV_SHIP_DIR:-$HOME/.cache/fsr-dev-ship}"; mkdir -p "$BR_DIR"
    BR_STATE="$BR_DIR/$BR_BOX.json"; BR_LOCK="$BR_DIR/$BR_BOX.lock"
    BR_RUN=""; BR_OWN_LOCK=0; BR_WTS=()
}

br_who() {
    if [[ -n "${BR_BY:-}" ]]; then echo "$BR_BY"
    elif [[ -n "${AGENT_TREE:-}" ]]; then basename "$AGENT_TREE"
    else echo "${USER:-unknown}"; fi
}

# ---- the short deploy lock, shared with dev-ship (same dir, pid and since files) ------------
# A caller that already holds it (dev-ship exports BR_LOCK_HELD_BOX) is let through. So is a child of the
# holder that did not inherit that export (an old dev-ship): when the lock's pid is one of OUR ancestors the
# parent holds it for us, so we never wait on our own parent (that was a self-deadlock). We then own nothing
# and release nothing: the parent frees the lock.
_br_ancestor() {  # _br_ancestor <pid>: 0 when <pid> is an ancestor of this process
    local p="$$" want="$1" n=0
    while [[ -n "$p" && "$p" -gt 1 ]] && (( n++ < 64 )); do
        p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"
        [[ -n "$p" && "$p" == "$want" ]] && return 0
    done
    return 1
}
br_lock_take() {  # br_lock_take [wait-seconds]
    local wait="${1:-${BR_LOCK_WAIT:-300}}" t=0 pid
    [[ "${BR_LOCK_HELD_BOX:-}" == "$BR_BOX" ]] && return 0
    while ! mkdir "$BR_LOCK" 2>/dev/null; do
        pid="$(cat "$BR_LOCK/pid" 2>/dev/null || true)"
        if [[ -z "$pid" ]]; then sleep 1; pid="$(cat "$BR_LOCK/pid" 2>/dev/null || true)"; fi   # the holder is between mkdir and its pid file
        if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then rm -rf "$BR_LOCK"; continue; fi
        if _br_ancestor "$pid"; then _br_say "the deploy lock on BOX=$BR_BOX is held by this deploy's parent (pid $pid): not waiting on it"; return 0; fi
        (( t >= wait )) && { _br_die "another deploy to BOX=$BR_BOX holds the lock (pid $pid, $(cat "$BR_LOCK/by" 2>/dev/null), since $(cat "$BR_LOCK/since" 2>/dev/null)); waited ${wait}s"; return 1; }
        (( t == 0 )) && _br_say "waiting for the deploy lock on BOX=$BR_BOX (held by pid $pid, $(cat "$BR_LOCK/by" 2>/dev/null))"
        sleep 2; t=$((t + 2))
    done
    echo $$ > "$BR_LOCK/pid"; date '+%H:%M:%S' > "$BR_LOCK/since"; br_who > "$BR_LOCK/by"
    BR_OWN_LOCK=1; export BR_LOCK_HELD_BOX="$BR_BOX"
}
br_lock_release() { if [[ "$BR_OWN_LOCK" == 1 ]]; then rm -rf "$BR_LOCK"; BR_OWN_LOCK=0; unset BR_LOCK_HELD_BOX; fi; }

br_cleanup() {
    local w
    for w in "${BR_WTS[@]:-}"; do
        [[ -n "$w" ]] || continue
        _bg -C "${w%%|*}" worktree remove --force "${w##*|}" >/dev/null 2>&1 || rm -rf "${w##*|}"
        _bg -C "${w%%|*}" worktree prune >/dev/null 2>&1 || true
    done
    BR_WTS=()
    [[ -n "$BR_RUN" && -d "$BR_RUN" ]] && rm -rf "$BR_RUN"
    br_lock_release
}

_br_run() { [[ -n "$BR_RUN" ]] || BR_RUN="$(mktemp -d "$BR_DIR/run.XXXXXX")"; }

# ---- snapshot: the deployer's tree as a commit, without touching it --------------------------
# Sets SNAP_SHA (HEAD itself when the tree is clean), SNAP_HEAD, SNAP_DIRTY, SNAP_BRANCH.
br_snapshot() {  # br_snapshot <dir>
    local d="$1" idx tmp tree
    SNAP_HEAD="$(_bg -C "$d" rev-parse HEAD)" || return 1
    SNAP_BRANCH="$(_bg -C "$d" symbolic-ref --short -q HEAD || echo "(detached ${SNAP_HEAD:0:9})")"
    idx="$(_bg -C "$d" rev-parse --path-format=absolute --git-path index)"
    tmp="$(mktemp "${TMPDIR:-/tmp}/br-idx.XXXXXX")"
    if [[ -f "$idx" ]]; then cp "$idx" "$tmp"; else env GIT_INDEX_FILE="$tmp" git -C "$d" read-tree HEAD; fi
    env -u GIT_DIR -u GIT_WORK_TREE GIT_INDEX_FILE="$tmp" git -C "$d" add -A >/dev/null 2>&1 || { rm -f "$tmp"; return 1; }
    tree="$(env -u GIT_DIR -u GIT_WORK_TREE GIT_INDEX_FILE="$tmp" git -C "$d" write-tree)"; rm -f "$tmp"
    if [[ "$tree" == "$(_bg -C "$d" rev-parse 'HEAD^{tree}')" ]]; then SNAP_DIRTY=false; SNAP_SHA="$SNAP_HEAD"
    else
        SNAP_DIRTY=true
        SNAP_SHA="$(_bg -C "$d" -c core.hooksPath=/dev/null commit-tree "$tree" -p "$SNAP_HEAD" -m "deploy snapshot of $SNAP_BRANCH by $(br_who) (uncommitted work on top of ${SNAP_HEAD:0:9})")" || return 1
    fi
}

_br_have() { _bg -C "$1" cat-file -e "$2^{commit}" 2>/dev/null; }
_br_remote() { local r; r="$(_bg -C "$1" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"; echo "${r:-origin}"; }
_br_fetch() {  # best effort: a few seconds, never blocks a deploy
    local t=""; command -v timeout >/dev/null && t="timeout 30"
    GIT_TERMINAL_PROMPT=0 $t env -u GIT_DIR -u GIT_WORK_TREE git -C "$1" fetch -q "$2" "${@:3}" >/dev/null 2>&1 || true
}

# The recorded parts of <repo> as TSV: sha, by, branch, dirty, tree, kind. Old records (no meta)
# are one committed part.
_br_parts() {  # _br_parts <repo>
    [[ -f "$BR_STATE" ]] || return 0
    jq -r --arg r "$1" '
      if (.meta[$r].parts // null) != null then .meta[$r].parts[]
        | [.sha, (.by // "?"), (.branch // "?"), ((.dirty // false)|tostring), (.tree // ""), (.kind // "integration")] | @tsv
      elif (.[$r] // "") != "" then [.[$r], "unknown", "?", "false", "", "integration"] | @tsv
      else empty end' "$BR_STATE" 2>/dev/null
}

# br_prepare <repo> <dir>: sets BR_TREE (the tree to deploy: <dir> itself, or a merged temp worktree).
# Writes the new record entry to $BR_RUN/<repo>.json for br_commit. Returns 1 (with a message) on a
# conflict or when a recorded sha cannot be found: nothing may be deployed then.
br_prepare() {
    local repo="$1" d="$2" me tree_real sha by branch dirty kind tr wt files remote integ
    local -a others=() labels=()
    me="$(br_who)"; _br_run
    br_snapshot "$d" || { _br_die "$repo: cannot snapshot $d"; return 1; }
    tree_real="$(cd "$d" && pwd -P)"
    while IFS=$'\t' read -r sha by branch dirty tr kind; do
        [[ -n "$sha" ]] || continue
        [[ "$by" == "$me" && "$branch" == "$SNAP_BRANCH" ]] && continue   # my own earlier deploy: this one replaces it
        [[ -n "$tr" && "$tr" == "$tree_real" ]] && continue
        _br_have "$d" "$sha" || _br_fetch "$d" "$(_br_remote "$d")"
        if ! _br_have "$d" "$sha"; then
            _br_die "$repo: BOX=$BR_BOX runs ${sha:0:9} ($by, $branch), which this machine cannot find, so a deploy cannot be shown to contain it. Nothing was deployed."; return 1
        fi
        _bg -C "$d" merge-base --is-ancestor "$sha" "$SNAP_SHA" && continue
        others+=("$sha"); labels+=("$by on $branch (${sha:0:9})")
    done < <(_br_parts "$repo")
    BR_TREE="$d"; BR_MERGED_FROM=""
    local merged_json="[]"
    if (( ${#others[@]} > 0 )); then
        remote="$(_br_remote "$d")"; _br_fetch "$d" "$remote" integration
        integ=""; _bg -C "$d" rev-parse -q --verify "refs/remotes/$remote/integration" >/dev/null 2>&1 && integ="$(_bg -C "$d" rev-parse "refs/remotes/$remote/integration")"
        wt="$BR_RUN/wt-$repo"
        _bg -C "$d" worktree add -q --detach "$wt" "$SNAP_SHA" >/dev/null 2>&1 || { _br_die "$repo: could not build a temporary tree"; return 1; }
        BR_WTS+=("$d|$wt")
        _br_say "$repo: BOX=$BR_BOX already runs work this tree does not contain (${labels[*]}); merging it into a temporary copy of your tree"
        local i m
        for i in "${!others[@]}"; do
            m="${others[$i]}"
            if ! _bg -C "$wt" -c core.hooksPath=/dev/null -c commit.gpgsign=false merge -q --no-edit -m "deploy: merge ${labels[$i]}" "$m" >/dev/null 2>&1; then
                files="$(_bg -C "$wt" diff --name-only --diff-filter=U | tr '\n' ' ')"
                _bg -C "$wt" merge --abort >/dev/null 2>&1 || true
                _br_die "$repo: your tree conflicts with ${labels[$i]}, already on BOX=$BR_BOX, in: ${files:-(see git merge)}. Nothing was deployed. Merge that branch into yours, resolve, then deploy again (or ask $(echo "${labels[$i]}" | sed 's/ on .*//'))."; return 1
            fi
        done
        if [[ -n "$integ" ]] && ! _bg -C "$wt" merge-base --is-ancestor "$integ" HEAD; then
            if ! _bg -C "$wt" -c core.hooksPath=/dev/null -c commit.gpgsign=false merge -q --no-edit -m "deploy: merge $remote/integration" "$integ" >/dev/null 2>&1; then
                files="$(_bg -C "$wt" diff --name-only --diff-filter=U | tr '\n' ' ')"
                _bg -C "$wt" merge --abort >/dev/null 2>&1 || true
                _br_die "$repo: your tree conflicts with $remote/integration in: ${files:-(see git merge)}. Nothing was deployed. Merge integration into your branch, resolve, then deploy again."; return 1
            fi
        fi
        BR_TREE="$wt"; sha="$(_bg -C "$wt" rev-parse HEAD)"; BR_MERGED_FROM="${labels[*]}"
    else
        sha="$SNAP_SHA"
    fi
    # parts: mine, plus every earlier part this deploy had to carry (kept so the next deployer, and dev-ship, can name them)
    local parts_json
    parts_json="$(
        {
            jq -n --arg s "$SNAP_SHA" --arg by "$me" --arg b "$SNAP_BRANCH" --argjson dirty "$SNAP_DIRTY" --arg t "$tree_real" \
                '{sha:$s, by:$by, branch:$b, dirty:$dirty, tree:$t, kind:"worktree"}'
            local m
            for m in "${others[@]:-}"; do
                [[ -n "$m" ]] || continue
                _br_parts "$repo" | awk -F'\t' -v s="$m" '$1==s' | head -1 | jq -R 'split("\t") | {sha:.[0], by:.[1], branch:.[2], dirty:(.[3]=="true"), tree:.[4], kind:.[5]}'
            done
        } | jq -s '.')"
    jq -n --arg sha "$sha" --arg by "$me" --arg b "$SNAP_BRANCH" --argjson dirty "$SNAP_DIRTY" --arg head "$SNAP_HEAD" \
        --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson parts "$parts_json" \
        '{sha:$sha, meta:{mode:"worktree", by:$by, branch:$b, dirty:$dirty, at:$at, head:$head, parts:$parts}}' > "$BR_RUN/$repo.json"
    BR_SHA="$sha"
    _br_say "$repo: deploying ${sha:0:9} from ${BR_TREE} (branch $SNAP_BRANCH, $([[ "$SNAP_DIRTY" == true ]] && echo "with uncommitted changes" || echo clean))"
}

_br_state_write() {  # _br_state_write <repo> <entry-json>  (entry = {sha, meta})
    local cur="{}"; [[ -f "$BR_STATE" ]] && cur="$(cat "$BR_STATE")"
    printf '%s' "$cur" | jq --arg box "$BR_BOX" --arg r "$1" --argjson e "$2" \
        '.box=$box | .[$r]=$e.sha | .meta=((.meta // {}) + {($r):$e.meta})' > "$BR_STATE.tmp.$$" && mv "$BR_STATE.tmp.$$" "$BR_STATE"
}

# br_commit <repo> <dir>: the box now runs what br_prepare chose. Keeps the sha reachable.
br_commit() {
    local repo="$1" d="$2" e
    [[ -f "$BR_RUN/$repo.json" ]] || return 0
    e="$(cat "$BR_RUN/$repo.json")"
    _bg -C "$d" update-ref "refs/fsr-deployed/$BR_BOX/$repo" "$(echo "$e" | jq -r .sha)" >/dev/null 2>&1 || true
    _br_state_write "$repo" "$e"
}

# Integration-mode record (dev-ship): one entry per repo given as repo=sha.
br_write_integration() {
    local kv r s; local at; at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    for kv in "$@"; do
        r="${kv%%=*}"; s="${kv#*=}"
        _br_state_write "$r" "$(jq -n --arg s "$s" --arg by "$(BR_BY="${BR_BY:-dev-ship}" br_who)" --arg at "$at" \
            '{sha:$s, meta:{mode:"integration", by:$by, branch:"integration", dirty:false, at:$at, head:$s,
              parts:[{sha:$s, by:$by, branch:"integration", dirty:false, tree:"", kind:"integration"}]}}')"
    done
}

# Parts of <repo>'s record that a deploy of <head_sha> from <dir> would replace, as TSV
# (by, branch, dirty, sha) -- worktree parts only, and only those <head_sha> does not contain.
br_replaced_parts() {  # br_replaced_parts <repo> <dir> <head_sha>
    local sha by branch dirty tr kind
    while IFS=$'\t' read -r sha by branch dirty tr kind; do
        [[ "$kind" == worktree ]] || continue
        if _br_have "$2" "$sha" && _bg -C "$2" merge-base --is-ancestor "$sha" "$3"; then continue; fi
        printf '%s\t%s\t%s\t%s\n' "$by" "$branch" "$dirty" "${sha:0:9}"
    done < <(_br_parts "$1")
}
# br_set_version <repo> <version>: the version the box runs for <repo> (a widget dev-ship installed), kept in the record.
br_set_version() {
    [[ -f "$BR_STATE" ]] || return 0
    jq --arg r "$1" --arg v "$2" '.meta[$r].version = $v' "$BR_STATE" > "$BR_STATE.tmp.$$" && mv "$BR_STATE.tmp.$$" "$BR_STATE"
}

# 0 when the record for <repo> was written by a working-tree deploy.
br_is_worktree_record() { [[ -f "$BR_STATE" ]] && [[ "$(jq -r --arg r "$1" '.meta[$r].mode // "integration"' "$BR_STATE")" == worktree ]]; }

if [[ "$BR_BASH_SOURCED" == 0 ]]; then
    set -u
    cmd="${1:-}"; shift || true
    case "$cmd" in
        warn)   br_init "${1:?box}" && { br_is_worktree_record "$2" && br_replaced_parts "$2" "$3" "$4"; }; exit 0 ;;
        write)  box="${1:?box}"; shift; br_init "$box" && br_lock_take 30 && br_write_integration "$@"; rc=$?; br_lock_release; exit $rc ;;
        show)   br_init "${1:?box}" && cat "$BR_STATE" ;;
        *) echo "usage: box_record.sh warn BOX REPO DIR HEAD | write BOX repo=sha... | show BOX" >&2; exit 2 ;;
    esac
fi
