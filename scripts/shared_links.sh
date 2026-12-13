#!/usr/bin/env bash
# Shared-state links for a checkout (worktree or agent tree), sourced by scripts/agent_tree.sh and
# scripts/worktree_setup.sh. Not run on its own. Links only what the primary checkout ignores or keeps
# untracked (the FortiSOAR app shell, platform extracts), never anything tracked.
#   safe_link SRC DEST                  the one way to link shared state (refuses dangling, self and real-file cases)
#   _exclude_in_shared SRC_ROOT PATTERN add PATTERN to the primary's local exclude (never tracked)
#   link_fsr_src SRC_ROOT DEST_ROOT     link SRC_ROOT's ignored/untracked fsr_src entries into DEST_ROOT/fsr_src
# safe_link SRC DEST: the one way this script links shared state into a tree. It refuses (rc 1, says why, changes
# nothing) when SRC does not resolve (a dangling or looping link would be propagated into every tree), when SRC and DEST
# are the same path (a link onto itself is a loop that destroys the real data once it replaces it), and when DEST is
# a real file or directory (a link never replaces real data). An existing DEST symlink is repointed.
_real() { python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$1"; }
safe_link() {
    local src="$1" dest="$2"
    [[ -e "$src" ]] || { echo "agent_tree: not linking $dest: $src is missing, dangling or a link loop (run make assets in the shared checkout)" >&2; return 1; }
    [[ "$(_real "$src")" != "$(_real "$(dirname "$dest")")/$(basename "$dest")" && "$(_real "$src")" != "$(_real "$dest")" ]] \
        || { echo "agent_tree: refusing to link $dest to itself ($src)" >&2; return 1; }
    if [[ -e "$dest" || -L "$dest" ]] && [[ ! -L "$dest" ]]; then
        echo "agent_tree: refusing to replace the real path $dest with a symlink" >&2; return 1
    fi
    mkdir -p "$(dirname "$dest")"
    ln -sfn "$src" "$dest"
}

# _exclude_in_shared PATTERN: add PATTERN to the shared checkout's local exclude (info/exclude is per common dir,
# so every tree sees it; it is never tracked). Used for links to untracked-but-not-ignored shared files.
_exclude_in_shared() {  # _exclude_in_shared <src_root> <pattern>
    local ex; ex="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)/info/exclude"
    mkdir -p "$(dirname "$ex")"
    grep -qxF -- "$2" "$ex" 2>/dev/null || echo "$2" >> "$ex"
}

link_fsr_src() {
    local src_root="$1" dest_root="$2"
    # Big read-only data stays shared: localData.js already falls back to the main
    # checkout for captures and introspection reports. fsr_src/ is partly tracked;
    # its ignored entries (other platform extracts the lint indexer reads) are linked
    # one by one, so tracked files stay the tree's own.
        local e top rest
    while IFS= read -r e; do
        e="${e%/}"; [[ "$e" == fsr_src || "$e" == */.DS_Store ]] && continue   # git lists the whole dir when nothing in it is tracked: never link a directory that is the tree's own
        [[ -n "$e" && ! -e "$dest_root/$e" && ! -L "$dest_root/$e" ]] && { safe_link "$src_root/$e" "$dest_root/$e" || true; }
    done < <(git -C "$src_root" ls-files --others --ignored --exclude-standard --directory -- fsr_src 2>/dev/null)
    # The FortiSOAR app shell (fsr_src/app.unmin.js) is proprietary and never committed, but it is only
    # ignored where the shared checkout's .gitignore has the rule: a checkout on an older branch leaves it
    # untracked and NOT ignored, and the --ignored listing above skipped it, so a fresh tree failed make doctor.
    # So every untracked file under fsr_src is linked by its top-level entry, and that link goes into the
    # shared checkout's local exclude (never tracked, so a `git add -A` in a tree cannot commit it).
    while IFS= read -r e; do
        [[ "$e" == fsr_src/* ]] || continue
        rest="${e#fsr_src/}"; top="fsr_src/${rest%%/*}"
        [[ -e "$dest_root/$top" || -L "$dest_root/$top" ]] && continue
        mkdir -p "$dest_root/fsr_src"
        safe_link "$src_root/$top" "$dest_root/$top" && _exclude_in_shared "$src_root" "/$top" || true
    done < <(git -C "$src_root" ls-files --others --exclude-standard -- fsr_src 2>/dev/null)
}
