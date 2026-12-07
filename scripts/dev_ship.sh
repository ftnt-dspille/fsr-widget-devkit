#!/usr/bin/env bash
# make dev-ship BOX=<experimental alias>: put the `integration` heads of the five repos on a box, recycle,
# run the live sanity once.
#
# Only integration is ever deployed: never a feature branch, never a working tree. The deploy runs from a
# persistent detached agent tree ("devship") that this script moves to each repo's origin/integration. The
# box is shared, so the deploy is ADDITIVE: the sha last deployed per repo is recorded in
# ~/.cache/fsr-dev-ship/<box>.json, and a deploy whose integration head does not contain it
# (git merge-base --is-ancestor) is refused, because it would overwrite someone's work on the box. Merge
# integration into your branch (or just `make integrate` again), then re-run.
# The one exception is a WORKING-TREE deploy by another agent (connector dev-push / ship-dev, scripts/box_record.sh):
# that is work in progress that integration was never going to contain, so dev-ship does not stop: it prints
# who and which branch it is replacing, and continues (agents are never blocked by each other's WIP).
#
# One short lock (mkdir, held only while this script runs) stops two overlapping deploys to one box: a
# second caller is refused at once and told who holds it. There is no queue, no lease and no auto box pick.
# BOX is required; a stable-role box is refused (it takes code only through make stable).
#
# Deploy mechanics are the existing ones: connector + framework through the connector's dev_push.sh, a
# widget through the harness ship.sh, then scripts/live-sanity.sh once for all five (it stamps each head).
# BATCH_EXTRA_WIDGETS=a,b (set by batch-ship WIDGETS=) adds those widget repos of BATCH_WIDGETS_SRC (default: this
# root's widgets-src) to the same integration tree: their integration heads are fetched, additive-checked, deployed
# with ship.sh, recorded and stamped by live sanity like the widgets above. Unset, nothing changes.
# DEV_SHIP_SKIP_DEPLOY=1 (test hook) stops after the checks and the state read. Exit: 0 VERIFIED or PARTIAL.
set -uo pipefail
HERE="${FSR_TOOL_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
die() { echo "dev-ship: $*" >&2; exit 2; }
say() { echo "dev-ship: $*"; }
[[ -n "${BOX:-}" ]] || die "BOX=<experimental alias> is required (there is no default box and none is picked for you)"
command -v jq >/dev/null || die "jq is required"
CONN="${CONN_REPO:-$(bash "$HERE/scripts/repo_paths.sh" conn)}"
TREE_NAME="${DEV_SHIP_TREE:-devship}"
DIR="${FSR_DEV_SHIP_DIR:-$HOME/.cache/fsr-dev-ship}"; mkdir -p "$DIR"
STATE="$DIR/$BOX.json"; LOCK="$DIR/$BOX.lock"
T0=$SECONDS

# The box must take code: known alias, env file, not stable. Same refusal every deploy path uses.
ENVF=""
if [[ -z "${DEV_SHIP_NO_BOXSH:-}" ]]; then
    out="$(BOX="$BOX" bash "$CONN/scripts/box.sh" --need env,push --make 2>"$DIR/.err.$$")" \
        || { err="$(grep -v '^[[:space:]]*$' "$DIR/.err.$$" | tail -2 | tr '\n' ' ')"; rm -f "$DIR/.err.$$"; die "BOX=$BOX cannot take code: ${err}(a stable box takes code only through make stable)"; }
    rm -f "$DIR/.err.$$"; ENVF="$(printf '%s\n' "$out" | tail -1 | awk '{print $2}')"
    [[ -n "$ENVF" ]] || die "BOX=$BOX: $CONN/scripts/box.sh named no env file (is that checkout behind main? set CONN_REPO to a current connector checkout)"
fi

# --- the lock: held only while this script runs ----------------------------------------
if ! mkdir "$LOCK" 2>/dev/null; then
    pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
        die "another dev-ship to BOX=$BOX is running (pid $pid, since $(cat "$LOCK/since" 2>/dev/null)). It holds a lock for the length of its deploy; re-run in a minute"
    fi
    rm -rf "$LOCK"; mkdir "$LOCK" 2>/dev/null || die "could not take the deploy lock $LOCK"
fi
echo $$ > "$LOCK/pid"; date '+%H:%M:%S' > "$LOCK/since"; echo "dev-ship" > "$LOCK/by"
trap 'rm -rf "$LOCK"' EXIT
# The lock is shared with the working-tree deploys (box_record.sh): the children of this script hold it
# through us (BR_LOCK_HELD_BOX) and must not run the working-tree guard (BR_SKIP): integration is the union.
export BR_LOCK_HELD_BOX="$BOX" BR_SKIP=1
# shellcheck source=box_record.sh
if [[ -n "${RUN_FROM_MAIN_SHA:-}" ]]; then
    source <(git -C "$HERE" show "$RUN_FROM_MAIN_SHA:scripts/box_record.sh") || die "could not load box_record.sh from main ${RUN_FROM_MAIN_SHA:0:9}"
