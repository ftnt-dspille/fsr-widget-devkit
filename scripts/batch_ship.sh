#!/usr/bin/env bash
# make batch-ship BOX=<experimental alias> [WIDGETS=<name>[,<name>]]: land everything on `integration` on main, once, as a batch.
#
#   0b. auto-bump (scripts/auto_bump.py): a stable package (connector, agenticAssistant, agenticAssistantMonitor) whose packaged
#      content changed under a version already used for other content gets a patch bump on integration, through the
#      official bump paths, so the bump is deployed, proved, stamped and promoted with the batch and `make stable` never
#      refuses "same version, different content". Nobody bumps by hand. DRY_RUN=1 only reports what it would bump.
#   1. dev-ship the integration heads to BOX (scripts/dev_ship.sh: additive deploy, recycle, live sanity once)
#   2. require live sanity VERIFIED on every head, on BOX, and the heads unchanged since the deploy
#   3. require the repo's required CI green on every head (promote's own gate, no merge)
#   4. write ONE batch stamp (~/.cache/fsr-batch/stamp.json): the box, the verdict and every head
#   5. promote integration to main in dependency order (framework, connector, widgets, root) with make promote,
#      the only thing that moves main. promote checks the stamp names the head it merges.
#
# DRY_RUN=1 deploys nothing and moves nothing: it reports whether the integration heads would pass steps 2 and 3
# against what the box already runs. The connector's required CI leg clones framework main, so it can only go
# green once the framework has landed: its failure is tolerated before the framework promote and re-run once after.
#
# WIDGETS=a,b (opt-in, default none) adds widget repos of widgets-src/ to the batch. Each one takes the same road as a
# role: its integration head is deployed to BOX by dev-ship, live sanity must be VERIFIED for it, its required CI
# (.github/required-checks, which must exist) must be green, and the stamp names it. Promote runs after the five
# roles. A widget repo with no main yet gets its first main from its integration head (creation through promote only).
# With WIDGETS empty the batch is the five roles, exactly as before.
#
# ONLY=<role[,role]> (opt-in, default all roles) restricts the batch to the named roles plus the WIDGETS. A role not named is
# never deployed, verified, stamped or promoted, its integration is not merged, bumped or pushed, and it is reported as
# "not promoted ... (excluded by ONLY)" when it is changed. A named role that is unchanged is a no-op. Unknown names are refused.
set -uo pipefail
. "${RB4_HELPER:-$(dirname "${BASH_SOURCE[0]}")/require_bash4.sh}"  # bash 4+ guard, first: see the helper
HERE="${FSR_TOOL_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
die() { echo "batch-ship: $*" >&2; exit 2; }
say() { echo "batch-ship: $*"; }
if [[ -n "${RUN_FROM_MAIN_SHA:-}" ]]; then source <(git -C "$HERE" show "$RUN_FROM_MAIN_SHA:scripts/fetch_retry.sh") || die "could not load fetch_retry.sh from main"
else . "$HERE/scripts/fetch_retry.sh"; fi
if [[ -n "${RUN_FROM_MAIN_SHA:-}" ]]; then source <(git -C "$HERE" show "$RUN_FROM_MAIN_SHA:scripts/integration_sync.sh") || die "could not load integration_sync.sh from main"
else . "$HERE/scripts/integration_sync.sh"; fi
[[ -n "${BOX:-}" ]] || die "BOX=<experimental alias> is required (there is no default box and none is picked for you)"
command -v jq >/dev/null || die "jq is required"
RFM="bash $HERE/scripts/run_from_main.sh"
SANITY="${FSR_LIVE_SANITY_DIR:-$HOME/.cache/fsr-live-sanity}"
BATCH="${FSR_BATCH_DIR:-$HOME/.cache/fsr-batch}"
DEFER="test (bundled framework)"   # the connector leg that needs framework main
ROLES=(framework conn agenticAssistant agenticAssistantMonitor root)
# ONLY: the roles this batch may touch (ROLES order). Unset or empty: all five, exactly as before.
ONLY_CSV="$(echo "${ONLY:-}" | tr -d '[:space:]')"
SEL=()
if [[ -n "$ONLY_CSV" ]]; then
    IFS=, read -ra _only <<< "$ONLY_CSV"
    for o in "${_only[@]}"; do
        [[ -n "$o" ]] || continue
        [[ " ${ROLES[*]} " == *" $o "* ]] || die "ONLY: '$o' is not a role (one of: ${ROLES[*]})"
    done
    for r in "${ROLES[@]}"; do [[ ",$ONLY_CSV," == *",$r,"* ]] && SEL+=("$r"); done
    (( ${#SEL[@]} )) || die "ONLY names no role"
else
    SEL=("${ROLES[@]}")
fi
is_sel() { [[ " ${SEL[*]} " == *" $1 "* ]]; }
declare -A DIR=() NAME=() HEAD=()
remote_of() { local r; r="$(git -C "$1" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"; echo "${r:-origin}"; }
name_of() { local c; c="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)"; if [[ "$(basename "$c")" == .git ]]; then basename "$(dirname "$c")"; else basename "$c"; fi; }
has_remote_main() { GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$1" ls-remote --exit-code --heads "$2" main >/dev/null 2>&1; }

# --- the opt-in widget repos (WIDGETS=a,b): names checked here, the repos are read further down ---------------
EXTRA=()
if [[ -n "${BATCH_WIDGETS:-}" ]]; then
    WSRC="${BATCH_WIDGETS_SRC:-$(bash "$HERE/scripts/repo_paths.sh" root)/widgets-src}"
    IFS=, read -ra _want <<< "$BATCH_WIDGETS"
    for w in "${_want[@]}"; do
        w="${w//[[:space:]]/}"; [[ -n "$w" ]] || continue
        [[ "$w" =~ ^[A-Za-z0-9_-]+$ ]] || die "WIDGETS: '$w' is not a widget repo name"
        [[ " ${ROLES[*]} " == *" $w "* ]] && die "WIDGETS: '$w' is a role, not a widget repo (the five roles always ship)"
        [[ " ${EXTRA[*]} " == *" $w "* ]] && continue
        [[ -e "$WSRC/$w/.git" ]] || die "WIDGETS: no widget repo $w at $WSRC/$w"
        EXTRA+=("$w")
    done
fi
EXTRA_CSV="$(IFS=,; echo "${EXTRA[*]}")"
ALL=("${ROLES[@]}" "${EXTRA[@]}")

# Step 0: integration must contain main BEFORE anything is deployed (a merge changes the head the box has to run).
# A clean merge of main into integration is done here, through the pre-push gates; only a real conflict stops.
if [[ -z "${DRY_RUN:-}" ]]; then
    for r in "${SEL[@]}"; do
        d="$(bash "$HERE/scripts/repo_paths.sh" "$r")" || die "cannot resolve $r"
        rem="$(remote_of "$d")"
        fetch_retry "$d" "$rem" main integration || die "$r: could not fetch $rem main and integration"
        before="$(git -C "$d" rev-parse "refs/remotes/$rem/integration")"
        rc=0; sync_main_into_integration "$d" "$rem" || rc=$?
        case $rc in
            0) [[ "$(git -C "$d" rev-parse "refs/remotes/$rem/integration")" == "$before" ]] || say "step 0: $r: merged ${rem}/main into integration (clean merge, gates passed, pushed)" ;;
            1) die "$r: integration does not contain main (${rem}/main moved) and main does not merge into it cleanly. Resolve the conflict on integration (merge ${rem}/main into a branch of $r, make integrate), then batch-ship again" ;;
            *) die "$r: could not push the merge of ${rem}/main into integration (a pre-push gate failed or the push lost a race; read the error above), nothing was deployed" ;;
        esac
    done
fi
# Step 0 for the widget repos: a widget repo whose remote has main gets main merged into its integration the same way;
# one with no main yet has nothing to merge into (its first main is created by promote).
for w in "${EXTRA[@]}"; do
    [[ -z "${DRY_RUN:-}" ]] || break
    d="$WSRC/$w"; rem="$(remote_of "$d")"
    fetch_retry "$d" "$rem" integration || die "$w: could not fetch $rem integration"
    has_remote_main "$d" "$rem" || continue
    fetch_retry "$d" "$rem" main || die "$w: could not fetch $rem main"
    before="$(git -C "$d" rev-parse "refs/remotes/$rem/integration")"
    rc=0; sync_main_into_integration "$d" "$rem" || rc=$?
    case $rc in
        0) [[ "$(git -C "$d" rev-parse "refs/remotes/$rem/integration")" == "$before" ]] || say "step 0: $w: merged ${rem}/main into integration (clean merge, gates passed, pushed)" ;;
        1) die "$w: integration does not contain main (${rem}/main moved) and main does not merge into it cleanly. Resolve the conflict on integration (merge ${rem}/main into a branch of $w, make integrate), then batch-ship again" ;;
        *) die "$w: could not push the merge of ${rem}/main into integration (a pre-push gate failed or the push lost a race; read the error above), nothing was deployed" ;;
    esac
