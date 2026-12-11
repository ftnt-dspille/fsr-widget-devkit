"use strict";
// scripts/agent_tree.sh against throwaway repos: every repo a worktree at its
// remote's main (the framework's remote is not origin), the shared sources
// untouched, and a failed fetch refused by name before anything is built.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
let T, ENV;
const g = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { env: ENV, encoding: "utf8" }).trim();

function src(dir, remote = "origin") {
  fs.mkdirSync(dir, { recursive: true });
  const bare = `${dir}.git-remote`;
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { env: ENV });
  g(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "v"), "1\n"); g(dir, "add", "-A"); g(dir, "commit", "-q", "-m", "1");
  g(dir, "remote", "add", remote, bare); g(dir, "push", "-q", "-u", remote, "main");
  fs.writeFileSync(path.join(dir, "v"), "2\n"); g(dir, "commit", "-qam", "2"); g(dir, "push", "-q", remote, "main");
  g(dir, "reset", "-q", "--hard", "HEAD~1"); g(dir, "checkout", "-q", "-b", "someone/else");
  return { dir, main: execFileSync("git", ["-C", bare, "rev-parse", "main"], { encoding: "utf8" }).trim() };
}

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-tree-")));
  fs.writeFileSync(path.join(T, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
  ENV = { ...process.env, GIT_CONFIG_GLOBAL: path.join(T, "gitconfig"), GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "CLAUDECODE"]) delete ENV[k];
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

function world() {
  const w = { root: src(path.join(T, "root")), fw: src(path.join(T, "fw"), "github"), conn: src(path.join(T, "conn")),
              a: src(path.join(T, "widgets", "agenticAssistant")), m: src(path.join(T, "widgets", "agenticAssistantMonitor")) };
  w.env = { ...ENV, AT_ROOT_REPO: w.root.dir, AT_FRAMEWORK_REPO: w.fw.dir, AT_CONN_REPO: w.conn.dir,
            AT_WIDGETS_DIR: path.join(T, "widgets"), AGENT_TREES: path.join(T, "trees"), AT_NO_BUILD: "1", AT_NO_HOOKS_CHECK: "1", AT_NO_SELFCHECK: "1" };
  return w;
}
const at = (env, ...a) => spawnSync("bash", [path.join(ROOT, "scripts", "agent_tree.sh"), ...a], { env, encoding: "utf8" });

test("create: all 5 repos as worktrees at their remote's main; the sources keep their branch", () => {
  const w = world();
  const r = at(w.env, "create", "t1");
  const tree = path.join(T, "trees", "t1");
  const got = JSON.parse(fs.readFileSync(path.join(tree, "agent-tree.json"), "utf8"));
  expect(got.root.sha).toBe(w.root.main);
  expect(got.framework.sha).toBe(w.fw.main);            // fetched from "github", not origin
  expect(got.connector.sha).toBe(w.conn.main);
  expect(got.agenticAssistant.sha).toBe(w.a.main);
  expect(got.agenticAssistantMonitor.sha).toBe(w.m.main);
  expect(fs.existsSync(path.join(tree, "root", "widgets-src", "agenticAssistant", "v"))).toBe(true);
  for (const s of [w.root, w.fw, w.conn, w.a, w.m]) expect(g(s.dir, "branch", "--show-current")).toBe("someone/else");
  expect(r.stderr).not.toMatch(/fetch failed/);
});

test("create links the shared local-chat venv into the tree, and remove takes only the link away", () => {
  const w = world();
  const venv = path.join(w.root.dir, "fortisoar-widget-harness", ".venv-localdev");
  fs.mkdirSync(path.join(venv, "bin"), { recursive: true }); fs.writeFileSync(path.join(venv, "bin", "python"), "");
  const r = at(w.env, "create", "tv");
  expect(r.status).toBe(0);
  const link = path.join(T, "trees", "tv", "root", "fortisoar-widget-harness", ".venv-localdev");
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(link, "bin", "python"))).toBe(true);
  expect(at(w.env, "remove", "tv").status).toBe(0);
  expect(fs.existsSync(path.join(venv, "bin", "python"))).toBe(true);   // the shared venv is untouched
});

