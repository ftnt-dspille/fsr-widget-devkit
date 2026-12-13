#!/usr/bin/env bash
# make worktree-setup: make a git worktree of this repo runnable for the harness tests and make doctor.
# A new worktree has no fortisoar-widget-harness/node_modules (it is gitignored, so git never copies it), and
# none of the primary checkout's ignored shared state (the FortiSOAR app shell and platform extracts under fsr_src/).
#
#   make worktree-setup            in a worktree: link the primary checkout's harness node_modules (when the lockfiles
#                                  are identical, else pnpm install --frozen-lockfile) and link its ignored fsr_src/
#                                  entries (scripts/shared_links.sh, the same links agent_tree.sh makes). In the primary
#                                  checkout: a no-op.
#   make worktree-setup CHECK=1    report only; exit 1 when node_modules is missing (make doctor runs this too)
#
# The node_modules link is an ABSOLUTE symlink to the primary's install; the worktree never writes into it. Symlinks
# are ignored by fortisoar-widget-harness/.gitignore (a bare `node_modules` line). Nothing else is copied: no .env.
# Widget tests need no widgets-src link: the Makefile exports WIDGETS_SRC from the primary checkout when the
# worktree's widgets-src/ holds no widget (TESTING.md, "Fresh worktrees need setup").
set -euo pipefail
HARNESS=fortisoar-widget-harness
die() { echo "worktree-setup: $*" >&2; exit 1; }
say() { echo "worktree-setup: $*"; }
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$HERE/scripts/shared_links.sh"

here="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not inside a git checkout"
common="$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)"
primary="$(dirname "$common")"                       # the main checkout: the one whose .git is the common dir
[[ -d "$here/$HARNESS" ]] || { say "no $HARNESS in $here: nothing to set up"; exit 0; }

if [[ "$here" == "$primary" ]]; then
    [[ "${CHECK:-}" == 1 && ! -e "$here/$HARNESS/node_modules" ]] && { echo "worktree-setup: NOT RUNNABLE: $here has no $HARNESS/node_modules (run pnpm install there)"; exit 1; }
    say "primary checkout ($here): nothing to link"; exit 0
fi

nm="$here/$HARNESS/node_modules"
if [[ "${CHECK:-}" == 1 ]]; then
    [[ -e "$nm" ]] && { say "ok: $nm is in place"; exit 0; }
    echo "worktree-setup: NOT RUNNABLE: $here has no $HARNESS/node_modules. Fix: make worktree-setup" >&2; exit 1
fi

# The primary's ignored fsr_src entries (idempotent: an entry already present is left alone).
link_fsr_src "$primary" "$here"

if [[ -e "$nm" ]]; then
    say "ok: $nm is in place"; exit 0
fi
src="$primary/$HARNESS/node_modules"
if [[ -d "$src" ]] && cmp -s "$primary/$HARNESS/pnpm-lock.yaml" "$here/$HARNESS/pnpm-lock.yaml"; then
    ln -s "$src" "$nm"
    say "linked $nm -> $src (the primary's install; the lockfiles are identical)"
else
    say "the primary has no install for this lockfile: pnpm install --frozen-lockfile in $here/$HARNESS"
    (cd "$here/$HARNESS" && pnpm install --frozen-lockfile --silent) || die "pnpm install failed in $here/$HARNESS"
fi
