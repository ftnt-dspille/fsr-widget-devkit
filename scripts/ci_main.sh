#!/usr/bin/env bash
# What GitHub CI says about a repo's main, so nobody works blind to a red main. Read by make doctor
# (drift_check.py) and make release-check; nothing here blocks a ship.
#   ci_main.sh status <repo dir> [label]   one line: green | RED (<failing job names>) | pending | unknown; rc 0 green, 1 red, 3 else
#   ci_main.sh red-names <repo dir>        the failing counted job names, one per line
#   ci_main.sh sha <repo dir> <sha> <name>...   rc 0 when every named check is success on that sha, 1 failed, 3 missing/unfinished
#   ci_main.sh all                         the solution pack: root, connector, framework, the two widgets; rc 1 when any is red
# "Counts" = the names in the repo's .github/required-checks (on its main) when it has one, else every check-run on
# the head, so a continue-on-error leg is not a red main. Per name the newest run wins. Without gh or a GitHub
# remote the answer is "unknown", never "green".
set -uo pipefail
HERE="${FSR_TOOL_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
slug_of() {  # slug_of <dir>: owner/repo of its GitHub remote (the main upstream's if that is GitHub, else any)
    local d="$1" r url up
    up="$(git -C "$d" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"
    for r in $up $(git -C "$d" remote 2>/dev/null); do
        url="$(git -C "$d" remote get-url "$r" 2>/dev/null)" || continue
        case "$url" in *github.com[:/]*) printf '%s\n' "$url" | sed -E 's#.*github\.com[:/]##; s#\.git$##'; return 0 ;; esac
    done
    return 1
}
required_of() {  # required_of <dir>: names in .github/required-checks on its main
    local d="$1" r ref
    r="$(git -C "$d" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"
    for ref in "refs/remotes/${r:-origin}/main" main; do
        if git -C "$d" cat-file -e "$ref:.github/required-checks" 2>/dev/null; then
            git -C "$d" show "$ref:.github/required-checks" | sed 's/#.*//; s/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$'
            return 0
        fi
    done
    return 0
}
runs_of() {  # runs_of <slug> <ref> [push-main]: id, sha, name, status, conclusion; newest run per name
    # A commit's check-runs include runs of other triggers on the same sha (a tag-triggered release run reads as the
    # commit's "CI"). With "push-main" only check-runs of a workflow run that was a push to the main branch count: their
    # check suites are the ones the actions/runs API lists for branch=main, event=push (a tag run has head_branch=<tag>).
    local suites=""
    if [[ "${3:-}" == push-main ]]; then
        suites="$(gh api "repos/$1/actions/runs?branch=main&event=push&per_page=100" --jq '.workflow_runs[].check_suite_id' 2>/dev/null)" || return 0
        [[ -n "$suites" ]] || return 0
    fi
    gh api "repos/$1/commits/$2/check-runs?per_page=100" \
        --jq '.check_runs[] | [.id, .head_sha, .name, .status, (.conclusion // ""), (.check_suite.id // "")] | @tsv' 2>/dev/null \
        | SUITES="$suites" awk -F'\t' 'BEGIN { n = split(ENVIRON["SUITES"], a, "\n"); for (i = 1; i <= n; i++) if (a[i] != "") ok[a[i]] = 1; filt = (n > 0 && ENVIRON["SUITES"] != "") } !filt || ($6 in ok)' \
        | sort -t$'\t' -k3,3 -k1,1nr | awk -F'\t' '!seen[$3]++'
}
# classify <required names, newline separated> < rows -> prints "<verdict>\t<sha8>\t<detail>"
ci_classify() {
    local req="$1"
    REQ="$req" awk -F'\t' '
        BEGIN { n = split(ENVIRON["REQ"], r, "\n"); for (i = 1; i <= n; i++) if (r[i] != "") want[r[i]] = 1; nreq = 0; for (k in want) nreq++ }
        { sha = substr($2, 1, 8); name = $3; st = $4; co = $5
          have[name] = 1
          if (nreq && !(name in want)) next
          if (st != "completed") { pend = pend (pend ? ", " : "") name; next }
          if (co == "failure" || co == "timed_out" || co == "cancelled" || co == "action_required" || co == "startup_failure") red = red (red ? "\n" : "") name
          else seen_ok++ }
        END {
            for (k in want) if (!(k in have)) miss = miss (miss ? ", " : "") k
            if (red != "") { gsub(/\n/, "\001", red); print "RED\t" sha "\t" red }
            else if (pend != "" || miss != "") print "PENDING\t" sha "\t" pend (pend && miss ? ", " : "") (miss ? miss " (no run yet)" : "")
            else if (seen_ok > 0) print "GREEN\t" sha "\t"
            else print "UNKNOWN\t" sha "\tno check-runs"
        }'
}
main_verdict() {  # main_verdict <dir>: sets V (verdict) S (sha8) D (detail, names joined by \001) SLUG; rc 0 when it could ask
    local d="$1" rows out
    V=UNKNOWN S=""; D=""; SLUG=""
    command -v gh >/dev/null 2>&1 || { D="gh is not installed"; return 1; }
    SLUG="$(slug_of "$d")" || { D="no GitHub remote"; return 1; }
    rows="$(runs_of "$SLUG" main push-main)"
    [[ -n "$rows" ]] || { D="no push-to-main CI run found (or GitHub could not be read); a tag-triggered release run does not count"; return 1; }
    out="$(printf '%s\n' "$rows" | ci_classify "$(required_of "$d")")"
    V="${out%%$'\t'*}"; out="${out#*$'\t'}"; S="${out%%$'\t'*}"; D="${out#*$'\t'}"
    return 0
}
rc_of() { case "$1" in GREEN) return 0 ;; RED) return 1 ;; *) return 3 ;; esac; }

