#!/usr/bin/env bash
# make promote REPO=<path|name> BRANCH=<branch>
#
# REPO is a path, or a name (framework, connector, root, agenticAssistant,
# agenticAssistantMonitor) resolved by scripts/repo_paths.sh to the copy of the
# tree the caller is in (an agent tree via AGENT_TREE, or a worktree of that repo),
# else the shared checkout. Ambiguous (inside a worktree of another repo): refuses
# and asks for a path.
#
# Merge a branch (in practice `integration`, from make batch-ship) into LOCAL main only after the
# BATCH STAMP names its head: one stamp per batch, written by scripts/batch_ship.sh once the integration
# heads were deployed to an experimental box, passed live sanity (VERIFIED) and were green in CI:
#
#   ${FSR_BATCH_DIR:-~/.cache/fsr-batch}/stamp.json
#   { box, verdict: "VERIFIED", heads: [<sha>, ...], timestamp }
#
# Merge: fast-forward when main is an ancestor of the branch, else a merge commit
# built in a temporary worktree (authored as the configured git user). main is
# then moved with `git merge --ff-only` inside whatever checkout has main checked
# out (git keeps unrelated WIP and refuses on overlap), or with update-ref when
# none does. Then pushes main to its upstream (NO_PUSH=1 skips). Never releases.
#
# A failed push ROLLS BACK: when this run moved main and the push is refused (a
# pre-push guard, the repo's own pre-push tests, the remote, the network), main
# goes back to where this run found it, so a refused push never leaves a local
# main that only a human can reset. The branch is untouched; fix it, re-stamp,
# re-run. (A main this run did not move, e.g. a re-run that finds the branch
# already merged, is left as it is and the push is just retried.)
#
# CI gate (runs first, before the stamp check): when the branch head carries .github/required-checks (one GitHub
# check-run name per line, # comments), every listed check must have COMPLETED
# with success on that exact sha (gh api .../commits/<sha>/check-runs). Pending,
# missing or failed refuses. A head GitHub has never seen is pushed as its branch
# (never main, never --force) so CI starts; re-run promote when it is done. Only
# listed checks count: a continue-on-error job reports "failure" as a check-run.
#
# FIRST MAIN (a widget repo whose main does not exist yet): when the repo has no local main, the merge creates it
# at BRANCH's head (the integration head the batch stamp names), only if its remote (origin) has no main either.
# The first publish pushes it to origin and sets main to track origin/main. The reference-transaction hook allows
# that one creation only for this exact announcement. A repo with no remote is created locally (nothing pushed).
#
# ALLOW_UNVERIFIED=1 skips the stamp check; human only, refused under Claude Code.
# PROMOTE_CI_ONLY=1 runs the CI gate and stops (batch-ship reads CI before it writes the stamp).
# PROMOTE_CI_DEFER / PROMOTE_CI_RERUN (comma or newline list of required-check names), for a framework+connector
# ship whose connector leg clones framework main and so is red until the framework lands: in a DRY RUN a listed check
# that FAILED is tolerated and reported (never tolerated in a real run); in a real run a listed check that failed is
# re-run ONCE (gh run rerun --failed, run id from the check-run's details_url) and polled within the wait window,
# and a second failure refuses as usual.
# PROMOTE_DRY_RUN=1 runs every check (CI, batch stamp) and stops before the merge.
# The reference-transaction hook (scripts/githooks) refuses any other update of
# main under Claude Code; this script hands it a one-shot allow file.
set -euo pipefail

die() { echo "promote: $*" >&2; exit 2; }

