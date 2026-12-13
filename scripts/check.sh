#!/usr/bin/env bash
# make check: the tests for what you changed. No box, no model, no network beyond a bounded fetch.
#
# Repos: every repo of the agent tree you are in that differs from its remote main, else the repo of the
# current directory (the connector's own `make check` forwards here). The diff is everything since the merge
# base with the remote's main, plus uncommitted and untracked files.
#   root       the jest files the diff touches or names
#   connector  the pytest files the diff touches or imports (scripts/changed_tests.sh), plus the tool sweep
#   framework  the pytest files the diff touches or imports, one process per suite, plus the type gate
#   widget     its jest unit tests
# Everything runs in a Linux container (process starts stall on the Mac host: minutes there, seconds here).
# A root test that reads the real widget checkouts (widgets-src/) runs on the host: the container does not carry them. No
# container engine means NOT RUN, never a silent host run. A diff no test maps to is NOT RUN, and a skip
# is not a pass: the summary lists every NOT RUN and the exit code is 1 on any failure.
# Slow, model-bound checks are separate commands: make local-chat, make test-e2e-spec.
set -uo pipefail
. "${RB4_HELPER:-$(dirname "${BASH_SOURCE[0]}")/require_bash4.sh}"  # bash 4+ guard, first: see the helper
HERE="${FSR_TOOL_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
MAKE="${CHECK_MAKE:-make}"
FAILED=(); NOT_RUN=()
say() { echo "check: $*"; }
fail() { FAILED+=("$1"); echo "check: FAILED $1" >&2; }
not_run() { NOT_RUN+=("$1"); echo "check: NOT RUN: $1" >&2; }

gc() { git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null; }
name_of() { local c; c="$(gc "$1")" || return 1; if [[ "$(basename "$c")" == .git ]]; then basename "$(dirname "$c")"; else basename "$c"; fi; }
kind_of() {  # by what the tree holds, not its name
    local d="$1"
    if [[ -d "$d/connector-fsr-agentic-assistant" ]]; then echo connector
    elif [[ -d "$d/fsr_playbooks" ]]; then echo framework
    elif [[ -f "$d/widget/info.json" ]]; then echo widget
    elif [[ -d "$d/fortisoar-widget-harness" ]]; then echo root
    else echo other; fi
}
remote_of() { local r; r="$(git -C "$1" for-each-ref --format='%(upstream:remotename)' refs/heads/main 2>/dev/null)"; echo "${r:-origin}"; }
fetch_main() { GIT_TERMINAL_PROMPT=0 timeout 30 git -C "$1" fetch -q "$(remote_of "$1")" main >/dev/null 2>&1 || true; }
untracked() { git -C "$1" ls-files --others --exclude-standard 2>/dev/null | grep -v '^fsr_src/' || true; }
changed_files() {
    local d="$1" b; b="$(git -C "$d" merge-base HEAD "refs/remotes/$(remote_of "$d")/main" 2>/dev/null)" || b=HEAD
    { git -C "$d" diff --name-only --diff-filter=ACMRD "${b:-HEAD}" 2>/dev/null; untracked "$d"; } | sort -u
}