test("create links the shared app shell fsr_src/app.unmin.js even when git does not ignore it, so the tree's doctor passes", () => {
  const w = world();
  // The real repo tracks fsr_src/ files, so the tree gets the directory; track one here too.
  g(w.root.dir, "fetch", "-q", "origin"); g(w.root.dir, "checkout", "-q", "-B", "main", "origin/main");
  fs.mkdirSync(path.join(w.root.dir, "fsr_src"), { recursive: true });
  fs.writeFileSync(path.join(w.root.dir, "fsr_src", "index.js"), "// tracked\n");
  g(w.root.dir, "add", "fsr_src/index.js"); g(w.root.dir, "commit", "-qm", "fsr"); g(w.root.dir, "push", "-q", "origin", "main");
  // Untracked and NOT ignored: the state of a shared checkout whose .gitignore predates the flat rule.
  fs.writeFileSync(path.join(w.root.dir, "fsr_src", "app.unmin.js"), "/* shell */\n");
  const r = at(w.env, "create", "ts");
  expect(r.status).toBe(0);
  expect(r.stderr).not.toMatch(/has no fsr_src\/app\.unmin\.js/);
  const link = path.join(T, "trees", "ts", "root", "fsr_src", "app.unmin.js");
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(link, "utf8")).toBe("/* shell */\n");
  const doctor = spawnSync("python3", [path.join(ROOT, "scripts", "fsr_src_check.py"), "--root", path.join(T, "trees", "ts", "root")], { encoding: "utf8" });
  expect(doctor.stdout + doctor.stderr).not.toMatch(/app\.unmin\.js is missing/);
  expect(g(path.join(T, "trees", "ts", "root"), "status", "--porcelain")).not.toMatch(/fsr_src/);   // the link is not an untracked file
  expect(at(w.env, "remove", "ts").status).toBe(0);
  expect(fs.readFileSync(path.join(w.root.dir, "fsr_src", "app.unmin.js"), "utf8")).toBe("/* shell */\n");   // the shared file is untouched
});

test("create without a shared app shell says so by name, and does not link a missing file", () => {
  const w = world();
  const r = at(w.env, "create", "tn");
  expect(r.status).toBe(0);
  expect(r.stderr).toMatch(/has no fsr_src\/app\.unmin\.js/);
  expect(fs.existsSync(path.join(T, "trees", "tn", "root", "fsr_src", "app.unmin.js"))).toBe(false);
});

test("create links the framework and connector venvs (their commit hooks need .venv/bin/python), ignored by git", () => {
  const w = world();
  for (const s of [w.fw, w.conn]) {
    fs.mkdirSync(path.join(s.dir, ".venv", "bin"), { recursive: true }); fs.writeFileSync(path.join(s.dir, ".venv", "bin", "python"), "");
  }
  expect(at(w.env, "create", "tw").status).toBe(0);
  for (const r of ["framework", "connector"]) {
    const d = path.join(T, "trees", "tw", r);
    expect(fs.lstatSync(path.join(d, ".venv")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(d, ".venv", "bin", "python"))).toBe(true);
    expect(g(d, "status", "--porcelain")).not.toMatch(/\.venv/);   // the link is not an untracked file
  }
  expect(at(w.env, "remove", "tw").status).toBe(0);
  expect(fs.existsSync(path.join(w.fw.dir, ".venv", "bin", "python"))).toBe(true);
});

test("a failed fetch is refused by repo name and nothing is built", () => {
  const w = world();
  g(w.conn.dir, "remote", "set-url", "origin", path.join(T, "gone.git"));
  const r = at(w.env, "create", "t2");
  expect(r.status).not.toBe(0);
  expect(r.stderr).toMatch(/fetch failed for connector/);
  expect(r.stderr).toMatch(/nothing was built/);
  expect(fs.existsSync(path.join(T, "trees", "t2"))).toBe(false);
  for (const s of [w.root, w.fw, w.conn, w.a, w.m]) expect(g(s.dir, "worktree", "list").split("\n")).toHaveLength(1);
});