REPO="${REPO:-}"; BRANCH="${BRANCH:-}"; MAIN="${MAIN_BRANCH:-main}"
[ -n "$REPO" ] && [ -n "$BRANCH" ] || die "usage: make promote REPO=<path|name> BRANCH=<branch>"
if [ ! -d "$REPO" ] && [[ "$REPO" != */* ]]; then
  _rp="${FSR_TOOL_HOME:-}/scripts/repo_paths.sh"
  if [ "${FROM_TREE:-}" != 1 ] && [ -n "${FSR_TOOL_HOME:-}" ]; then   # policy from root main, like this script
    _rem="$(git -C "$FSR_TOOL_HOME" for-each-ref --format='%(upstream:remotename)' refs/heads/main)"; _rem="${_rem:-origin}"
    _rpt="$(mktemp "${TMPDIR:-/tmp}/repo_paths.XXXXXX")"; trap 'rm -f "$_rpt"' EXIT
    if git -C "$FSR_TOOL_HOME" show "refs/remotes/$_rem/main:scripts/repo_paths.sh" > "$_rpt" 2>/dev/null; then _rp="$_rpt"; fi
  fi
  [ -f "$_rp" ] || die "no such repo: $REPO (and no scripts/repo_paths.sh to resolve it as a name)"
  _resolved="$(bash "$_rp" resolve "$REPO")" || die "cannot resolve REPO=$REPO to one tree; pass the path: REPO=<path>"
  echo "promote: REPO=$REPO resolved to $_resolved"; REPO="$_resolved"
fi
[ -d "$REPO" ] || die "no such repo: $REPO"
command -v jq >/dev/null || die "jq is required"

if [ "${ALLOW_UNVERIFIED:-}" = 1 ] && [ -n "${CLAUDECODE:-}" ]; then
  die "ALLOW_UNVERIFIED=1 is a human-only override; refused under Claude Code. Run make doctor BOX=<box> SANITY=1 STAMP=<repo dir> first."
fi

g() { git -C "$REPO" "$@"; }
g rev-parse --git-dir >/dev/null 2>&1 || die "not a git repo: $REPO"
common="$(cd "$REPO" && cd "$(git rev-parse --git-common-dir)" && pwd)"
if [ "$(basename "$common")" = .git ]; then name="$(basename "$(dirname "$common")")"; else name="$(basename "$common")"; fi

head="$(g rev-parse --verify -q "refs/heads/$BRANCH^{commit}")" || die "no local branch '$BRANCH' in $REPO"
ZERO=0000000000000000000000000000000000000000
old="$(g rev-parse --verify -q "refs/heads/$MAIN^{commit}" || true)"   # empty: this promote creates the first main
[ "$BRANCH" != "$MAIN" ] || die "BRANCH is $MAIN"
if [ -z "$old" ]; then
  if g remote get-url origin >/dev/null 2>&1; then
    if GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$REPO" ls-remote --exit-code --heads origin "$MAIN" >/dev/null 2>&1; then
      die "no local '$MAIN' in $REPO, but origin already has $MAIN: fetch it and point local $MAIN at it, then re-run make promote (a first main is only created when origin has none)"
    fi
  fi
  echo "promote: $name has no $MAIN yet: this promote creates it at ${head:-$BRANCH}"
fi
# A local main carrying commits its remote lacks holds someone's unpushed work:
# building on it would push their commits with ours. Build on the remote main
# instead, push there, and leave the local main alone (REMOTE_ONLY).
REMOTE_ONLY=0
_up="$(g rev-parse --abbrev-ref "$MAIN@{upstream}" 2>/dev/null || true)"
if [ -n "$_up" ] && _rsha="$(g rev-parse --verify -q "refs/remotes/$_up^{commit}")" \
   && [ "$(g rev-list --count "$_rsha..$old" --not "$head")" -gt 0 ]; then
  echo "promote: local $MAIN has $(g rev-list --count "$_rsha..$old" --not "$head") commits that are not on $_up (someone's unpushed work); building on $_up and leaving local $MAIN at ${old:0:9}"
  local_main="$old"; old="$_rsha"; REMOTE_ONLY=1
fi
# --- push ---------------------------------------------------------------------
# Every push runs FROM A DETACHED WORKTREE AT THE COMMIT BEING PUSHED. A repo's
# own pre-push (the connector's: its full-suite gate) runs from the pushing
# checkout and sources files there; pushed from the shared checkout, that was
# whatever branch another session had out, not the code being pushed.
push_commit() {  # push_commit <remote> <sha> <dst ref> [git push flags...]
  local remote="$1" sha="$2" dst="$3" pw rc; shift 3
  pw="$(mktemp -d "${TMPDIR:-/tmp}/promote-push.XXXXXX")"
  if ! g worktree add -q --detach "$pw/t" "$sha" >/dev/null 2>&1; then
    rm -rf "$pw"; echo "promote: could not make a worktree at ${sha:0:9} to push from" >&2; return 1
  fi
  # A repo's pre-push may run its own .venv/bin/python (the framework's does),
  # which a fresh worktree lacks: link the checkout's, else the main clone's.
  local venv="$REPO/.venv" common
  if [ ! -d "$venv" ]; then
    common="$(cd "$REPO" && cd "$(git rev-parse --git-common-dir)" && pwd -P)"; venv="$(dirname "$common")/.venv"
  fi
  [ -d "$venv" ] && ln -s "$venv" "$pw/t/.venv"
  # The pushed commit is gated against what ships (each repo's own resolver: framework main), never a
  # framework the caller's agent tree happens to export (a stale tree FSR_SRC once reddened a main push).
  env -u FSR_SRC -u FSRPB_FRAMEWORK_DIR -u PYTHONPATH git -C "$pw/t" push "$@" "$remote" "$sha:$dst"; rc=$?
  g worktree remove --force "$pw/t" >/dev/null 2>&1 || true; g worktree prune >/dev/null 2>&1 || true
  rm -rf "$pw"
  return $rc
}
# A promoted main is verified, so it goes to its remote (the user still owns
# releases and tags; this pushes the branch only, never a tag, never --force).
# Also runs when BRANCH is already in main, so re-running finishes a failed push.
push_main() {
  if [ "${NO_PUSH:-0}" = "1" ]; then echo "promote: NO_PUSH=1, $MAIN not pushed"; return 0; fi
  local up remote rbranch
  up="$(g rev-parse --abbrev-ref "$MAIN@{upstream}" 2>/dev/null || true)"
  publish_first=""
  if [ -z "$up" ]; then
    # A main with no upstream (a repo's first main): publish it to origin and track it, when origin exists.
    if ! g remote get-url origin >/dev/null 2>&1; then echo "promote: $MAIN has no upstream, not pushed"; return 0; fi
    up="origin/$MAIN"; publish_first=1
  fi
  remote="${up%%/*}"; rbranch="${up#*/}"
  if [ -z "$publish_first" ] && [ "$(g rev-parse "$MAIN")" = "$(g rev-parse --verify -q "refs/remotes/$up" || true)" ]; then
    echo "promote: $up already at $MAIN"; return 0
  fi
  echo "promote: pushing $MAIN to $remote/$rbranch (runs that repo's pre-push gate)"
  if push_commit "$remote" "$(g rev-parse "refs/heads/$MAIN")" "refs/heads/$rbranch"; then
    if [ -n "$publish_first" ]; then
      g update-ref "refs/remotes/$up" "$(g rev-parse "refs/heads/$MAIN")"
      g branch -q --set-upstream-to="$up" "$MAIN"
      echo "promote: $MAIN published to $up and now tracks it"
    fi
    return 0
  fi
  if [ "${MOVED:-0}" = 1 ]; then
    rollback_main
    die "the push to $up was refused, so local $MAIN was put back to $old (where this run found it). $BRANCH is unchanged: fix it, re-stamp it, and re-run make promote."
  fi
  die "the push to $up failed; local $MAIN was already at this commit before this run, so it is left as is. Fix the cause and re-run make promote (it retries the push)."
}

