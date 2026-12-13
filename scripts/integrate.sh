#!/usr/bin/env bash
# make integrate: merge your feature branch into the shared `integration` branch of its repo and push it.
#
#   make integrate                 every repo of your agent tree that is ahead of main, else the repo you are in
#   bash scripts/integrate.sh init the owner's one-time setup: create `integration` from main in each of the five repos
#
# `integration` is the union of finished, tested features. It always contains main (a merge of main is made
# first when main moved). The merge is built in a temporary detached worktree, so your checkout is never
# touched; a lost race (someone pushed first) fetches and tries again, up to 5 times. A conflict stops with
# the fix: merge origin/integration into your branch, resolve it there, re-run. Nothing is forced.
# Run `make check` first: integrate does not test. `make dev-ship BOX=<alias>` then puts integration on a box.
set -uo pipefail
. "${RB4_HELPER:-$(dirname "${BASH_SOURCE[0]}")/require_bash4.sh}"  # bash 4+ guard, first: see the helper
HERE="${FSR_TOOL_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
die() { echo "integrate: $*" >&2; exit 2; }
say() { echo "integrate: $*"; }
remote_of() { local r; r="$(git -C "$1" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"; echo "${r:-origin}"; }
name_of() { local c; c="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)"; if [[ "$(basename "$c")" == .git ]]; then basename "$(dirname "$c")"; else basename "$c"; fi; }
if [[ -n "${RUN_FROM_MAIN_SHA:-}" ]]; then source <(git -C "$HERE" show "$RUN_FROM_MAIN_SHA:scripts/fetch_retry.sh") || die "could not load fetch_retry.sh from main"
else . "$HERE/scripts/fetch_retry.sh"; fi
fetch() { fetch_retry "$@" 2>/dev/null; }

# A checkout with uncommitted TRACKED changes is refused: integrate merges commits, so those files would be left
# out. The refusal names the files and the route that works when they are not yours: integrate from a worktree
# of your branch. That worktree's check reads only its own files, so an unrelated dirty checkout never blocks it.
dirty_refusal() {  # dirty_refusal <repo dir> <name> <branch>
    local d="$1" name="$2" br="$3" files n shown
    files="$(git -C "$d" status --porcelain --untracked-files=no | awk '{print $NF}')"
    n="$(printf '%s\n' "$files" | grep -c .)"
    shown="$(printf '%s\n' "$files" | head -8 | tr '\n' ' ' | sed 's/ $//')"
    (( n > 8 )) && shown+=" ..."
    die "$name has uncommitted changes to tracked files ($n: $shown). integrate merges commits only, so these would be left out: commit the ones you mean to ship and re-run. Not yours (another session's work in this checkout)? Run make integrate from your own worktree of $br instead: git -C <repo> worktree add <dir> $br, then make integrate there."
}
if [[ -n "${RUN_FROM_MAIN_SHA:-}" ]]; then source <(git -C "$HERE" show "$RUN_FROM_MAIN_SHA:scripts/integration_sync.sh") || die "could not load integration_sync.sh from main"
else . "$HERE/scripts/integration_sync.sh"; fi