describe("whole-tree operations", () => {
  function changedTree() {
    const w = world();
    const c = at(w.env, "create", "t3"); if (c.status !== 0) throw new Error("create: " + c.stderr + c.stdout);
    const tree = path.join(T, "trees", "t3");
    // The root and connector worktrees get a branch with a commit; the rest stay at main.
    for (const [repo, br] of [["root", "feat/r"], ["connector", "feat/c"]]) {
      const d = path.join(tree, repo);
      g(d, "checkout", "-q", "-b", br); fs.writeFileSync(path.join(d, "x"), "1\n"); g(d, "add", "x"); g(d, "commit", "-qm", "x");
    }
    const bin = path.join(T, "bin"); fs.mkdirSync(bin, { recursive: true });
    const log = path.join(T, "make.log");
    // make stands in for the real promote: record the call; refuse REPO=$FAIL_REPO.
    fs.writeFileSync(path.join(bin, "make"), `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in *"REPO=$FAIL_REPO "*) exit 1 ;; esac
exit 0
`, { mode: 0o755 });
    return { w, tree, log, env: { ...w.env, PATH: `${bin}:${process.env.PATH}`, FAIL_REPO: "/none" } };
  }

  test("status lists every repo with its branch and how far ahead of main it is", () => {
    const { w } = changedTree();
    const r = at(w.env, "status", "t3");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^connector\s+feat\/c\s+\S+\s+1\s+no$/m);
    expect(r.stdout).toMatch(/^root\s+feat\/r\s+\S+\s+1\s/m);
    expect(r.stdout).toMatch(/^framework\s+\(detached\)\s+\S+\s+0\s/m);
  });

});

describe("verify checks the central git hooks only in the repos the tree holds", () => {
  // Live: a widget repo another session had just created (no central hooks yet) failed the
  // stable bump's tree build, though the bump touched only the connector.
  function hooksWorld() {
    const w = world();
    const r = w.root.dir;
    g(r, "checkout", "-q", "main"); g(r, "merge", "-q", "--ff-only", "origin/main");
    fs.mkdirSync(path.join(r, "scripts", "githooks"), { recursive: true });
    fs.writeFileSync(path.join(r, "scripts", "githooks", "reference-transaction"), "#!/usr/bin/env bash\nexit 0\n");
    g(r, "add", "-A"); g(r, "commit", "-q", "-m", "guard"); g(r, "push", "-q", "origin", "main");
    g(r, "checkout", "-q", "someone/else");
    const stranger = path.join(r, "widgets-src", "strangerWidget");        // someone else's new repo, no hooks
    fs.mkdirSync(stranger, { recursive: true }); g(stranger, "init", "-q", "-b", "main");
    const env = { ...w.env, FSR_ROOT_DIR: r, FSR_HOOKS_DIR: path.join(T, "share", "fsr-hooks"), HOME: T };
    expect(at(env, "create", "h1").status).toBe(0);
    const tree = path.join(T, "trees", "h1");
    const repos = [path.join(tree, "root"), path.join(tree, "framework"), path.join(tree, "connector"),
                   path.join(tree, "root", "widgets-src", "agenticAssistant"),
                   path.join(tree, "root", "widgets-src", "agenticAssistantMonitor")];
    const inst = spawnSync("bash", [path.join(ROOT, "scripts", "hooks_central.sh"), "install", ...repos], { env, encoding: "utf8" });
    expect(inst.status).toBe(0);
    delete env.AT_NO_HOOKS_CHECK;
    return { env, stranger };
  }

  test("an unrelated widget repo without hooks does not fail the tree's verify", () => {
    const { env } = hooksWorld();
    const r = at(env, "verify", "h1");
    expect(r.stderr).not.toMatch(/strangerWidget/);
    expect(r.stdout).toMatch(/verify OK/);
  });

  test("a repo IN the tree that lost its hooks still fails verify, by name", () => {
    const { env } = hooksWorld();
    g(path.join(T, "trees", "h1", "connector"), "config", "core.hooksPath", "/dev/null");
    const r = at(env, "verify", "h1");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/connector core\.hooksPath=/);
  });
});

