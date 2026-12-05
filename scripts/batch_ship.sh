#!/usr/bin/env bash
# make batch-ship BOX=<experimental alias>: land everything on `integration` on main, once, as a batch.
#
#   0b. auto-bump (scripts/auto_bump.py): a stable package (connector, agenticAssistant, agenticAssistantMonitor) whose packaged
#      content changed under a version already used for other content gets a patch bump on integration, through the
#      official bump paths, so the bump is deployed, proved, stamped and promoted with the batch and `make stable` never
#      refuses "same version, different content". Nobody bumps by hand. DRY_RUN=1 only reports what it would bump.
#   1. dev-ship the integration heads to BOX (scripts/dev_ship.sh: additive deploy, recycle, live sanity once)
#   2. require live sanity VERIFIED on every head, on BOX, and the heads unchanged since the deploy
#   3. require the repo's required CI green on every head (promote's own gate, no merge)
#   4. write ONE batch stamp (~/.cache/fsr-batch/stamp.json): the box, the verdict and the five heads
#   5. promote integration to main in dependency order (framework, connector, widgets, root) with make promote,
#      the only thing that moves main. promote checks the stamp names the head it merges.
#
# DRY_RUN=1 deploys nothing and moves nothing: it reports whether the integration heads would pass steps 2 and 3
# against what the box already runs. The connector's required CI leg clones framework main, so it can only go
# green once the framework has landed: its failure is tolerated before the framework promote and re-run once after.
set -uo pipefail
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
declare -A DIR=() NAME=() HEAD=()
remote_of() { local r; r="$(git -C "$1" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"; echo "${r:-origin}"; }
name_of() { local c; c="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)"; if [[ "$(basename "$c")" == .git ]]; then basename "$(dirname "$c")"; else basename "$c"; fi; }

# Step 0: integration must contain main BEFORE anything is deployed (a merge changes the head the box has to run).
# A clean merge of main into integration is done here, through the pre-push gates; only a real conflict stops.
if [[ -z "${DRY_RUN:-}" ]]; then
    for r in "${ROLES[@]}"; do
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
# Step 0b: bump every stable package whose content changed under an already-used version (after main is in integration,
# before anything is deployed, so the bump is what gets deployed, proved, stamped and promoted).
say "step 0b: bump every stable package whose content changed under an already-used version"
if [[ -n "${RUN_FROM_MAIN_SHA:-}" ]]; then
    AB="$(mktemp "${TMPDIR:-/tmp}/auto_bump.XXXXXX")"; trap 'rm -f "$AB"' EXIT
    git -C "$HERE" show "$RUN_FROM_MAIN_SHA:scripts/auto_bump.py" > "$AB" 2>/dev/null || die "scripts/auto_bump.py is not on main"
else AB="$HERE/scripts/auto_bump.py"; fi
FSR_TOOL_HOME="$HERE" python3 "$AB" ${DRY_RUN:+--dry-run} || die "auto-bump failed; nothing was deployed or promoted"

if [[ -z "${DRY_RUN:-}" ]]; then
    say "step 1: dev-ship the integration heads to $BOX"
    RUN_FROM_MAIN_QUIET=1 $RFM dev_ship.sh || die "dev-ship failed or its live sanity did not pass; nothing was promoted"
fi

for r in "${ROLES[@]}"; do
    d="$(bash "$HERE/scripts/repo_paths.sh" "$r")" || die "cannot resolve $r"
    rem="$(remote_of "$d")"
    fetch_retry "$d" "$rem" main integration || die "$r: could not fetch $rem main and integration"
    DIR[$r]="$d"; NAME[$r]="$(name_of "$d")"; HEAD[$r]="$(git -C "$d" rev-parse "refs/remotes/$rem/integration")"
    git -C "$d" merge-base --is-ancestor "refs/remotes/$rem/main" "${HEAD[$r]}" \
        || die "$r: integration does not contain main (${rem}/main moved). Run make integrate from a branch of $r so integration takes main in, then batch-ship again"
done

say "step 2: the heads must be what $BOX runs, VERIFIED by live sanity on $BOX"
STATE="${FSR_DEV_SHIP_DIR:-$HOME/.cache/fsr-dev-ship}/$BOX.json"
for r in "${ROLES[@]}"; do
    h="${HEAD[$r]}"
    deployed="$(jq -r --arg r "$([[ $r == conn ]] && echo connector || echo "$r")" '.[$r] // ""' "$STATE" 2>/dev/null)"
    [[ "$deployed" == "$h" ]] || die "$r: integration is ${h:0:9} but $BOX runs ${deployed:0:9}. Integration moved since the deploy: run make batch-ship again"
    f="$SANITY/${NAME[$r]}/$h.json"
    [[ -f "$f" ]] || die "$r: no live-sanity stamp for ${h:0:9} in $SANITY/${NAME[$r]}"
    [[ "$(jq -r '.verdict' "$f")" == VERIFIED && "$(jq -r '.dirty' "$f")" == false && "$(jq -r '.box' "$f")" == "$BOX" ]] \
        || die "$r: the live-sanity stamp for ${h:0:9} is not a clean VERIFIED one from $BOX (verdict $(jq -r '.verdict' "$f"), box $(jq -r '.box' "$f"))"
done

say "step 3: required CI on every head"
for r in "${ROLES[@]}"; do
    d="${DIR[$r]}"
    git -C "$d" update-ref refs/heads/integration "${HEAD[$r]}"
    env REPO="$d" BRANCH=integration PROMOTE_CI_ONLY=1 PROMOTE_DRY_RUN=1 ${DEFER:+PROMOTE_CI_DEFER="$DEFER"} \
        RUN_FROM_MAIN_QUIET=1 $RFM promote.sh || die "$r: CI is not green on ${HEAD[$r]:0:9}; nothing was promoted"
done

heads_json="$(for r in "${ROLES[@]}"; do echo "${HEAD[$r]}"; done | jq -R . | jq -s .)"
if [[ -n "${DRY_RUN:-}" ]]; then say "DRY_RUN=1: the heads pass steps 2 and 3; no stamp written, nothing promoted"; exit 0; fi
mkdir -p "$BATCH"
jq -n --arg box "$BOX" --argjson heads "$heads_json" --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{box:$box, verdict:"VERIFIED", heads:$heads, timestamp:$ts}' > "$BATCH/stamp.json.tmp" && mv "$BATCH/stamp.json.tmp" "$BATCH/stamp.json"
say "step 4: batch stamp written ($BATCH/stamp.json)"

say "step 5: promote integration to main, framework first"
for r in "${ROLES[@]}"; do
    rerun=""; [[ "$r" == conn ]] && rerun="$DEFER"
    PROMOTE_CI_RERUN="$rerun" make -s -C "$HERE" promote REPO="${DIR[$r]}" BRANCH=integration \
        || die "promote stopped at $r. The repos before it are on main. Fix the cause and run make batch-ship again (it resumes: a repo already in main is skipped)"
done
say "done: integration is on main in all five repos"