elif [[ -f "$HERE/scripts/box_record.sh" ]]; then
    source "$HERE/scripts/box_record.sh"
else   # a caller checkout older than the helper, run by an older run_from_main.sh: take it from main
    source <(git -C "$HERE" show "refs/remotes/$(git -C "$HERE" for-each-ref --format='%(upstream:remotename)' refs/heads/main | sed 's/^$/origin/')/main:scripts/box_record.sh") || die "could not load box_record.sh from main"
fi
br_init "$BOX" || die "could not read the per-box record"

# --- the integration tree ---------------------------------------------------------------
RFM="bash $HERE/scripts/run_from_main.sh"
AT() { RUN_FROM_MAIN_QUIET=1 $RFM agent_tree.sh "$@"; }
REPOS=(framework connector agenticAssistant agenticAssistantMonitor root)
TREES="${AGENT_TREES:-${TMPDIR:-/tmp}/agent-trees}"; TREE="$TREES/$TREE_NAME"
dest() { case "$1" in framework|connector|root) echo "$TREE/$1" ;; *) echo "$TREE/root/widgets-src/$1" ;; esac; }
if [[ ! -f "$TREE/agent-tree.json" ]]; then
    say "creating the integration tree ($TREE_NAME), first use only"
    AT create "$TREE_NAME" framework=integration connector=integration root=integration \
        agenticAssistant=integration agenticAssistantMonitor=integration >/dev/null || die "could not create the integration tree (does every repo have an integration branch? bash scripts/integrate.sh init)"
fi
# The opt-in widget repos (batch-ship WIDGETS=): a worktree of each in the integration tree, then the same fetch,
# additive check and deploy as the widgets above. Nothing is added unless batch-ship named it.
EXTRA=(); if [[ -n "${BATCH_EXTRA_WIDGETS:-}" ]]; then IFS=, read -ra EXTRA <<< "$BATCH_EXTRA_WIDGETS"; fi
WSRC="${BATCH_WIDGETS_SRC:-$(bash "$HERE/scripts/repo_paths.sh" root)/widgets-src}"
for w in "${EXTRA[@]}"; do
    [[ -e "$WSRC/$w/.git" ]] || die "$w: no widget repo at $WSRC/$w"
    src_rem="$(git -C "$WSRC/$w" for-each-ref --format='%(upstream:remotename)' refs/heads/main)"; src_rem="${src_rem:-origin}"
    GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$WSRC/$w" fetch -q "$src_rem" integration 2>/dev/null || die "$w: could not fetch $src_rem/integration"
    if [[ ! -e "$TREE/root/widgets-src/$w/.git" ]]; then
        mkdir -p "$TREE/root/widgets-src"
        git -C "$WSRC/$w" worktree prune
        git -C "$WSRC/$w" worktree add -q --detach "$TREE/root/widgets-src/$w" "refs/remotes/$src_rem/integration" || die "$w: could not make its tree worktree"
    fi
    REPOS+=("$w")
done
declare -A HEAD=() OLD=()
for r in "${REPOS[@]}"; do
    d="$(dest "$r")"; rem="$(git -C "$d" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"; rem="${rem:-origin}"
    GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" fetch -q "$rem" integration 2>/dev/null || die "$r: could not fetch $rem/integration"
    git -C "$d" checkout -q --detach "refs/remotes/$rem/integration" 2>/dev/null || die "$r: the tree's checkout is dirty or could not move to $rem/integration"
    HEAD[$r]="$(git -C "$d" rev-parse HEAD)"
    OLD[$r]="$(jq -r --arg r "$r" '.[$r] // ""' "$STATE" 2>/dev/null)"
done

# --- additive: integration must contain what is already on the box ------------------------
for r in "${REPOS[@]}"; do
    old="${OLD[$r]}"; [[ -n "$old" ]] || continue
    d="$(dest "$r")"
    git -C "$d" cat-file -e "$old^{commit}" 2>/dev/null || GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" fetch -q "$(git -C "$d" for-each-ref --format='%(upstream:remotename)' refs/heads/main)" 2>/dev/null
    if br_is_worktree_record "$r"; then
        # Someone's working-tree deploy: WIP that integration was never going to contain. Name it, do not block.
        lost="$(br_replaced_parts "$r" "$d" "${HEAD[$r]}")"   # the working-tree parts integration does not contain
        if [[ -n "$lost" ]]; then
            by="$(printf '%s\n' "$lost" | awk -F'\t' '{printf "%s%s (branch %s%s)", sep, $1, $2, ($3 == "true" ? ", with uncommitted changes" : ""); sep = "; "}')"
            say "WARNING: $r: BOX=$BOX runs a working-tree deploy by ${by:-an unknown agent} that is NOT in integration (${HEAD[$r]:0:9}). This deploy replaces that work in progress on the box; they can put it back with their next dev-push, or make integrate to keep it. Continuing."
        fi
        continue
    fi
    git -C "$d" cat-file -e "$old^{commit}" 2>/dev/null \
        || die "$r: BOX=$BOX runs ${old:0:9}, which this machine cannot find, so it cannot be shown to be in integration. Nothing was deployed. Fetch that repo's remote, or ask the owner"
    git -C "$d" merge-base --is-ancestor "$old" "${HEAD[$r]}" \
        || die "$r: integration (${HEAD[$r]:0:9}) does not contain ${old:0:9}, which BOX=$BOX already runs, so this deploy would overwrite someone's work. Nothing was deployed. Merge origin/integration into your branch (or run make integrate again), then re-run make dev-ship"
