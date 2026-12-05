#!/usr/bin/env bash
# bash scripts/bump.sh <connector repo dir> <patch|minor|major>
#
# One version-only commit on the CURRENT branch of the connector repo: info.json version plus a release-notes
# entry, the same arithmetic (preflight_version.apply_bump) and targeted rewrite as the connector's deploy.sh,
# so version and notes cannot drift. make batch-ship calls it itself (scripts/auto_bump.py) for a package whose
# content changed under its version, so nobody runs it by hand before a stable install. For a stable box that must take code whose version did not change
# (make stable names the artifact). Then make integrate, make batch-ship. A widget bumps with its own CLI
# (node fortisoar-widget-harness/scripts/widget.js bump <widget> --bump <level>) and a commit "Bump to <v>".
set -euo pipefail
d="${1:?usage: bump.sh <connector repo dir> <patch|minor|major>}"; level="${2:?level}"
case "$level" in patch|minor|major) ;; *) echo "bump: level must be patch, minor or major (got '$level')" >&2; exit 2 ;; esac
info="$d/connector-fsr-agentic-assistant/info.json"; notes="$d/connector-fsr-agentic-assistant/release_notes.md"
[[ -f "$info" ]] || { echo "bump: no $info" >&2; exit 2; }
[[ -z "$(git -C "$d" status --porcelain --untracked-files=no)" ]] || { echo "bump: $d has uncommitted changes; commit them first" >&2; exit 2; }
new="$(python3 - "$info" "$notes" "$level" "$d/scripts" <<'PY'
import json, re, sys
info, notes, bump, scripts = sys.argv[1:5]
sys.path.insert(0, scripts)
from preflight_version import apply_bump
cur = json.load(open(info))["version"]
new = apply_bump(cur, bump)
src = open(info).read()
out, n = re.subn(r'("version"\s*:\s*")%s(")' % re.escape(cur), r'\g<1>%s\g<2>' % new, src, count=1)
if n != 1:
    sys.exit("could not rewrite version %r in %s" % (cur, info))
open(info, "w").write(out)
try:
    body = open(notes).read()
except OSError:
    body = "# Release notes\n"
if not re.search(r"^## %s( |$)" % re.escape(new), body, re.M):
    head, _, rest = body.partition("\n")
    entry = "\n## %s\n\n- Version-only bump: the code merged since %s is unchanged, so a box that already has %s can take it.\n" % (new, cur, cur)
    open(notes, "w").write(head + "\n" + entry + rest)
print(new)
PY
)"
[[ -n "$new" ]] || { echo "bump: no version produced" >&2; exit 1; }
git -C "$d" add -- "$info" "$notes"
git -C "$d" commit -q -m "Bump to $new"
echo "bump: committed a version-only bump to $new"