# Put main back to $old after a refused push: the exact reverse of the update
# this run made, announced to the reference-transaction hook the same way.
rollback_main() {
  printf '%s %s\n' "$target" "${old:-$ZERO}" > "$allow"
  if [ -z "$old" ]; then
    g update-ref -d -m "promote: roll back the first $MAIN ($BRANCH; push refused)" "refs/heads/$MAIN" "$target" \
      || die "push refused AND could not delete the new $MAIN; it is at $target"
    echo "promote: push refused; removed the $MAIN this run created" >&2
    return 0
  fi
  if [ -n "$main_wt" ]; then
    # --keep: refuses rather than touch uncommitted changes that overlap the
    # files the promoted commits changed; unrelated WIP survives.
    git -C "$main_wt" reset -q --keep "$old" \
      || die "push refused AND could not restore $MAIN in $main_wt (uncommitted changes overlap). $MAIN is at $target; restore it with: git -C $main_wt reset --keep $old"
  else
    g update-ref -m "promote: roll back $BRANCH (push refused)" "refs/heads/$MAIN" "$old" "$target" \
      || die "push refused AND could not restore $MAIN; it is at $target, was $old"
  fi
  [ "$(g rev-parse "refs/heads/$MAIN")" = "$old" ] \
    || die "push refused and $MAIN did not return to $old; check it by hand"
  echo "promote: push refused; rolled local $MAIN back to $old" >&2
}

