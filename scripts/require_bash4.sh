#!/usr/bin/env bash
# require_bash4.sh -- source this at the TOP of every root script that uses bash 4+ features
# (mapfile, declare -A, source <(...), ${!arr[@]} on an associative array). macOS /bin/bash is 3.2,
# where those mis-run silently: a `source <(...)` loads nothing, a `declare -A` is an error the script
# walks past, so the next line fails with "command not found". Sourcing this stops the script at once
# with one clear message instead.
#
#   . "${RB4_HELPER:-$(dirname "${BASH_SOURCE[0]}")/require_bash4.sh}"
#
# run_from_main.sh exports RB4_HELPER (this helper, read from the same main commit as the script), so a
# script run from main's copy finds its helper from main too, not from a checkout that may predate it.
# RB4_ASSUME_MAJOR=<n> is a test seam: it pretends the running bash has major version <n>.
(( ${RB4_ASSUME_MAJOR:-${BASH_VERSINFO[0]:-0}} >= 4 )) && return 0 2>/dev/null
printf '%s: needs bash 4+, but the bash running it is %s (%s).\n' \
  "${0##*/}" "${BASH_VERSION:-unknown}" "$(command -v bash 2>/dev/null || echo none)" >&2
printf '  macOS /bin/bash is 3.2. Install a newer bash (brew install bash) and put Homebrew first on PATH:\n' >&2
printf '    export PATH="/opt/homebrew/bin:$PATH"    (Intel Mac: /usr/local/bin)\n' >&2
printf '  then run the same command again.\n' >&2
exit 2
