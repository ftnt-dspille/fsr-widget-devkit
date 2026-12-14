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
. "${RB4_HELPER:-$(dirname "${BASH_SOURCE[0]}")/require_bash4.sh}"  # bash 4+ guard, first: see the helper
set -uo pipefail
HERE="${FSR_TOOL_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
die() { echo "dev-ship: $*" >&2; exit 2; }
say() { echo "dev-ship: $*"; }
# The remote a repo's main tracks, read from the repo's common git dir: a tree worktree has no main of its own,
# so reading it there named "origin" for a repo whose remote is not called origin (the failed fetch of agenticAssistant).
tree_remote() { local c r; c="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"; r="$(git --git-dir="$c" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"; echo "${r:-origin}"; }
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
    # --make exits 0 even when the box is refused (it prints nothing for the make variable), so the refusal reason is
    # asked for again in plain mode: a stable box for push says so, and that is the message the operator needs.
    if [[ -z "$ENVF" ]]; then
        why="$(BOX="$BOX" bash "$CONN/scripts/box.sh" --need env,push 2>&1 >/dev/null | grep -v '^[[:space:]]*$' | tail -2 | tr '\n' ' ')"
        die "BOX=$BOX: ${why:-$CONN/scripts/box.sh named no env file (is that checkout behind main? set CONN_REPO to a current connector checkout)}"
    fi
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
# --- WIDGETS=<a,b>: the named widgets from widgets-src, each at its integration head ----------------------
# Its own tree (DEV_SHIP_WIDGET_TREE, default devship-widgets): root (the harness that installs) and those widget
# repos only, so a repo that is not being deployed is never fetched. Each widget is installed alone (ship.sh). When
# the box would otherwise see the same version again, the widget gets a patch bump first, as a commit on its
# integration (pyfsr never installs a same-version widget). Recorded per box like the five repos, plus its version.
deploy_widgets() {
    local WT w d rem head old boxver before lost rc=0 root_rem
    local -a names=() stamps=()
    local WT_NAME="${DEV_SHIP_WIDGET_TREE:-devship-widgets}"
    WT="$TREES/$WT_NAME"
    IFS=, read -ra names <<< "$WIDGETS"
    (( ${#names[@]} )) || die "WIDGETS is empty"
    for w in "${names[@]}"; do
        [[ "$w" =~ ^[A-Za-z0-9_-]+$ ]] || die "WIDGETS: '$w' is not a widget name (letters, digits, - and _; comma-separated)"
        case "$w" in root|framework|connector) die "WIDGETS: '$w' is not a widget; the five repos deploy without WIDGETS" ;; esac
    done
    if [[ ! -f "$WT/agent-tree.json" ]]; then
        say "creating the widget tree ($WT_NAME: root and ${names[*]}), first use only"
        local -a spec=(); for w in "${names[@]}"; do spec+=("$w=integration"); done
        AT_REPOS="root ${names[*]}" AT_NO_SELFCHECK=1 AT create "$WT_NAME" root=integration "${spec[@]}" >/dev/null \
            || die "could not create the widget tree (does each widget have an integration branch? bash scripts/integrate.sh init)"
    fi
    # the harness that installs is root's integration head (rebuilt when it moved)
    root_rem="$(tree_remote "$WT/root")"; root_rem="${root_rem:-origin}"
    before="$(git -C "$WT/root" rev-parse HEAD)"
    GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$WT/root" fetch -q "$root_rem" integration 2>/dev/null || die "root: could not fetch $root_rem/integration"
    git -C "$WT/root" checkout -q --detach "refs/remotes/$root_rem/integration" 2>/dev/null || die "root: the widget tree's checkout is dirty or could not move to $root_rem/integration"
    if [[ "$(git -C "$WT/root" rev-parse HEAD)" != "$before" && -f "$WT/root/fortisoar-widget-harness/package.json" ]]; then
        ( cd "$WT/root/fortisoar-widget-harness" && pnpm -s build >/dev/null ) || die "root: the harness did not build at ${root_rem}/integration"
    fi
    for w in "${names[@]}"; do
        d="$WT/root/widgets-src/$w"
        [[ -e "$d/.git" ]] || die "$w: no widget repo at $d (the tree was made without it: remove $WT and run again)"
        rem="$(tree_remote "$d")"; rem="${rem:-origin}"
        GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" fetch -q "$rem" main integration 2>/dev/null || die "$w: could not fetch $rem main and integration. Nothing was deployed"
        git -C "$d" checkout -q --detach "refs/remotes/$rem/integration" 2>/dev/null || die "$w: the tree's checkout is dirty or could not move to $rem/integration"
        head="$(git -C "$d" rev-parse HEAD)"
        old="$(jq -r --arg r "$w" '.[$r] // ""' "$STATE" 2>/dev/null)"
        if [[ -n "$old" && "$old" == "$head" ]]; then say "$w is already at integration on $BOX"; stamps+=("$d"); continue; fi
        if [[ -n "$old" ]]; then   # the additive rule, as for the five repos
            if br_is_worktree_record "$w"; then
                lost="$(br_replaced_parts "$w" "$d" "$head")"
                [[ -z "$lost" ]] || say "WARNING: $w: BOX=$BOX runs a working-tree deploy that is NOT in integration; this deploy replaces it. Continuing."
            else
                git -C "$d" cat-file -e "$old^{commit}" 2>/dev/null || GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" fetch -q "$rem" 2>/dev/null
                git -C "$d" cat-file -e "$old^{commit}" 2>/dev/null \
                    || die "$w: BOX=$BOX runs ${old:0:9}, which this machine cannot find, so it cannot be shown to be in integration. Nothing was deployed. Fetch that repo's remote, or ask the owner"
                git -C "$d" merge-base --is-ancestor "$old" "$head" \
                    || die "$w: integration (${head:0:9}) does not contain ${old:0:9}, which BOX=$BOX already runs, so this deploy would overwrite someone's work. Nothing was deployed. Merge origin/integration into your branch (or run make integrate again), then re-run make dev-ship"
            fi
        fi
        boxver="$(jq -r --arg r "$w" '.meta[$r].version // ""' "$STATE" 2>/dev/null)"
        FSR_TOOL_HOME="$HERE" python3 "$HERE/scripts/auto_bump.py" --widget "$w" --widget-dir "$d" ${boxver:+--box-version "$boxver"} \
            || die "$w: could not bump it for the install (auto-bump says why above). Nothing was deployed"
        # the bump, if any, is now the integration head: re-read it
        GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" fetch -q "$rem" integration 2>/dev/null || true
        git -C "$d" checkout -q --detach "refs/remotes/$rem/integration" 2>/dev/null || die "$w: could not move to $rem/integration after the bump"
        head="$(git -C "$d" rev-parse HEAD)"
        say "widget $w ${head:0:9} -> $BOX"
        ( cd "$WT/root/fortisoar-widget-harness" && VIA_WIDGET_PUSH=1 FSR_ENV_FILE="$ENVF" PORT=14400 WIDGETS_SRC="$WT/root/widgets-src" bash scripts/ship.sh "$w" ) \
            || die "$w: the deploy failed; the box state is unknown, so ${STATE##*/} was left as it was. Read the error above"
        br_write_integration "$w=$head" || die "could not write the per-box record"
        br_set_version "$w" "$(jq -r '.version' "$d/widget/info.json")"
        stamps+=("$d")
    done
    say "live sanity on $BOX"
    local STAMPS_W; STAMPS_W="$(IFS=:; echo "${stamps[*]}")"
    FSR_TOOL_HOME="$WT/root" BOX="$BOX" CONN_REPO="$CONN" WIDGETS_SRC="$WT/root/widgets-src" LIVE_SANITY_STAMP_REPOS="$STAMPS_W" \
        bash "$WT/root/scripts/live-sanity.sh"; rc=$?
    say "done in $((SECONDS - T0))s (live sanity rc $rc)"
    return $rc
}
# batch-ship (BATCH_EXTRA_WIDGETS set, even empty) runs this script for its own widgets: WIDGETS= in that case is not ours.
if [[ -n "${WIDGETS:-}" && -z "${BATCH_EXTRA_WIDGETS+x}" ]]; then deploy_widgets; exit $?; fi

if [[ ! -f "$TREE/agent-tree.json" ]]; then
    say "creating the integration tree ($TREE_NAME), first use only"
    AT_NO_SELFCHECK=1 AT create "$TREE_NAME" framework=integration connector=integration root=integration \
        agenticAssistant=integration agenticAssistantMonitor=integration >/dev/null || die "could not create the integration tree (does every repo have an integration branch? bash scripts/integrate.sh init)"
fi
# The opt-in widget repos (batch-ship WIDGETS=): a worktree of each in the integration tree, then the same fetch,
# additive check and deploy as the widgets above. Nothing is added unless batch-ship named it.
EXTRA=(); if [[ -n "${BATCH_EXTRA_WIDGETS:-}" ]]; then IFS=, read -ra EXTRA <<< "$BATCH_EXTRA_WIDGETS"; fi
WSRC="${BATCH_WIDGETS_SRC:-$(bash "$HERE/scripts/repo_paths.sh" root)/widgets-src}"
for w in "${EXTRA[@]}"; do
    [[ -e "$WSRC/$w/.git" ]] || die "$w: no widget repo at $WSRC/$w"
    src_rem="$(tree_remote "$WSRC/$w")"; src_rem="${src_rem:-origin}"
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
    d="$(dest "$r")"; rem="$(tree_remote "$d")"; rem="${rem:-origin}"
    GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" fetch -q "$rem" integration 2>/dev/null || die "$r: could not fetch $rem/integration"
    git -C "$d" checkout -q --detach "refs/remotes/$rem/integration" 2>/dev/null || die "$r: the tree's checkout is dirty or could not move to $rem/integration"
    HEAD[$r]="$(git -C "$d" rev-parse HEAD)"
    OLD[$r]="$(jq -r --arg r "$r" '.[$r] // ""' "$STATE" 2>/dev/null)"
done

# --- additive: integration must contain what is already on the box ------------------------
for r in "${REPOS[@]}"; do
    old="${OLD[$r]}"; [[ -n "$old" ]] || continue
    d="$(dest "$r")"
    git -C "$d" cat-file -e "$old^{commit}" 2>/dev/null || GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$d" fetch -q "$(tree_remote "$d")" 2>/dev/null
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
# A batch (BATCH_CHANGED_ROLES set) deploys only the roles it changed, plus its named widgets. An unchanged framework
# is never dev-patched onto the box (the workers would then carry a non-release framework). Unset: every role, as before.
batch_has() { [[ -z "${BATCH_CHANGED_ROLES+x}" ]] || [[ ",${BATCH_CHANGED_ROLES}," == *",$1,"* ]]; }
deploy_rc=0
dp_args=(); batch_has framework || dp_args=(--connector-only)
if { batch_has framework && [[ "${HEAD[framework]}" != "${OLD[framework]}" ]]; } \
   || { batch_has conn && [[ "${HEAD[connector]}" != "${OLD[connector]}" ]]; }; then
    say "connector ${HEAD[connector]:0:9} + framework ${HEAD[framework]:0:9} -> $BOX${dp_args[0]:+ (connector only: framework not in this batch)}"
    ( eval "$(AT env "$TREE_NAME")"; cd "$TREE/connector" && SKIP_LIVE_SANITY=1 SKIP_LIVE_SANITY_REASON="dev-ship runs live sanity once after every repo is deployed" BOX="$BOX" FSR_SRC="$TREE/framework" bash scripts/dev_push.sh ${dp_args[@]+"${dp_args[@]}"} ) || deploy_rc=1
else say "connector and framework are already at integration on $BOX, or not in this batch"; fi
if [[ "${HEAD[root]}" != "${OLD[root]}" && -f "$TREE/root/fortisoar-widget-harness/package.json" ]] && batch_has root; then ( cd "$TREE/root/fortisoar-widget-harness" && pnpm -s build >/dev/null ) || deploy_rc=1; fi
for w in agenticAssistant agenticAssistantMonitor "${EXTRA[@]}"; do
    (( deploy_rc == 0 )) || break
    if ! batch_has "$w" && [[ " ${EXTRA[*]} " != *" $w "* ]]; then say "$w: not in this batch, not deployed"; continue; fi
    [[ "${HEAD[$w]}" != "${OLD[$w]}" ]] || { say "$w is already at integration on $BOX"; continue; }
    say "widget $w ${HEAD[$w]:0:9} -> $BOX"
    ( cd "$TREE/root/fortisoar-widget-harness" && VIA_WIDGET_PUSH=1 FSR_ENV_FILE="$ENVF" PORT=14400 WIDGETS_SRC="$TREE/root/widgets-src" bash scripts/ship.sh "$w" ) || deploy_rc=1
done
# What reached the box is recorded even when a later step fails: the additive rule must see it.
if (( deploy_rc == 0 )); then
    # Same file and top-level keys as ever (box + one sha per repo), plus the box_record.sh meta that names who deployed what.
    # A batch records only the roles it deployed: a role left out of the batch keeps the sha the box really runs.
    rec=()
    for k in framework:framework connector:conn agenticAssistant:agenticAssistant agenticAssistantMonitor:agenticAssistantMonitor root:root; do
        key="${k%%:*}"; role="${k#*:}"
        batch_has "$role" && rec+=("$key=${HEAD[$key]}")
    done
    br_write_integration "${rec[@]}" || die "could not write the per-box record"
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
if [[ -n "${BATCH_CHANGED_ROLES+x}" ]]; then
    # A batch names the roles it changed (batch-ship drops the rest). Live sanity owes the assistant checks only when
    # an assistant-side repo changed; the widget-only batch checks its own widgets, and each out-of-scope check is
    # printed as NOT RUN by live-sanity rather than run or passed. Only the changed roles and the widgets get stamps.
    chg=",${BATCH_CHANGED_ROLES},"
    chg_has() { [[ "$chg" == *",$1,"* ]]; }
    ls_scope=(); st=()
    # The assistant widgets are in scope when assistant-side code changed (their checks exercise the connector); only a
    # widget that itself changed is stamped.
    if chg_has framework || chg_has conn || chg_has agenticAssistant || chg_has agenticAssistantMonitor; then
        ls_scope+=(agenticAssistant agenticAssistantMonitor)
    fi
    if chg_has agenticAssistant; then st+=("$TREE/root/widgets-src/agenticAssistant"); fi
    if chg_has agenticAssistantMonitor; then st+=("$TREE/root/widgets-src/agenticAssistantMonitor"); fi
    if chg_has root; then st+=("$TREE/root"); fi
    if chg_has framework; then st+=("$TREE/framework"); fi
    if chg_has conn; then st+=("$TREE/connector"); fi
    for w in "${EXTRA[@]}"; do ls_scope+=("$w"); st+=("$TREE/root/widgets-src/$w"); done
    LS_SCOPE=("WIDGETS=$(IFS=,; echo "${ls_scope[*]:-none}")")   # 'none' matches no widget: only the box-level checks run
    STAMPS="$(IFS=:; echo "${st[*]}")"
    say "live sanity scope for this batch: ${LS_SCOPE[0]#WIDGETS=} (changed roles: ${BATCH_CHANGED_ROLES:-none})"
fi
env "${LS_SCOPE[@]}" FSR_TOOL_HOME="$TREE/root" BOX="$BOX" CONN_REPO="$TREE/connector" WIDGETS_SRC="$TREE/root/widgets-src" LIVE_SANITY_STAMP_REPOS="$STAMPS" \
    bash "$TREE/root/scripts/live-sanity.sh"; rc=$?
say "done in $((SECONDS - T0))s (live sanity rc $rc)"
exit "$rc"