if [ -n "$old" ] && g merge-base --is-ancestor "$head" "$old"; then echo "promote: $BRANCH ($head) is already in $MAIN."; push_main; exit 0; fi

# --- CI gate (first) ----------------------------------------------------------
# CI comes BEFORE the stamp check: a required check that goes red on the branch
# head (the connector's 'test (bundled framework)' leg, which a local run does
# not mirror) used to surface only after the live proof was already spent.
ci_gate() {
  local req up remote url slug runs missing="" bad="" name st co src="$head"
  req="$(g show "$src:.github/required-checks" 2>/dev/null | sed 's/#.*//; s/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' || true)"
  if [ -z "$req" ]; then
    return 0
  fi
  echo "promote: checking required CI first (before the stamp and merge checks): $(printf '%s' "$req" | paste -sd, -) on ${head:0:9}; waits for it to finish if it is still running"
  command -v gh >/dev/null || die "refusing: $BRANCH lists required CI checks but gh is not installed"
  up="$(g rev-parse --abbrev-ref "$MAIN@{upstream}" 2>/dev/null || true)"; remote="${up%%/*}"
  [ -n "$up" ] || { g remote get-url origin >/dev/null 2>&1 && remote=origin; }   # a first main publishes to origin
  [ -n "$remote" ] || die "refusing: $BRANCH lists required CI checks but $MAIN tracks no remote"
  url="$(g remote get-url "$remote")"
  slug="$(printf '%s' "$url" | sed -E 's#^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)##; s#\.git$##')"
  [ "$slug" != "$url" ] || die "refusing: $remote ($url) is not a GitHub remote; cannot read CI for $head"
  # Wait for CI here rather than refusing and asking for a re-run: poll the
  # check-runs until every required check has completed (PROMOTE_CI_WAIT
  # seconds, default 900; PROMOTE_CI_POLL between polls, default 15). A head
  # GitHub has not seen is pushed as its branch first, so CI starts.
  local wait_s="${PROMOTE_CI_WAIT:-900}" poll="${PROMOTE_CI_POLL:-15}" pushed=0 deadline said="" prd=""
  local defer="" rerun="" deferred="" reran="" url_d rid old_id=""
  defer="$(printf '%s' "${PROMOTE_CI_DEFER:-}" | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' || true)"
  rerun="$(printf '%s' "${PROMOTE_CI_RERUN:-}" | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' || true)"
  deadline=$((SECONDS + wait_s))
  local wait_t0=$SECONDS
  while :; do
    missing=""; bad=""
    if ! runs="$(gh api "repos/$slug/commits/$head/check-runs?per_page=100" --jq '.check_runs[] | [.name, .status, (.conclusion // ""), (.details_url // ""), (.id | tostring)] | @tsv' 2>&1)"; then
      if printf '%s' "$runs" | grep -qiE 'No commit found|HTTP 422|HTTP 404'; then
        if [ "$pushed" = 0 ]; then
          echo "promote: $head is not on GitHub yet; pushing $BRANCH so CI runs on it"
          push_commit "$remote" "$head" "refs/heads/$BRANCH" -q || die "refusing: could not push $BRANCH to start CI"
          pushed=1
        fi
        runs=""; missing=" (CI has not started on $head yet)"
      else
        die "refusing: could not read CI for $head: $runs"
      fi
    else
      deferred=""
      while IFS= read -r name; do
        # a re-run check: only a run newer than the failed one counts (the old failure may still be listed)
        if [ -n "$reran" ] && [ "$reran" = "$name" ]; then
          st="$(printf '%s\n' "$runs" | awk -F'\t' -v n="$name" -v o="$old_id" '$1==n && ($5+0 > o+0 || $2 != "completed") {print $2"\t"$3}' | tail -1)"
        else
          st="$(printf '%s\n' "$runs" | awk -F'\t' -v n="$name" '$1==n {print $2"\t"$3}' | tail -1)"
        fi
        if [ -z "$st" ]; then missing="$missing '$name'"; continue; fi
        co="${st#*	}"; st="${st%%	*}"
        if [ "$st" != completed ]; then missing="$missing '$name'($st)"
        elif [ "$co" != success ]; then
          if [ "${PROMOTE_DRY_RUN:-}" = 1 ] && printf '%s\n' "$defer" | grep -qxF -- "$name"; then
            deferred="$deferred '$name'($co)"
          elif [ -z "$reran" ] && [ "${PROMOTE_DRY_RUN:-}" != 1 ] && printf '%s\n' "$rerun" | grep -qxF -- "$name"; then
            url_d="$(printf '%s\n' "$runs" | awk -F'\t' -v n="$name" '$1==n {print $4}' | tail -1)"
            rid="$(printf '%s' "$url_d" | sed -nE 's#.*/actions/runs/([0-9]+)(/.*)?$#\1#p')"
            [ -n "$rid" ] || die "refusing: required CI failed on $head: '$name'($co) and its run id is not in details_url ($url_d), so it cannot be re-run"
            old_id="$(printf '%s\n' "$runs" | awk -F'\t' -v n="$name" '$1==n {print $5}' | sort -n | tail -1)"
            echo "promote: '$name' failed on ${head:0:9} (it clones framework main); re-running it once now that the framework landed (run $rid)"
            gh run rerun "$rid" -R "$slug" --failed >/dev/null 2>&1 || die "refusing: required CI failed on $head: '$name'($co) and the re-run could not be started (gh run rerun $rid -R $slug --failed)"
            reran="$name"
            missing="$missing '$name'(re-run started)"
          else
            bad="$bad '$name'($co)"
          fi
        fi
      done <<< "$req"
      [ -z "$bad" ] || die "refusing: required CI failed on $head:$bad"
      [ -n "$missing" ] || break
      if [ "$pushed" = 0 ] && ! printf '%s' "$runs" | grep -q .; then
        push_commit "$remote" "$head" "refs/heads/$BRANCH" -q 2>/dev/null || true; pushed=1
      fi
      # No run at all: the repo's CI may run only on pull requests (the
      # framework's does). Open one for the branch, once, unless it has one.
      if [ -z "$prd" ] && ! printf '%s' "$runs" | grep -q .; then
        prd=1
        if [ "$(gh pr list -R "$slug" --head "$BRANCH" --state open --json number --jq length 2>/dev/null)" = 0 ]; then
          echo "promote: no CI run on ${head:0:9}; opening a pull request for $BRANCH so CI runs"
          # Title and body from the head commit: --fill diffs against a LOCAL main, which an
          # agent tree does not have ("ambiguous argument main...<branch>").
          gh pr create -R "$slug" --base "$MAIN" --head "$BRANCH" --title "$(g log -1 --format=%s "$head")" --body "$(g log -1 --format=%b "$head")" >/dev/null || echo "promote: could not open a pull request for $BRANCH" >&2
        fi
      fi
    fi
    [ "$SECONDS" -lt "$deadline" ] || die "refusing: required CI not finished on $head after ${wait_s}s:$missing (gh run watch -R $slug, then re-run make promote)"
    [ -n "$said" ] || { echo "promote: waiting for CI on ${head:0:9}:$missing (up to ${wait_s}s)"; said=1; }
    sleep "$poll"
  done
  [ -z "$deferred" ] || echo "promote: deferred:$deferred failed on ${head:0:9}; re-run after the framework lands (the door does this once, after the framework merge)"
  echo "promote: CI green on $head ($(printf '%s' "$req" | paste -sd, -))${deferred:+ except deferred$deferred}"
}
if [ "${ALLOW_UNVERIFIED:-}" = 1 ]; then echo "promote: WARNING CI gate skipped (ALLOW_UNVERIFIED=1, human)" >&2; else ci_gate; fi
[ "${PROMOTE_CI_ONLY:-}" = 1 ] && { echo "promote: PROMOTE_CI_ONLY=1, nothing merged"; exit 0; }

