#!/usr/bin/env bash
# Sourced by integrate.sh and batch_ship.sh.
# push_head <repo> <remote> <sha>: push <sha> to <remote>/integration from a detached worktree at the sha, so the repo's
#   pre-push gate sees that code.
# sync_main_into_integration <repo> <remote>: when <remote>/main is not in <remote>/integration, merge main into
#   integration in a temporary worktree and push it through the gates (push_head). rc 0 = integration contains main
#   (nothing to do, or merged and pushed); rc 1 = the merge conflicts (nothing changed; the owner resolves it);
#   rc 2 = the push was refused (gate failed or a lost race). Callers fetch first.
push_head() {
    local d="$1" rem="$2" sha="$3" pw rc
    pw="$(mktemp -d "${TMPDIR:-/tmp}/integrate-push.XXXXXX")"
    git -C "$d" worktree add -q --detach "$pw/t" "$sha" >/dev/null 2>&1 || { rm -rf "$pw"; return 1; }
    local venv="$d/.venv"; [[ -d "$venv" ]] && ln -s "$venv" "$pw/t/.venv"
    PREPUSH_PER_CHANGE=1 git -C "$pw/t" push -q "$rem" "$sha:refs/heads/integration"; rc=$?
    git -C "$d" worktree remove --force "$pw/t" >/dev/null 2>&1 || true; rm -rf "$pw"
    return $rc
}
sync_main_into_integration() {
    local d="$1" rem="$2" tmp wt tip
    git -C "$d" merge-base --is-ancestor "refs/remotes/$rem/main" "refs/remotes/$rem/integration" && return 0
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/integration-sync.XXXXXX")"; wt="$tmp/wt"
    git -C "$d" worktree add -q --detach "$wt" "refs/remotes/$rem/integration" >/dev/null 2>&1 || { rm -rf "$tmp"; return 2; }
    if ! git -C "$wt" merge -q --no-ff --no-edit -m "Merge main into integration" "refs/remotes/$rem/main" >/dev/null 2>&1; then
        git -C "$wt" merge --abort >/dev/null 2>&1; git -C "$d" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$tmp"; return 1
    fi
    tip="$(git -C "$wt" rev-parse HEAD)"
    git -C "$d" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$tmp"
    push_head "$d" "$rem" "$tip" || return 2
    git -C "$d" update-ref "refs/remotes/$rem/integration" "$tip"
}