integrate_one() {  # integrate_one <repo dir>
    local d="$1" name br rem head try=0 tmp wt tip
    name="$(name_of "$d")"; br="$(git -C "$d" symbolic-ref --quiet --short HEAD || true)"
    [[ -n "$br" ]] || die "$name is on a detached HEAD: make a branch (git switch -c <branch>) and commit"
    case "$br" in main|integration) die "$name is on $br: integrate a feature branch" ;; esac
    [[ -z "$(git -C "$d" status --porcelain --untracked-files=no)" ]] || dirty_refusal "$d" "$name" "$br"
    rem="$(remote_of "$d")"; head="$(git -C "$d" rev-parse HEAD)"
    # A repo whose remote has no main yet (a widget repo before its first promote): its integration starts at the
    # branch head, and merges with main are skipped until main exists. Its first main comes from promote.
    has_main=0; GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" ls-remote --exit-code --heads "$rem" main >/dev/null 2>&1 && has_main=1
    if (( ! has_main )) && ! GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" ls-remote --exit-code --heads "$rem" integration >/dev/null 2>&1; then
        push_head "$d" "$rem" "$head" && { say "$name: $rem has no main yet; created $rem/integration at $(git -C "$d" rev-parse --short "$head") from $br"; return 0; }
        die "$name: could not create $rem/integration"
    fi
    while (( try < 5 )); do
        try=$((try + 1))
        GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" ls-remote --exit-code --heads "$rem" integration >/dev/null 2>&1 \
            || die "$name: $rem has no integration branch yet (the owner creates it once: bash scripts/integrate.sh init)"
        if (( has_main )); then fetch "$d" "$rem" main integration || die "$name: could not fetch $rem main and integration"
        else fetch "$d" "$rem" integration || die "$name: could not fetch $rem integration"; fi
        if git -C "$d" merge-base --is-ancestor "$head" "refs/remotes/$rem/integration"; then
            say "$name: $br ($(git -C "$d" rev-parse --short "$head")) is already in $rem/integration"; return 0
        fi
        tmp="$(mktemp -d "${TMPDIR:-/tmp}/integrate.XXXXXX")"; wt="$tmp/wt"
        git -C "$d" worktree add -q --detach "$wt" "refs/remotes/$rem/integration" >/dev/null 2>&1 || { rm -rf "$tmp"; die "$name: could not make a temporary worktree"; }
        if (( has_main )) && ! git -C "$wt" merge-base --is-ancestor "refs/remotes/$rem/main" HEAD; then
            git -C "$wt" merge -q --no-ff --no-edit -m "Merge main into integration" "refs/remotes/$rem/main" >/dev/null 2>&1 \
                || { git -C "$wt" merge --abort >/dev/null 2>&1; git -C "$d" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$tmp"
                     die "$name: main does not merge into integration cleanly; the owner resolves that on integration"; }
        fi
        if ! git -C "$wt" merge -q --no-ff --no-edit -m "Merge branch '$br' into integration" "$head" >/dev/null 2>&1; then
            git -C "$wt" merge --abort >/dev/null 2>&1; git -C "$d" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$tmp"
            die "$name: $br conflicts with $rem/integration. Merge it into your branch, resolve there, run make check, commit, re-run: git merge $rem/integration"
        fi
        tip="$(git -C "$wt" rev-parse HEAD)"
        git -C "$d" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$tmp"
        if push_head "$d" "$rem" "$tip"; then
            say "$name: merged $br into $rem/integration -> $(git -C "$d" rev-parse --short "$tip")"; return 0
        fi
        say "$name: the push lost a race or was refused; fetching and trying again ($try/5)"
        sleep $((try))
    done
    die "$name: could not push integration after 5 tries (read the push error above)"
}

if [[ "${1:-}" == init ]]; then
    for n in framework conn root agenticAssistant agenticAssistantMonitor; do
        d="$(bash "$HERE/scripts/repo_paths.sh" "$n")" || die "cannot resolve $n"
        rem="$(remote_of "$d")"; fetch "$d" "$rem" main || die "$n: fetch failed"
        if git -C "$d" ls-remote --exit-code --heads "$rem" integration >/dev/null 2>&1; then say "$n: $rem already has integration"; continue; fi
        sha="$(git -C "$d" rev-parse "refs/remotes/$rem/main")"
        push_head "$d" "$rem" "$sha" && say "$n: created $rem/integration at $(git -C "$d" rev-parse --short "$sha")" || die "$n: could not create integration"
    done
    exit 0
fi

tree=""
if [[ -n "${AGENT_TREE:-}" && -f "$AGENT_TREE/agent-tree.json" ]]; then tree="$AGENT_TREE"
elif [[ -f "$(dirname "$HERE")/agent-tree.json" ]]; then tree="$(dirname "$HERE")"; fi
DIRS=()
if [[ -n "$tree" ]]; then
    for d in "$tree/framework" "$tree/connector" "$tree/root/widgets-src/agenticAssistant" "$tree/root/widgets-src/agenticAssistantMonitor" "$tree/root"; do
        [[ -e "$d/.git" ]] || continue
        rem="$(remote_of "$d")"
        [[ -n "$(git -C "$d" symbolic-ref --quiet --short HEAD)" ]] || continue
        (( $(git -C "$d" rev-list --count "refs/remotes/$rem/main..HEAD" 2>/dev/null || echo 0) > 0 )) && DIRS+=("$d")
    done
    (( ${#DIRS[@]} )) || { say "nothing in the tree is ahead of main"; exit 0; }
else
    DIRS=("$(git -C "$PWD" rev-parse --show-toplevel 2>/dev/null)") || die "not inside a git repo"
fi
for d in "${DIRS[@]}"; do integrate_one "$d"; done