ci_cmd() {
cmd="${1:-}"; shift || true
case "$cmd" in
    status)
        d="${1:?usage: ci_main.sh status <repo dir>}"; name="${2:-$(basename "$d")}"
        main_verdict "$d"
        case "$V" in
            GREEN) echo "ci main: $name ($SLUG) green at $S" ;;
            RED) echo "ci main: $name ($SLUG) RED at $S: failing $(printf '%s' "$D" | tr '\001' ';' | sed 's/;/, /g'). Main is red: fix it before piling on" ;;
            PENDING) echo "ci main: $name ($SLUG) pending at $S: $D" ;;
            *) echo "ci main: $name unknown: $D" ;;
        esac
        rc_of "$V" ;;
    red-names)
        main_verdict "${1:?usage: ci_main.sh red-names <repo dir>}"
        [[ "$V" == RED ]] && printf '%s\n' "$D" | tr '\001' '\n'
        rc_of "$V" ;;
    sha)
        d="${1:?usage: ci_main.sh sha <repo dir> <sha> <name>...}"; sha="${2:?}"; shift 2
        slug="$(slug_of "$d")" || { echo "ci: no GitHub remote for $d" >&2; exit 3; }
        rows="$(runs_of "$slug" "$sha")"
        out="$(printf '%s\n' "$rows" | ci_classify "$(printf '%s\n' "$@")")"
        v="${out%%$'\t'*}"; [[ -z "$rows" ]] && v=PENDING
        rc_of "$v" ;;
    all)
        # Every repo prints exactly one line, whatever happened: red AND unreadable are flagged (!!!), never silent.
        # rc 1 when any is red, else 3 when any is unknown, else 0.
        rc=0
        for n in root conn framework agenticAssistant agenticAssistantMonitor; do
            lbl="${n/conn/connector}"
            d="$(bash "$HERE/scripts/repo_paths.sh" "$n" 2>/dev/null)" && [[ -d "$d" ]] || { printf '\n!!! ci main: %s unknown: repo not found\n\n' "$lbl"; (( rc == 1 )) || rc=3; continue; }
            line="$(ci_cmd status "$d" "$lbl" 2>&1)"; r=$?
            [[ -n "$line" ]] || { line="ci main: $lbl unknown: the CI check printed nothing (rc $r)"; r=3; }
            case "$r" in
                0) echo "$line" ;;
                1) printf '\n!!! %s\n\n' "$line"; rc=1 ;;
                *) printf '\n!!! %s\n\n' "$line"; (( rc == 1 )) || rc=3 ;;
            esac
        done
        return "$rc" ;;
    *) echo "usage: ci_main.sh status <repo dir> | red-names <dir> | sha <dir> <sha> <name>... | all" >&2; return 2 ;;
esac
}

ci_cmd "$@"; exit $?