# --- proof: the batch stamp must name this head ------------------------------------
stamp_file="${FSR_BATCH_DIR:-$HOME/.cache/fsr-batch}/stamp.json"
proof=""; why="no batch stamp at $stamp_file"
if [ -f "$stamp_file" ]; then
  v="$(jq -r '.verdict // ""' "$stamp_file" 2>/dev/null)"
  if [ "$v" != VERIFIED ]; then why="the batch stamp verdict is '${v:-?}', not VERIFIED"
  elif [ "$(jq -r --arg h "$head" '(.heads // []) | index($h) // empty' "$stamp_file" 2>/dev/null)" = "" ]; then
    why="the batch stamp does not name $head (it covers: $(jq -r '(.heads // []) | map(.[0:9]) | join(" ")' "$stamp_file" 2>/dev/null))"
  else proof="$stamp_file"; fi
fi
if [ -z "$proof" ]; then
  if [ "${ALLOW_UNVERIFIED:-}" = 1 ]; then
    echo "promote: WARNING no live proof ($why); ALLOW_UNVERIFIED=1 given by a human." >&2
  else
    die "refusing: $why. Main moves only through make batch-ship BOX=<experimental alias>, which deploys the integration heads, proves them live and writes the batch stamp."
  fi
fi

if [ "${PROMOTE_DRY_RUN:-}" = 1 ]; then
  echo "promote: DRY RUN: $BRANCH (${head:0:9}) is ready to merge into $MAIN (CI and the batch stamp checked); nothing merged"
  exit 0
