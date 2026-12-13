#!/usr/bin/env bash
# make worktree-setup: make a git worktree of this repo runnable for the harness tests (its node_modules).
# A new worktree has no fortisoar-widget-harness/node_modules (it is gitignored, so git never copies it).
#
#   make worktree-setup            in a worktree: link the primary checkout's node_modules (when the lockfiles are
#                                  identical, else pnpm install --frozen-lockfile). In the primary checkout: a no-op.
#   make worktree-setup CHECK=1    report only; exit 1 when a worktree is not runnable (make doctor runs this too)
#
# The link is an ABSOLUTE symlink to the primary's install, so the worktree reads the primary's packages and
# never writes into them (pnpm writes only to the primary's own node_modules, which this script never runs in a
# worktree). The symlink is ignored by fortisoar-widget-harness/.gitignore (a bare `node_modules` line: the
# `node_modules/` form does not match a symlink). Nothing else is copied: no .env, no fsr_src artifacts.
# A widget's tests also need fortisoar-widget-harness/widgets-src (see TESTING.md, "Fresh worktrees").
set -euo pipefail
HARNESS=fortisoar-widget-harness
die() { echo "worktree-setup: $*" >&2; exit 1; }
say() { echo "worktree-setup: $*"; }

here="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not inside a git checkout"
common="$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)"
primary="$(dirname "$common")"                       # the main checkout: the one whose .git is the common dir
[[ -d "$here/$HARNESS" ]] || { say "no $HARNESS in $here: nothing to set up"; exit 0; }

if [[ "$here" == "$primary" ]]; then
    [[ "${CHECK:-}" == 1 && ! -e "$here/$HARNESS/node_modules" ]] && { echo "worktree-setup: NOT RUNNABLE: $here has no $HARNESS/node_modules (run pnpm install there)"; exit 1; }
    say "primary checkout ($here): nothing to link"; exit 0
fi

nm="$here/$HARNESS/node_modules"
if [[ -e "$nm" ]]; then
    say "ok: $nm is in place"; exit 0
fi
if [[ "${CHECK:-}" == 1 ]]; then
    echo "worktree-setup: NOT RUNNABLE: $here has no $HARNESS/node_modules. Fix: make worktree-setup" >&2; exit 1
fi

src="$primary/$HARNESS/node_modules"
if [[ -d "$src" ]] && cmp -s "$primary/$HARNESS/pnpm-lock.yaml" "$here/$HARNESS/pnpm-lock.yaml"; then
    ln -s "$src" "$nm"
    say "linked $nm -> $src (the primary's install; the lockfiles are identical)"
else
    say "the primary has no install for this lockfile: pnpm install --frozen-lockfile in $here/$HARNESS"
    (cd "$here/$HARNESS" && pnpm install --frozen-lockfile --silent) || die "pnpm install failed in $here/$HARNESS"
fi