done

# Step 0b: bump every stable package whose content changed under an already-used version (after main is in integration,
# before anything is deployed, so the bump is what gets deployed, proved, stamped and promoted).
say "step 0b: bump every stable package whose content changed under an already-used version"
if [[ -n "${RUN_FROM_MAIN_SHA:-}" ]]; then
    AB="$(mktemp "${TMPDIR:-/tmp}/auto_bump.XXXXXX")"; trap 'rm -f "$AB"' EXIT
    git -C "$HERE" show "$RUN_FROM_MAIN_SHA:scripts/auto_bump.py" > "$AB" 2>/dev/null || die "scripts/auto_bump.py is not on main"
else AB="$HERE/scripts/auto_bump.py"; fi
AUTO_BUMP_ONLY="$ONLY_CSV" FSR_TOOL_HOME="$HERE" python3 "$AB" ${DRY_RUN:+--dry-run} || die "auto-bump failed; nothing was deployed or promoted"

# The roles this batch changes: a role whose integration TREE equals its main is not in the batch (a clean merge of main
# only changes history, never content). Its live sanity is not owed, its stamp is not needed, and it is not promoted.
CHANGED=()
LEFT_OUT=()
for r in "${ROLES[@]}"; do
    d="$(bash "$HERE/scripts/repo_paths.sh" "$r")" || die "cannot resolve $r"
    rem="$(remote_of "$d")"
    fetch_retry "$d" "$rem" main integration || die "$r: could not fetch $rem main and integration"
    if git -C "$d" diff --quiet "refs/remotes/$rem/main" "refs/remotes/$rem/integration"; then
        is_sel "$r" && say "$r: no change against main, not in this batch"
    elif is_sel "$r"; then CHANGED+=("$r")
    else LEFT_OUT+=("$r"); fi