describe("selfcheck: the tree proves itself usable before anyone is sent into it", () => {
  // A fake make answers framework-path (FAKE_FW) and doctor (FAKE_DOCTOR_RC); a
  // package dir without __init__.py (the pluggy/pyyaml symptom) sits on the probe's path.
  function checkedWorld({ fw, doctorRc = 0, broken = true } = {}) {
    const w = world();
    delete w.env.AT_NO_SELFCHECK;
    const site = path.join(T, "site"); fs.mkdirSync(path.join(site, "brokenpkg"), { recursive: true });
    if (!broken) fs.writeFileSync(path.join(site, "brokenpkg", "__init__.py"), "");
    fs.mkdirSync(path.join(site, "brokenpkg-1.0.dist-info"), { recursive: true });
    fs.writeFileSync(path.join(site, "brokenpkg-1.0.dist-info", "METADATA"), "Metadata-Version: 2.1\nName: brokenpkg\nVersion: 1.0\n");
    const bin = path.join(T, "bin"); fs.mkdirSync(bin, { recursive: true });
    const installs = path.join(T, "installs.log");
    fs.writeFileSync(path.join(bin, "make"), `#!/bin/sh
case "$*" in
  *framework-path*) echo "\${FAKE_FW:-$AGENT_TREE/framework}" ;;
  *doctor*) echo "doctor ran"; echo "doctor said: stale thing"; exit \${FAKE_DOCTOR_RC:-0} ;;
esac
`, { mode: 0o755 });
    // The installer repairs by writing the missing __init__.py, and records the call.
    fs.writeFileSync(path.join(bin, "fake-install"), `#!/bin/sh
echo "$@" >> "${installs}"
touch "${site}/brokenpkg/__init__.py"
`, { mode: 0o755 });
    w.env = { ...w.env, AT_SELFCHECK_PY: execFileSync("which", ["python3"], { encoding: "utf8" }).trim(),
      AT_SELFCHECK_IMPORTS: "json brokenpkg", AT_SELFCHECK_PYPATH: site,
      AT_SELFCHECK_INSTALL: path.join(bin, "fake-install"), AT_SELFCHECK_MAKE: path.join(bin, "make"),
      FAKE_DOCTOR_RC: String(doctorRc), ...(fw ? { FAKE_FW: fw } : {}) };
    return { w, installs };
  }

  test("create ends with the self-check: a broken package is reinstalled, and the line says READY", () => {
    const { w, installs } = checkedWorld();
    const r = at(w.env, "create", "s1");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/agent_tree: READY \(/);
    expect(r.stderr).toMatch(/brokenpkg imports empty or fails/);
    expect(fs.readFileSync(installs, "utf8")).toMatch(/brokenpkg==/);
  });

  test("a framework-path that is not the tree's framework is NOT READY, with the path in the reason", () => {
    const { w } = checkedWorld({ fw: "/somewhere/shared/framework", broken: false });
    const r = at(w.env, "create", "s2");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/agent_tree: NOT READY: make framework-path is '\/somewhere\/shared\/framework'/);
    expect(r.stdout).not.toMatch(/agent_tree: READY/);
  });

  test("a failing doctor LOCAL=1 is NOT READY and quotes its last line", () => {
    const { w } = checkedWorld({ doctorRc: 1, broken: false });
    const r = at(w.env, "create", "s3");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/NOT READY: make doctor LOCAL=1 failed: doctor said: stale thing/);
  });

  test("a package the installer cannot fix is NOT READY", () => {
    const { w } = checkedWorld();
    fs.writeFileSync(path.join(T, "bin", "fake-install"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const r = at(w.env, "create", "s4");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/NOT READY: venv imports still broken: brokenpkg/);
  });

  test("the framework module resolving OUTSIDE the tree is NOT READY (shared-venv leak guard)", () => {
    // brokenpkg is importable but lives on the probe's site dir, not in the
    // tree's framework -- the symptom of one venv symlinked across worktrees.
    const { w } = checkedWorld({ broken: false });
    w.env.AT_SELFCHECK_FW_MODULE = "brokenpkg";
    const r = at(w.env, "create", "s5");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/NOT READY:.*brokenpkg resolves to .*not inside the tree framework/);
    expect(r.stdout).toMatch(/shared-venv leak/);
    expect(r.stdout).not.toMatch(/agent_tree: READY/);
  });
});