done
[[ -z "${DEV_SHIP_SKIP_DEPLOY:-}" ]] || { say "checks passed (DEV_SHIP_SKIP_DEPLOY=1): nothing deployed"; exit 0; }

# --- deploy: the existing mechanics, run from the integration tree -----------------------------
deploy_rc=0
if [[ "${HEAD[connector]}" != "${OLD[connector]}" || "${HEAD[framework]}" != "${OLD[framework]}" ]]; then
    say "connector ${HEAD[connector]:0:9} + framework ${HEAD[framework]:0:9} -> $BOX"
    ( eval "$(AT env "$TREE_NAME")"; cd "$TREE/connector" && SKIP_LIVE_SANITY=1 SKIP_LIVE_SANITY_REASON="dev-ship runs live sanity once after every repo is deployed" BOX="$BOX" FSR_SRC="$TREE/framework" bash scripts/dev_push.sh ) || deploy_rc=1
else say "connector and framework are already at integration on $BOX"; fi
if [[ "${HEAD[root]}" != "${OLD[root]}" && -f "$TREE/root/fortisoar-widget-harness/package.json" ]]; then ( cd "$TREE/root/fortisoar-widget-harness" && pnpm -s build >/dev/null ) || deploy_rc=1; fi
for w in agenticAssistant agenticAssistantMonitor "${EXTRA[@]}"; do
    (( deploy_rc == 0 )) || break
    [[ "${HEAD[$w]}" != "${OLD[$w]}" ]] || { say "$w is already at integration on $BOX"; continue; }
    say "widget $w ${HEAD[$w]:0:9} -> $BOX"
    ( cd "$TREE/root/fortisoar-widget-harness" && VIA_WIDGET_PUSH=1 FSR_ENV_FILE="$ENVF" PORT=14400 WIDGETS_SRC="$TREE/root/widgets-src" bash scripts/ship.sh "$w" ) || deploy_rc=1
done
# What reached the box is recorded even when a later step fails: the additive rule must see it.
if (( deploy_rc == 0 )); then
    # Same file and top-level keys as ever (box + one sha per repo), plus the box_record.sh meta that names who deployed what.
    br_write_integration "framework=${HEAD[framework]}" "connector=${HEAD[connector]}" "agenticAssistant=${HEAD[agenticAssistant]}" \
        "agenticAssistantMonitor=${HEAD[agenticAssistantMonitor]}" "root=${HEAD[root]}" || die "could not write the per-box record"
    (( ${#EXTRA[@]} )) && { br_write_integration $(for w in "${EXTRA[@]}"; do printf '%s=%s ' "$w" "${HEAD[$w]}"; done) || die "could not write the per-box record"; }
else
    die "a deploy step failed; the box state is unknown, so ${STATE##*/} was left as it was. Read the error above"
fi

# --- live sanity, once, for everything deployed -------------------------------------------------
say "live sanity on $BOX"
STAMPS="$TREE/root:$TREE/framework:$TREE/connector:$TREE/root/widgets-src/agenticAssistant:$TREE/root/widgets-src/agenticAssistantMonitor"
LS_SCOPE=()
for w in "${EXTRA[@]}"; do STAMPS+=":$TREE/root/widgets-src/$w"; done
if (( ${#EXTRA[@]} )); then LS_SCOPE=("WIDGETS=agenticAssistant,agenticAssistantMonitor,$(IFS=,; echo "${EXTRA[*]}")"); fi
env "${LS_SCOPE[@]}" FSR_TOOL_HOME="$TREE/root" BOX="$BOX" CONN_REPO="$TREE/connector" WIDGETS_SRC="$TREE/root/widgets-src" LIVE_SANITY_STAMP_REPOS="$STAMPS" \
    bash "$TREE/root/scripts/live-sanity.sh"; rc=$?
say "done in $((SECONDS - T0))s (live sanity rc $rc)"
exit "$rc"