done
CHANGED_CSV="$(IFS=,; echo "${CHANGED[*]}")"
ALL=("${CHANGED[@]}" "${EXTRA[@]}")
say "batch roles: ${CHANGED_CSV:-none}${EXTRA_CSV:+ + widgets $EXTRA_CSV}"
if (( ${#LEFT_OUT[@]} )); then
    left="$(printf '%s, ' "${LEFT_OUT[@]}")"
    say "not promoted: ${left%, } (excluded by ONLY)"
fi

if [[ -z "${DRY_RUN:-}" ]]; then
    say "step 1: dev-ship the integration heads to $BOX"
    RUN_FROM_MAIN_QUIET=1 BATCH_EXTRA_WIDGETS="$EXTRA_CSV" BATCH_CHANGED_ROLES="$CHANGED_CSV" BATCH_WIDGETS_SRC="${WSRC:-}" $RFM dev_ship.sh || die "dev-ship failed or its live sanity did not pass; nothing was promoted"
fi

for r in "${SEL[@]}"; do
    d="$(bash "$HERE/scripts/repo_paths.sh" "$r")" || die "cannot resolve $r"
    rem="$(remote_of "$d")"
    fetch_retry "$d" "$rem" main integration || die "$r: could not fetch $rem main and integration"
    DIR[$r]="$d"; NAME[$r]="$(name_of "$d")"; HEAD[$r]="$(git -C "$d" rev-parse "refs/remotes/$rem/integration")"
    git -C "$d" merge-base --is-ancestor "refs/remotes/$rem/main" "${HEAD[$r]}" \
        || die "$r: integration does not contain main (${rem}/main moved). Run make integrate from a branch of $r so integration takes main in, then batch-ship again"
done
for w in "${EXTRA[@]}"; do
    d="$WSRC/$w"; rem="$(remote_of "$d")"
    fetch_retry "$d" "$rem" integration || die "$w: could not fetch $rem integration"
    if has_remote_main "$d" "$rem"; then fetch_retry "$d" "$rem" main || die "$w: could not fetch $rem main"; fi
    DIR[$w]="$d"; NAME[$w]="$(name_of "$d")"; HEAD[$w]="$(git -C "$d" rev-parse "refs/remotes/$rem/integration")"
    if git -C "$d" rev-parse -q --verify "refs/remotes/$rem/main" >/dev/null; then
        git -C "$d" merge-base --is-ancestor "refs/remotes/$rem/main" "${HEAD[$w]}" \
            || die "$w: integration does not contain main (${rem}/main moved). Run make integrate from a branch of $w so integration takes main in, then batch-ship again"
    fi
done

say "step 2: the heads must be what $BOX runs, VERIFIED by live sanity on $BOX"
STATE="${FSR_DEV_SHIP_DIR:-$HOME/.cache/fsr-dev-ship}/$BOX.json"
for r in "${ALL[@]}"; do
    h="${HEAD[$r]}"
    deployed="$(jq -r --arg r "$([[ $r == conn ]] && echo connector || echo "$r")" '.[$r] // ""' "$STATE" 2>/dev/null)"
    [[ "$deployed" == "$h" ]] || die "$r: integration is ${h:0:9} but $BOX runs ${deployed:0:9}. Integration moved since the deploy: run make batch-ship again"
    f="$SANITY/${NAME[$r]}/$h.json"
    [[ -f "$f" ]] || die "$r: no live-sanity stamp for ${h:0:9} in $SANITY/${NAME[$r]}"
    [[ "$(jq -r '.verdict' "$f")" == VERIFIED && "$(jq -r '.dirty' "$f")" == false && "$(jq -r '.box' "$f")" == "$BOX" ]] \
        || die "$r: the live-sanity stamp for ${h:0:9} is not a clean VERIFIED one from $BOX (verdict $(jq -r '.verdict' "$f"), box $(jq -r '.box' "$f"))"
done

say "step 3: required CI on every head"
for r in "${ALL[@]}"; do
    d="${DIR[$r]}"
    if [[ " ${EXTRA[*]} " == *" $r "* ]]; then
        git -C "$d" cat-file -e "${HEAD[$r]}:.github/required-checks" 2>/dev/null \
            || die "$r: integration ${HEAD[$r]:0:9} has no .github/required-checks, so there is no required CI to gate it on"
    fi
    git -C "$d" update-ref refs/heads/integration "${HEAD[$r]}"
    env REPO="$d" BRANCH=integration PROMOTE_CI_ONLY=1 PROMOTE_DRY_RUN=1 ${DEFER:+PROMOTE_CI_DEFER="$DEFER"} \
        RUN_FROM_MAIN_QUIET=1 $RFM promote.sh || die "$r: CI is not green on ${HEAD[$r]:0:9}; nothing was promoted"
done

heads_json="$(for r in "${ALL[@]}"; do echo "${HEAD[$r]}"; done | jq -R . | jq -s .)"
if [[ -n "${DRY_RUN:-}" ]]; then say "DRY_RUN=1: the heads pass steps 2 and 3; no stamp written, nothing promoted"; exit 0; fi
mkdir -p "$BATCH"
jq -n --arg box "$BOX" --argjson heads "$heads_json" --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{box:$box, verdict:"VERIFIED", heads:$heads, timestamp:$ts}' > "$BATCH/stamp.json.tmp" && mv "$BATCH/stamp.json.tmp" "$BATCH/stamp.json"
say "step 4: batch stamp written ($BATCH/stamp.json)"

say "step 5: promote integration to main, framework first"
for r in "${CHANGED[@]}"; do
    rerun=""; [[ "$r" == conn ]] && rerun="$DEFER"
    PROMOTE_CI_RERUN="$rerun" make -s -C "$HERE" promote REPO="${DIR[$r]}" BRANCH=integration \
        || die "promote stopped at $r. The repos before it are on main. Fix the cause and run make batch-ship again (it resumes: a repo already in main is skipped)"
done
for w in "${EXTRA[@]}"; do
    make -s -C "$HERE" promote REPO="${DIR[$w]}" BRANCH=integration \
        || die "promote stopped at $w. The repos before it are on main. Fix the cause and run make batch-ship again (it resumes: a repo already in main is skipped)"
done
if [[ -n "$ONLY_CSV" ]]; then say "done: promoted ${CHANGED_CSV:-none}${EXTRA_CSV:+ + widgets $EXTRA_CSV} (ONLY=$ONLY_CSV)"
elif (( ${#EXTRA[@]} )); then say "done: integration is on main in all five repos and in: $EXTRA_CSV"
else say "done: integration is on main in all five repos"; fi