fi


tmp=""; wt=""; allow=""; MOVED=0; main_wt=""; target=""
cleanup() {
  [ -n "$allow" ] && rm -f "$allow"
  if [ -n "$wt" ]; then git -C "$REPO" worktree remove --force "$wt" >/dev/null 2>&1 || true; fi
  [ -n "$tmp" ] && rm -rf "$tmp"
  return 0
}
trap cleanup EXIT

# --- merge --------------------------------------------------------------------
if [ -z "$old" ]; then
  target="$head"; kind="creation"
elif g merge-base --is-ancestor "$old" "$head"; then
  target="$head"; kind="fast-forward"
else
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/promote.XXXXXX")"; wt="$tmp/wt"
  g worktree add --detach "$wt" "$old" >/dev/null 2>&1 || die "could not create a temp worktree of $MAIN"
  git -C "$wt" merge --no-ff --no-edit -m "Merge branch '$BRANCH'" "$head" >/dev/null \
    || { git -C "$wt" merge --abort >/dev/null 2>&1 || true; die "merge of $BRANCH into $MAIN conflicts; merge $MAIN into $BRANCH, re-run live-sanity, retry."; }
  target="$(git -C "$wt" rev-parse HEAD)"; kind="merge commit"
fi

# One-shot allow for the reference-transaction hook: exactly this main update.
allow="$common/fsr-promote-allow"
printf '%s %s\n' "${old:-$ZERO}" "$target" > "$allow"

if [ "$REMOTE_ONLY" = 1 ]; then
  rm -f "$allow"
  push_commit "${_up%%/*}" "$target" "refs/heads/${_up#*/}" \
    || die "the push of $target to $_up was refused; nothing changed locally."
  echo "promote: $name: $BRANCH ($head) is on $_up as $kind -> $target (local $MAIN still at ${local_main:0:9})"
  exit 0
fi

# Where is main checked out (if anywhere)?
main_wt=""
while IFS= read -r line; do
  case "$line" in
    "worktree "*) cur="${line#worktree }" ;;
    "branch refs/heads/$MAIN") main_wt="$cur" ;;
  esac
done < <(g worktree list --porcelain)

if [ -n "$main_wt" ] && ! git -C "$main_wt" merge --ff-only -q "$target" 2>/dev/null; then
  # Someone's uncommitted edits in the checkout that has main overlap the merge.
  # Never touch their working copy: push the verified commit to the remote main
  # directly and leave the local main where it is (it fast-forwards on their pull).
  rm -f "$allow"
  up="$(g rev-parse --abbrev-ref "$MAIN@{upstream}" 2>/dev/null || true)"
  [ -n "$up" ] || die "could not move $MAIN in $main_wt (uncommitted changes overlap) and $MAIN has no upstream to push to. Nothing changed."
  echo "promote: $main_wt has uncommitted changes that overlap the merge; local $MAIN left at ${old:0:9}, pushing $target to $up directly"
  push_commit "${up%%/*}" "$target" "refs/heads/${up#*/}" \
    || die "the push of $target to $up was refused; nothing changed locally."
  echo "promote: $name: $BRANCH ($head) is on $up as $kind -> $target (local $MAIN in $main_wt still at ${old:0:9}; pull when your edits are committed)"
  exit 0
elif [ -z "$main_wt" ]; then
  g update-ref -m "promote: $BRANCH" "refs/heads/$MAIN" "$target" "${old:-$ZERO}"
fi
MOVED=1

echo "promote: $name: merged $BRANCH ($head) into local $MAIN as $kind -> $target"
if [ -n "$proof" ]; then
  echo "promote: proof $(jq -r '"box=\(.box) verdict=\(.verdict) ts=\(.timestamp)"' "$proof")"
fi
push_main