describe("remove", () => {
  // fsr_src/* links that slipped into main as tracked symlinks (mode 120000) used to make `remove` refuse every tree:
  // it deleted them (they point into the shared checkout), then saw its own deletions as local changes.
  function worldWithTrackedSymlinks() {
    const w = world(); const r = w.root.dir;
    g(r, "checkout", "-q", "main"); g(r, "reset", "-q", "--hard", "origin/main");
    fs.mkdirSync(path.join(r, "fsr_src"), { recursive: true });
    for (const n of ["app_min", "widgets"]) fs.symlinkSync(path.join(r, "fsr_src", n), path.join(r, "fsr_src", n));
    g(r, "add", "-A"); g(r, "commit", "-qm", "symlinks"); g(r, "push", "-q", "origin", "main");
    g(r, "checkout", "-q", "-b", "someone/else2"); g(r, "branch", "-q", "-D", "someone/else"); g(r, "checkout", "-q", "-B", "someone/else");
    return w;
  }

  test("a tree whose main tracks fsr_src symlinks is removed: those deletions are not local changes", () => {
    const w = worldWithTrackedSymlinks();
    expect(at(w.env, "create", "ts").status).toBe(0);
    const tree = path.join(T, "trees", "ts");
    expect(fs.lstatSync(path.join(tree, "root", "fsr_src", "app_min")).isSymbolicLink()).toBe(true);   // tracked, so checked out
    const r = at(w.env, "remove", "ts");
    expect(r.stderr).not.toMatch(/modified or untracked|contains/);
    expect(r.status).toBe(0);
    expect(fs.existsSync(tree)).toBe(false);
  });

  test("a real modification in the tree still refuses the remove, and nothing is deleted", () => {
    const w = worldWithTrackedSymlinks();
    expect(at(w.env, "create", "tm").status).toBe(0);
    const tree = path.join(T, "trees", "tm");
    fs.writeFileSync(path.join(tree, "root", "v"), "my work\n");
    const r = at(w.env, "remove", "tm");
    expect(r.status).not.toBe(0);
    expect(fs.readFileSync(path.join(tree, "root", "v"), "utf8")).toBe("my work\n");
  });
});

describe("fsr_src links never loop and never replace real data", () => {
  // The shared checkout once had fsr_src/app_min, widgets and *-extracted replaced by symlinks to themselves (links an
  // agent tree made, committed and merged). create must not hand a looped source to a tree, and the one linking
  // helper must refuse a self-link and refuse to turn a real directory into a symlink.
  test("create does not link an ignored fsr_src entry that is a loop or dangling; real ones are still linked", () => {
    const w = world(); const r = w.root.dir;
    fs.writeFileSync(path.join(r, ".gitignore"), "fsr_src/app_min\nfsr_src/widgets\nfsr_src/gone\n");
    fs.mkdirSync(path.join(r, "fsr_src", "widgets"), { recursive: true }); fs.writeFileSync(path.join(r, "fsr_src", "widgets", "x"), "1");
    fs.symlinkSync(path.join(r, "fsr_src", "app_min"), path.join(r, "fsr_src", "app_min"));          // loop
    fs.symlinkSync(path.join(T, "nowhere"), path.join(r, "fsr_src", "gone"));                          // dangling
    const c = at(w.env, "create", "tl");
    expect(c.status).toBe(0);
    const fsr = path.join(T, "trees", "tl", "root", "fsr_src");
    expect(fs.lstatSync(path.join(fsr, "widgets")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(fsr, "widgets", "x"))).toBe(true);
    for (const n of ["app_min", "gone"]) expect(fs.existsSync(path.join(fsr, n)) || (() => { try { fs.lstatSync(path.join(fsr, n)); return true; } catch { return false; } })()).toBe(false);
    expect(c.stderr).toMatch(/app_min.*(missing|loop)/);
  });

  test("link refuses a link onto itself and leaves the real directory alone", () => {
    const d = path.join(T, "same"); fs.mkdirSync(path.join(d, "app_min"), { recursive: true }); fs.writeFileSync(path.join(d, "app_min", "k"), "keep");
    const r = at(ENV, "link", path.join(d, "app_min"), path.join(d, "app_min"));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/itself/);
    expect(fs.lstatSync(path.join(d, "app_min")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(d, "app_min", "k"), "utf8")).toBe("keep");
  });

  test("link refuses to replace a real directory with a symlink, and repoints an existing symlink", () => {
    const d = path.join(T, "repl"); fs.mkdirSync(path.join(d, "real"), { recursive: true }); fs.mkdirSync(path.join(d, "src1")); fs.mkdirSync(path.join(d, "src2"));
    const r = at(ENV, "link", path.join(d, "src1"), path.join(d, "real"));
    expect(r.status).not.toBe(0);
    expect(fs.lstatSync(path.join(d, "real")).isDirectory()).toBe(true);
    expect(at(ENV, "link", path.join(d, "src1"), path.join(d, "lnk")).status).toBe(0);
    expect(at(ENV, "link", path.join(d, "src2"), path.join(d, "lnk")).status).toBe(0);
    expect(fs.readlinkSync(path.join(d, "lnk"))).toBe(path.join(d, "src2"));
  });
});
