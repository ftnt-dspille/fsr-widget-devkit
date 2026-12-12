#!/usr/bin/env python3
"""Patch-bump every stable package whose packaged content changed under an unchanged version.

Run by batch-ship BEFORE it deploys, so the bump is on `integration` when the batch is proved, stamped and
promoted: main only ever moves through promote, `make stable` installs promoted mains only, and the stable
installer never reinstalls a version with different content. Nobody bumps by hand.

A package (the connector, agenticAssistant, agenticAssistantMonitor) needs a bump when its version on
origin/integration has already been used for DIFFERENT packaged content:
  main     origin/main carries the same version with a different packaged tree (the connector also: the
           framework head differs, since the framework wheel is bundled in the connector)
  history  the first-parent history of integration introduced this version with a different packaged tree
           (this also catches a main that already drifted from its own bump)
  record   an install record (installed-<box>.json, any stable box) holds this version with other content
  forced   FORCE_BUMP=<role,role> names it (for a box whose state no record explains)

The bump goes through the official paths and is the ONLY thing written to the version: the connector through
scripts/bump.sh (info.json version + release notes, one commit), a widget through the widget CLI
(`widget bump`, which also moves the controller names and the tests that name them), committed as
"Bump to <version>". Both run in a temporary detached worktree of the repo at origin/integration, so no shared
checkout is touched and no harness server is involved; the commit is pushed to origin/integration (a lost
race is fetched and retried).

  auto_bump.py [--dry-run]      exit 0 (bumped or nothing to do), 2 (could not)
Env: HERE (this checkout, for the tooling), BOX-independent. DIST_STABLE / CONN_REPO locate the install records.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(os.environ.get("FSR_TOOL_HOME") or Path(__file__).resolve().parent.parent)
CONN_SUB = "connector-fsr-agentic-assistant"
WIDGET_SUB = "widget"


def sh(*a, cwd=None, check=True, env=None) -> str:
    r = subprocess.run(list(a), cwd=cwd, capture_output=True, text=True, env=env)
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(a)} failed: {(r.stderr or r.stdout).strip()[-400:]}")
    return r.stdout.strip()


def git(d, *a, check=True, env=None) -> str:
    return sh("git", "-C", str(d), *a, check=check, env=env)


def repo_path(role: str) -> Path:
    return Path(sh("bash", str(HERE / "scripts" / "repo_paths.sh"), role))


def remote_of(d) -> str:
    return git(d, "for-each-ref", "--format=%(upstream:remotename)", "refs/heads/main", check=False) or "origin"


def repo_name(d) -> str:
    c = Path(git(d, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    return c.parent.name if c.name == ".git" else c.name


def show_json(d, ref, path):
    r = subprocess.run(["git", "-C", str(d), "show", f"{ref}:{path}"], capture_output=True, text=True)
    return json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else None


def tree_of(d, ref, sub):
    r = subprocess.run(["git", "-C", str(d), "rev-parse", f"{ref}:{sub}"], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def introduced_tree(d, ref, sub, version):
    """The packaged tree at the commit that first set `version`, walking first-parent history from ref."""
    info = f"{sub}/info.json"
    run_start = None
    for c in git(d, "rev-list", "--first-parent", ref, "--", info).split():
        j = show_json(d, c, info)
        if not j or j.get("version") != version:
            break
        run_start = c
    return tree_of(d, run_start, sub) if run_start else None


def record_dirs() -> list[str]:
    """DIST_STABLE, else the connector checkout's dist/stable and the shared checkout's (an agent tree has none:
    the install records outlive any tree, so they sit in the shared connector checkout)."""
    if os.environ.get("DIST_STABLE"):
        return [os.environ["DIST_STABLE"]]
    conn = repo_path("conn")
    common = Path(git(conn, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    shared = common.parent if common.name == ".git" else common
    return [str(conn / "dist" / "stable"), str(shared / "dist" / "stable")]


def records() -> list[dict]:
    out, seen = [], set()
    for d in record_dirs():
        for f in sorted(glob.glob(os.path.join(d, "installed-*.json"))):
            box = Path(f).stem[len("installed-"):]
            if box in seen:
                continue
            try:
                out.append({"box": box, **json.load(open(f))})
                seen.add(box)
            except (OSError, ValueError):
                continue
    return out


def reasons(role, d, rem, sub, fw_int, fw_main) -> tuple[list[str], str | None]:
    """(why a bump is needed, the version) for one package; ([], None) when there is nothing to do."""
    info = f"{sub}/info.json"
    ji = show_json(d, f"refs/remotes/{rem}/integration", info)
    if not ji:
        return [], None
    ver, name = ji["version"], ji["name"]
    ti = tree_of(d, f"refs/remotes/{rem}/integration", sub)
    why = []
    jm = show_json(d, f"refs/remotes/{rem}/main", info)
    if jm and jm["version"] == ver:
        if tree_of(d, f"refs/remotes/{rem}/main", sub) != ti:
            why.append(f"main has {ver} with different packaged content")
        elif role == "conn" and fw_int != fw_main:
            why.append(f"main has {ver} with another framework head (the framework wheel is bundled)")
    th = introduced_tree(d, f"refs/remotes/{rem}/integration", sub, ver)
    if th and th != ti:
        why.append(f"{ver} was introduced with different packaged content (it drifted since)")
    for rec in records():
        art = (rec.get("artifacts") or {}).get(name) or {}
        if art.get("version") != ver:
            continue
        rt = str(art.get("content") or "").split("+fw")[0]
        if rt and rt != ti:
            why.append(f"box {rec['box']} was last installed with {ver} at other content")
        elif role == "conn" and (rec.get("heads") or {}).get("fsr-playbook-framework") not in (None, fw_int):
            why.append(f"box {rec['box']} has {ver} with another framework head")
    if role in {x.strip() for x in os.environ.get("FORCE_BUMP", "").split(",") if x.strip()}:
        why.append("FORCE_BUMP")
    return why, ver


def widget_cli() -> Path:
    cli = HERE / "fortisoar-widget-harness" / "scripts" / "widget.js"
    if not cli.is_file():
        subprocess.run(["make", "-s", "-C", str(HERE), "harness-build"], check=False, capture_output=True)
    if not cli.is_file():
        raise RuntimeError(f"{cli} is not built (make harness-build)")
    return cli


def apply_bump(role, d, rem, tmp: Path) -> str:
    """One bump commit on a detached worktree of origin/integration; returns (worktree, new version)."""
    if role == "conn":
        wt = tmp / "conn"
        git(d, "worktree", "add", "-q", "--detach", str(wt), f"refs/remotes/{rem}/integration")
        sh("bash", str(HERE / "scripts" / "bump.sh"), str(wt), "patch")
        return wt, json.load(open(wt / CONN_SUB / "info.json"))["version"]
    name = repo_name(d)
    ws = tmp / "widgets-src"; ws.mkdir(exist_ok=True)
    wt = ws / name
    git(d, "worktree", "add", "-q", "--detach", str(wt), f"refs/remotes/{rem}/integration")
    sh("node", str(widget_cli()), "bump", name, "--bump", "patch", env={**os.environ, "WIDGETS_SRC": str(ws)})
    new = json.load(open(wt / WIDGET_SUB / "info.json"))["version"]
    git(wt, "add", "-A")
    git(wt, "commit", "-q", "-m", f"Bump to {new}")
    return wt, new


def push(wt, rem) -> bool:
    env = {**os.environ, "PREPUSH_PER_CHANGE": "1"}
    r = subprocess.run(["git", "-C", str(wt), "push", "-q", rem, "HEAD:refs/heads/integration"],
                       capture_output=True, text=True, env=env)
    if r.returncode != 0:
        print(f"auto-bump: push refused or lost a race: {(r.stderr or r.stdout).strip()[-300:]}", file=sys.stderr)
    return r.returncode == 0


def widget_mode(name: str, d: Path, box_version: str, dry_run: bool) -> int:
    """dev-ship's WIDGETS= path: one widget repo (its tree in the dev-ship widget tree), not one of the stable roles.

    The widget gets a patch bump on its origin/integration when the version integration carries is one the box
    already runs (box_version, from the dev-ship record), or one main or the history already used for other content.
    Same rules and same bump path as the stable packages; nothing else is fetched."""
    rem = remote_of(d)
    for attempt in range(1, 6):
        for r_ in (rem,):
            subprocess.run(["git", "-C", str(d), "fetch", "-q", r_, "main", "integration"],
                           capture_output=True, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"}, timeout=90)
        why, ver = reasons("widget", d, rem, WIDGET_SUB, "", "")
        if ver is not None and box_version and box_version == ver:
            why.append(f"the box runs {ver}")
        if not why:
            print(f"auto-bump: {name}: {ver or 'no package'} needs no bump")
            return 0
        print(f"auto-bump: {name}: {ver} needs a patch bump ({'; '.join(why)})")
        if dry_run:
            print(f"auto-bump: {name}: DRY RUN, not bumped")
            return 0
        tmp = Path(tempfile.mkdtemp(prefix="auto-bump."))
        try:
            wt, new = apply_bump("widget", d, rem, tmp)
            if push(wt, rem):
                print(f"auto-bump: {name}: {ver} -> {new} on {rem}/integration ({git(wt, 'rev-parse', '--short', 'HEAD')})")
                return 0
        except RuntimeError as e:
            print(f"auto-bump: {name}: {e}", file=sys.stderr)
            return 2
        finally:
            git(d, "worktree", "remove", "--force", str(tmp / f"widgets-src/{repo_name(d)}"), check=False)
            shutil.rmtree(tmp, ignore_errors=True)
            git(d, "worktree", "prune", check=False)
    print(f"auto-bump: {name}: could not push the bump after 5 tries", file=sys.stderr)
    return 2


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--widget", help="dev-ship's WIDGETS path: bump this widget repo (not a stable package)")
    ap.add_argument("--widget-dir", help="the widget repo (its tree in the dev-ship widget tree)")
    ap.add_argument("--box-version", default="", help="the version the box runs for this widget, from the dev-ship record")
    args = ap.parse_args()
    if args.widget:
        if not args.widget_dir:
            print("auto-bump: --widget needs --widget-dir", file=sys.stderr); return 2
        return widget_mode(args.widget, Path(args.widget_dir), args.box_version, args.dry_run)
    fw = repo_path("framework")
    only = {x.strip() for x in os.environ.get("AUTO_BUMP_ONLY", "").split(",") if x.strip()}   # batch ONLY=: others untouched
    for role in ("conn", "agenticAssistant", "agenticAssistantMonitor"):
        if only and role not in only:
            continue
        d = repo_path(role)
        rem = remote_of(d)
        sub = CONN_SUB if role == "conn" else WIDGET_SUB
        for attempt in range(1, 6):
            for r_, dd in ((rem, d), (remote_of(fw), fw)):
                subprocess.run(["git", "-C", str(dd), "fetch", "-q", r_, "main", "integration"],
                               capture_output=True, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"}, timeout=90)
            if subprocess.run(["git", "-C", str(d), "merge-base", "--is-ancestor", f"refs/remotes/{rem}/main",
                               f"refs/remotes/{rem}/integration"]).returncode != 0:
                print(f"auto-bump: {role}: integration does not contain main; skipped (batch-ship refuses that)")
                break
            frem = remote_of(fw)
            fw_int = git(fw, "rev-parse", f"refs/remotes/{frem}/integration")
            fw_main = git(fw, "rev-parse", f"refs/remotes/{frem}/main")
            why, ver = reasons(role, d, rem, sub, fw_int, fw_main)
            if not why:
                print(f"auto-bump: {role}: {ver or 'no package'} needs no bump")
                break
            print(f"auto-bump: {role}: {ver} needs a patch bump ({'; '.join(why)})")
            if args.dry_run:
                print(f"auto-bump: {role}: DRY RUN, not bumped")
                break
            tmp = Path(tempfile.mkdtemp(prefix="auto-bump."))
            try:
                wt, new = apply_bump(role, d, rem, tmp)
                if push(wt, rem):
                    print(f"auto-bump: {role}: {ver} -> {new} on {rem}/integration ({git(wt, 'rev-parse', '--short', 'HEAD')})")
                    break
            except RuntimeError as e:
                print(f"auto-bump: {role}: {e}", file=sys.stderr)
                return 2
            finally:
                git(d, "worktree", "remove", "--force", str(tmp / ("conn" if role == "conn" else f"widgets-src/{repo_name(d)}")), check=False)
                shutil.rmtree(tmp, ignore_errors=True)
                git(d, "worktree", "prune", check=False)
        else:
            print(f"auto-bump: {role}: could not push the bump after 5 tries", file=sys.stderr)
            return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