select_by_import() {  # select_by_import <dir> <suite dirs...>; stdin: changed files -> test files touched or imported
    local d="$1"; shift; local f m t tg; declare -A sel=(); local tests=()
    mapfile -t tests < <(cd "$d" && git ls-files "${@/%//test_*.py}")
    while IFS= read -r f; do
        [[ -n "$f" ]] || continue
        case "$f" in
            */test_*.py) for tg in "$@"; do [[ "$f" == "$tg"/* && -f "$d/$f" ]] && sel[$f]=1; done ;;
            *.py) m="$(basename "$f" .py)"; [[ "$m" == __init__ ]] && continue
                  (( ${#tests[@]} )) || continue
                  while IFS= read -r t; do [[ -n "$t" ]] && sel[$t]=1; done < <(cd "$d" && grep -lE \
                      "^[[:space:]]*(from|import)[[:space:]]+([A-Za-z0-9_.]*\.)?$m([^A-Za-z0-9_]|\$)|^[[:space:]]*from[[:space:]]+[A-Za-z0-9_.]+[[:space:]]+import[[:space:]](.*[^A-Za-z0-9_])?$m([^A-Za-z0-9_]|\$)" "${tests[@]}" 2>/dev/null) ;;
        esac
    done
    printf '%s\n' "${!sel[@]}" | sort
}
select_root_tests() {  # stdin: changed files -> jest test files the diff touches or names, as paths under the repo (callers split live ones off)
    local d="$1" f n t; declare -A sel=(); local tests=()
    mapfile -t tests < <(cd "$d" && git ls-files 'fortisoar-widget-harness/tests/*.test.js' 'fortisoar-widget-harness/tests/*.test.ts')
    while IFS= read -r f; do
        [[ -n "$f" ]] || continue
        case "$f" in
            fortisoar-widget-harness/tests/*.test.js|fortisoar-widget-harness/tests/*.test.ts) [[ -f "$d/$f" ]] && sel[$f]=1 ;;
            scripts/*|fortisoar-widget-harness/*|Makefile|.github/*)
                n="$(basename "$f")"; case "$n" in *.ts|*.js) n="${n%.*}" ;; esac
                while IFS= read -r t; do [[ -n "$t" ]] && sel[$t]=1; done < <(cd "$d" && grep -lF -- "$n" "${tests[@]}" 2>/dev/null) ;;
        esac
    done
    printf '%s\n' "${!sel[@]}" | sort
}

# The connector legs run against FRAMEWORK MAIN, like CI's required (bundled) leg, never the stale PyPI pin.
# One detached worktree of the framework's remote main per run; CHECK_FRAMEWORK_DIR overrides it (tests).
FW_MAIN=""
fw_main() {
    if [[ -n "${CHECK_FRAMEWORK_DIR:-}" ]]; then FW_MAIN="$CHECK_FRAMEWORK_DIR"; return 0; fi
    [[ -n "$FW_MAIN" ]] && return 0
    local fw; fw="$(bash "$HERE/scripts/repo_paths.sh" framework 2>/dev/null)" || return 1
    [[ -d "$fw" ]] || return 1
    fetch_main "$fw"
    FW_MAIN="$(mktemp -d "${TMPDIR:-/tmp}/check-fw.XXXXXX")/fw"
    git -C "$fw" worktree add -q --detach "$FW_MAIN" "refs/remotes/$(remote_of "$fw")/main" >/dev/null 2>&1 || { FW_MAIN=""; return 1; }
    trap 'git -C "'"$fw"'" worktree remove --force "$FW_MAIN" >/dev/null 2>&1 || true' EXIT
}

# A container step: rc 75 from the runners (and test-docker's 2) is "no engine", which is NOT RUN, not a failure.
py_container() {  # py_container <kind> <dir> <pytest args...>; DEVLOOP_* env passes through
    bash "$HERE/scripts/devloop_docker_py.sh" "$@"
}

check_repo() {
    local d="$1" kind name files n sel rc suite
    kind="$(kind_of "$d")"; name="$(name_of "$d")"
    files="$(changed_files "$d")"; n="$(printf '%s' "$files" | grep -c .)"
    say "$name ($(git -C "$d" symbolic-ref --quiet --short HEAD || echo detached)): $n file(s) changed"
    (( n > 0 )) || { not_run "$name: no changes against its main"; return; }
    case "$kind" in
        root)
            sel="$(printf '%s\n' "$files" | select_root_tests "$d" | paste -sd' ' -)"
            if [[ -z "$sel" ]]; then not_run "$name: no jest file maps to this diff (CI runs the full suite)"; return; fi
            local host=() box=() live=() f p
            for p in $sel; do
                f="$(basename "$p")"
                # tests/live and tests/e2e are outside the jest run (jest.config testPathIgnorePatterns): they need a box
                # or a browser, so a diff that maps only there was not checked. Say so; never feed them to jest (that FAILS).
                case "$p" in */tests/live/*|*/tests/e2e/*) live+=("$f"); continue ;; esac
                if grep -qE 'process\.env\.WIDGETS_SRC|"\.\.", "widgets-src"|"\.\.", "\.\.", "widgets-src"|HARNESS, "\.\.", "widget' "$d/fortisoar-widget-harness/tests/$f" 2>/dev/null; then host+=("$f"); else box+=("$f"); fi
            done
            (( ${#live[@]} )) && not_run "$name: live-only test(s) map to this diff and were not run (they need a box: make test-matrix-live): ${live[*]}"
            if (( ${#box[@]} )); then
                $MAKE -C "$d" test-docker TESTS="${box[*]}"; rc=$?
                if (( rc == 0 )); then :; elif (( rc == 2 )) && ! docker info >/dev/null 2>&1; then not_run "$name jest: no container engine (colima start): ${box[*]}"
                else fail "$name jest: ${box[*]}"; fi
            fi
            (( ${#host[@]} )) && { $MAKE -C "$d" test-unit FULL=1 TESTS="${host[*]}" || fail "$name jest (reads widgets-src, host): ${host[*]}"; } ;;
        connector)
            sel="$(printf '%s\n' "$files" | (cd "$d" && bash scripts/changed_tests.sh --files) | paste -sd' ' -)"
            if [[ -n "$sel" ]]; then
                # shellcheck disable=SC2086
                fw_main || true
                DEVLOOP_FRAMEWORK_DIR="$FW_MAIN" py_container connector "$d" --disable-warnings $sel; rc=$?
                if (( rc == 0 )); then :; elif (( rc == 75 )); then not_run "$name pytest: no container engine (colima start): $sel"
                elif (( rc == 5 )); then not_run "$name: pytest collected nothing from: $sel"
                else fail "$name pytest: $sel"; fi
            else not_run "$name: no pytest file maps to this diff (CI runs the full suite)"; fi
            if printf '%s\n' "$files" | grep -q '^connector-fsr-agentic-assistant/'; then
                fw_main || true
                DEVLOOP_RUN=tool-sweep DEVLOOP_FRAMEWORK_DIR="$FW_MAIN" py_container connector "$d" >/dev/null; rc=$?
                if (( rc == 75 )); then not_run "$name tool-sweep: no container engine"; elif (( rc != 0 )); then fail "$name tool-sweep"; fi
            fi ;;
        framework)
            for suite in tooling/tests fsr_playbooks/tests; do   # the framework refuses a pytest process that mixes its suites
                sel="$(printf '%s\n' "$files" | select_by_import "$d" "$suite" | paste -sd' ' -)"
                if [[ -z "$sel" ]]; then not_run "$name: no $suite file maps to this diff (CI runs the full suite)"; continue; fi
                # shellcheck disable=SC2086
                DEVLOOP_FRAMEWORK_DIR="$d" py_container framework "$d" -m 'not live and not slow' $sel; rc=$?
                if (( rc == 0 )); then :; elif (( rc == 75 )); then not_run "$name pytest ($suite): no container engine"
                elif (( rc == 5 )); then not_run "$name pytest ($suite): collected nothing from: $sel"
                else fail "$name pytest ($suite): $sel"; fi
            done
            if printf '%s\n' "$files" | grep -qE '^fsr_playbooks/.*\.py$'; then   # the type gate CI runs (mypy + ratchet)
                DEVLOOP_RUN=types py_container framework "$d"; rc=$?
                if (( rc == 0 )); then :; elif (( rc == 75 )); then not_run "$name types: no container engine"; else fail "$name mypy + ratchet"; fi
            fi ;;
        widget)
            local w ws; w="$(basename "$d")"; ws="$(dirname "$d")"
            [[ "$(basename "$ws")" == widgets-src ]] || { fail "$w: put a widget worktree at <dir>/widgets-src/$w (or use an agent tree), so the harness finds it"; return; }
            [[ -e "$(dirname "$ws")/fortisoar-widget-harness" ]] || ln -s "$HERE/fortisoar-widget-harness" "$(dirname "$ws")/fortisoar-widget-harness"
            $MAKE -C "$HERE" test-docker WIDGET="$w" WIDGETS_SRC="$ws"; rc=$?
            if (( rc == 0 )); then :; elif (( rc == 2 )) && ! docker info >/dev/null 2>&1; then not_run "$name unit: no container engine (colima start)"
            else fail "$name unit"; fi
            printf '%s\n' "$files" | grep -qE '\.(html|css|less|scss)$|\.spec\.js$' \
                && say "$name: markup, CSS or a spec changed: run make test-e2e-spec WIDGET=$w when you are done iterating" ;;
        *) not_run "$name: no check is defined for this repo" ;;
    esac
}

# --- which repos ---------------------------------------------------------------------
tree=""
if [[ -n "${CHECK_REPO:-}" ]]; then :   # the connector's make check names its repo; an explicit repo wins over a tree
elif [[ -n "${AGENT_TREE:-}" && -f "$AGENT_TREE/agent-tree.json" ]]; then tree="$AGENT_TREE"
elif [[ -f "$(dirname "$HERE")/agent-tree.json" ]]; then tree="$(dirname "$HERE")"; fi
DIRS=()
if [[ -n "$tree" ]]; then
    for d in "$tree/framework" "$tree/connector" "$tree/root/widgets-src/agenticAssistant" "$tree/root/widgets-src/agenticAssistantMonitor" "$tree/root"; do
        [[ -e "$d/.git" ]] || continue
        fetch_main "$d"
        if [[ -n "$(changed_files "$d")" ]]; then DIRS+=("$d"); fi
    done
    (( ${#DIRS[@]} )) || { say "nothing in the tree differs from main"; exit 0; }
else
    r="${CHECK_REPO:-$(git -C "$PWD" rev-parse --show-toplevel 2>/dev/null)}" || { echo "check: not inside a git repo" >&2; exit 2; }
    [[ -n "$r" ]] || { echo "check: not inside a git repo" >&2; exit 2; }
    fetch_main "$r"; DIRS=("$r")
fi
for d in "${DIRS[@]}"; do check_repo "$d"; done

echo
if (( ${#NOT_RUN[@]} )); then echo "check: NOT RUN (not a pass):"; printf '  - %s\n' "${NOT_RUN[@]}"; fi
if (( ${#FAILED[@]} )); then echo "check: FAILED:"; printf '  - %s\n' "${FAILED[@]}"; exit 1; fi
if (( ${#NOT_RUN[@]} )); then echo "check: nothing failed, but part of the diff was NOT RUN"; else echo "check: green"; fi
exit 0
