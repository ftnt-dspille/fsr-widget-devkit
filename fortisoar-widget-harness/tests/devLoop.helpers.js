"use strict";
// The dev loop: make check, make integrate, make dev-ship, make batch-ship, scripts/bump.sh.
// ONE fixture world is built in beforeAll (five bare remotes with main and integration, an integration
// tree of clones, a stub box.sh/dev_push.sh/ship.sh/live-sanity.sh inside the fixture repos); beforeEach
// only resets refs and log files. Every script runs with an env built from a whitelist, never process.env.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

// Shared body of the devLoop suite, split into four shards (devLoop.integrate / devship / batch / batchWidgets
// .test.js) so jest runs them in parallel workers. defineDevLoop(groups) registers the describe blocks of those
// groups; each shard builds its own fixture world in its beforeAll. Not a test file itself. The body is left at
// its original indentation so the split reads as a move, not a rewrite.
module.exports = function defineDevLoop(groups) {
const want = (g) => groups.includes(g);
const ROOT = path.resolve(__dirname, "..", "..");
const NAMES = ["framework", "connector", "root", "agenticAssistant", "agenticAssistantMonitor"];
let T, GITENV, BASE = {}, TREE, TREEW;
const WREPO = "wdemo";   // a widget outside the five (the widgets-src repo a WIDGETS=<name> deploy names)
const WSUB = { "widget/info.json": '{\n  "name": "wdemo",\n  "version": "1.0.0"\n}\n',
  "widget/view.controller.js": 'angular.module("cybersponse").controller("wdemo100DevCtrl", function () { /* a */ });\n',
  "tests/ctrl.test.js": 'const CTRL_NAME = "wdemo100DevCtrl";\n' };
const rel = (n) => (n === "root" || n === "framework" || n === "connector" ? n : path.join("root", "widgets-src", n));
const remote = (n) => path.join(T, "remotes", `${n}.git`);
const seed = (n) => path.join(T, "seed", n);
const clone = (n) => path.join(TREE, rel(n));
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: GITENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir, f, body) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); };

function env(extra = {}) {   // whitelist: nothing from the caller's environment leaks in
  return { PATH: `${path.join(T, "bin")}:${process.env.PATH}`, HOME: T, TMPDIR: T, ...GITENV, FROM_TREE: "1",
    AGENT_TREES: path.join(T, "trees"), AGENT_TREE: TREE, CONN_REPO: clone("connector"), FSR_FRAMEWORK_REPO: clone("framework"),
    FSR_DEV_SHIP_DIR: path.join(T, "ds"), FSR_LIVE_SANITY_DIR: path.join(T, "sanity"), FSR_BATCH_DIR: path.join(T, "batch"),
    PROMOTE_FROM_TREE: "1", PROMOTE_SKIP_HOOKS_REFRESH: "1", NO_PUSH: "1", CALLS: path.join(T, "calls.log"), ...extra };
}
const run = (script, args = [], extra = {}, cwd = ROOT) => {
  const r = spawnSync("bash", [path.join(ROOT, "scripts", script), ...args], { cwd, env: env(extra), encoding: "utf8", timeout: 400000 });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
};
const calls = () => (fs.existsSync(path.join(T, "calls.log")) ? fs.readFileSync(path.join(T, "calls.log"), "utf8").split("\n").filter(Boolean) : []);
// advance a repo's remote integration by one commit (from the seed clone); returns the new head
function advance(n, f = "x.txt", from = BASE[n]) {
  git(seed(n), "checkout", "-q", "-B", `adv-${f}`, from); put(seed(n), f, `${f}\n`); git(seed(n), "add", f); git(seed(n), "commit", "-qm", `adv ${f}`);
  const sha = git(seed(n), "rev-parse", "HEAD"); git(seed(n), "push", "-qf", "origin", `${sha}:refs/heads/integration`); return sha;
}
const side = (n) => { git(seed(n), "checkout", "-q", "-B", "side", BASE[n]); put(seed(n), "side.txt", "s\n"); git(seed(n), "add", "side.txt"); git(seed(n), "commit", "-qm", "side"); const s = git(seed(n), "rev-parse", "HEAD"); git(seed(n), "push", "-qf", "origin", "side"); return s; };
const state = () => JSON.parse(fs.readFileSync(path.join(T, "ds", "box1.json"), "utf8"));
// the opt-in widget repo (batch-ship WIDGETS=): its remote has an integration branch and NO main yet
const WID = "soarx";
const WSRC = () => path.join(T, "wsrc");
const wclone = () => path.join(WSRC(), WID);
const wremote = () => path.join(T, "remotes", `${WID}.git`);
let WBASE;
function advanceWidget(from = WBASE) {
  git(wclone(), "checkout", "-q", "-B", "adv-w", from); put(wclone(), "w.txt", `${Date.now()}\n`); git(wclone(), "add", "w.txt"); git(wclone(), "commit", "-qm", "adv w");
  const sha = git(wclone(), "rev-parse", "HEAD"); git(wclone(), "push", "-qf", "origin", `${sha}:refs/heads/integration`); return sha;
}

beforeAll(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "devloop-")));
  fs.writeFileSync(path.join(T, "gitconfig"), "");
  GITENV = { GIT_CONFIG_GLOBAL: path.join(T, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_TERMINAL_PROMPT: "0" };
  TREE = path.join(T, "trees", "devship");
  fs.mkdirSync(path.join(T, "bin"), { recursive: true });
  fs.writeFileSync(path.join(T, "bin", "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const stubs = {
    connector: { "scripts/box.sh": '#!/usr/bin/env bash\ncase "$BOX" in stab) echo "BOX=stab is a STABLE box: it takes code only through make stable" >&2; exit 2;; silent) exit 0;; esac\necho "$BOX /dev/null"\n',
      "scripts/dev_push.sh": '#!/usr/bin/env bash\necho "dev_push BOX=$BOX FSR_SRC=$FSR_SRC sanity_skipped=${SKIP_LIVE_SANITY:-} reason=${SKIP_LIVE_SANITY_REASON:-} args=$*" >> "$CALLS"\n' },
    root: { "fortisoar-widget-harness/scripts/ship.sh": '#!/usr/bin/env bash\necho "ship $1" >> "$CALLS"\n',
      "scripts/live-sanity.sh": '#!/usr/bin/env bash\necho "sanity $BOX" >> "$CALLS"\necho "WIDGETS=$WIDGETS STAMPS=$LIVE_SANITY_STAMP_REPOS" >> "$CALLS.scope"\nIFS=: read -ra D <<< "$LIVE_SANITY_STAMP_REPOS"\nfor d in "${D[@]}"; do n=$(basename "$d"); s=$(git -C "$d" rev-parse HEAD); mkdir -p "$FSR_LIVE_SANITY_DIR/$n"\n echo "{\\"verdict\\":\\"${SANITY_VERDICT:-VERIFIED}\\",\\"dirty\\":false,\\"box\\":\\"$BOX\\",\\"sha\\":\\"$s\\"}" > "$FSR_LIVE_SANITY_DIR/$n/$s.json"; done\nexit 0\n' },
    framework: { "fsr_playbooks/x.py": "x = 1\n" },
  };
  for (const n of NAMES) {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote(n)], { env: GITENV });
    fs.mkdirSync(seed(n), { recursive: true });
    git(seed(n), "init", "-q", "-b", "main"); put(seed(n), "README.md", `${n}\n`);
    for (const [f, b] of Object.entries(stubs[n] || {})) put(seed(n), f, b);
    git(seed(n), "add", "-A"); git(seed(n), "update-index", "--chmod=+x", ...Object.keys(stubs[n] || {}).filter((f) => f.endsWith(".sh")));
    git(seed(n), "commit", "-qm", "base"); git(seed(n), "remote", "add", "origin", remote(n));
    git(seed(n), "push", "-q", "origin", "main", "main:integration"); BASE[n] = git(seed(n), "rev-parse", "HEAD");
  }
  for (const n of ["framework", "connector", "root", "agenticAssistant", "agenticAssistantMonitor"]) {   // root before its widgets
    fs.mkdirSync(path.dirname(clone(n)), { recursive: true });
    execFileSync("git", ["clone", "-q", remote(n), clone(n)], { env: GITENV });
  }
  fs.writeFileSync(path.join(TREE, "agent-tree.json"), "{}\n"); fs.writeFileSync(path.join(TREE, "agent-tree.env"), "export DEVLOOP_FIXTURE=1\n");
  // A widget that is none of the five: its own repo (version 1.0.0 on main and integration), and a tree for a
  // WIDGETS=<name> deploy that holds only root and that widget (agent_tree AT_REPOS), so nothing else is fetched.
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote(WREPO)], { env: GITENV });
  fs.mkdirSync(seed(WREPO), { recursive: true });
  git(seed(WREPO), "init", "-q", "-b", "main"); put(seed(WREPO), "README.md", `${WREPO}\n`);
  for (const [f, b] of Object.entries(WSUB)) put(seed(WREPO), f, b);
  git(seed(WREPO), "add", "-A"); git(seed(WREPO), "commit", "-qm", "base"); git(seed(WREPO), "remote", "add", "origin", remote(WREPO));
  git(seed(WREPO), "push", "-q", "origin", "main", "main:integration"); BASE[WREPO] = git(seed(WREPO), "rev-parse", "HEAD");
  TREEW = path.join(T, "trees", "devship-widgets");
  fs.mkdirSync(TREEW, { recursive: true });
  execFileSync("git", ["clone", "-q", remote("root"), path.join(TREEW, "root")], { env: GITENV });
  fs.mkdirSync(path.join(TREEW, "root", "widgets-src"), { recursive: true });
  execFileSync("git", ["clone", "-q", remote(WREPO), path.join(TREEW, "root", "widgets-src", WREPO)], { env: GITENV });
  fs.writeFileSync(path.join(TREEW, "agent-tree.json"), "{}\n"); fs.writeFileSync(path.join(TREEW, "agent-tree.env"), "export DEVLOOP_FIXTURE=1\n");
  // the widget repo: a remote with integration only, and a local clone of it (the batch's widgets-src entry)
  execFileSync("git", ["init", "-q", "--bare", wremote()], { env: GITENV });
  fs.mkdirSync(path.join(T, "seed", WID), { recursive: true });
  git(path.join(T, "seed", WID), "init", "-q", "-b", "feat/x"); put(path.join(T, "seed", WID), "README.md", "soarx\n");
  git(path.join(T, "seed", WID), "add", "-A"); git(path.join(T, "seed", WID), "commit", "-qm", "base");
  git(path.join(T, "seed", WID), "remote", "add", "origin", wremote()); git(path.join(T, "seed", WID), "push", "-q", "origin", "feat/x:refs/heads/integration");
  WBASE = git(path.join(T, "seed", WID), "rev-parse", "HEAD");
  fs.mkdirSync(WSRC(), { recursive: true });
  execFileSync("git", ["clone", "-q", wremote(), wclone()], { env: GITENV, stdio: "ignore" });
  git(wclone(), "checkout", "-q", "-B", "feat/x", "refs/remotes/origin/integration");
}, 120000);
afterAll(() => fs.rmSync(T, { recursive: true, force: true }));
beforeEach(() => {
  for (const d of ["ds", "sanity", "batch"]) fs.rmSync(path.join(T, d), { recursive: true, force: true });
  fs.rmSync(path.join(T, "calls.log"), { force: true });
  for (const n of NAMES) {   // remote integration and main, and the tree's local main, back to the base commit
    execFileSync("git", ["--git-dir", remote(n), "update-ref", "refs/heads/integration", BASE[n]], { env: GITENV });
    execFileSync("git", ["--git-dir", remote(n), "update-ref", "refs/heads/main", BASE[n]], { env: GITENV });
    git(clone(n), "update-ref", "refs/heads/main", BASE[n]);
  }
  execFileSync("git", ["--git-dir", remote(WREPO), "update-ref", "refs/heads/integration", BASE[WREPO]], { env: GITENV });
  execFileSync("git", ["--git-dir", remote(WREPO), "update-ref", "refs/heads/main", BASE[WREPO]], { env: GITENV });
  git(path.join(TREEW, "root", "widgets-src", WREPO), "update-ref", "refs/heads/main", BASE[WREPO]);
});

if (want("integrate")) describe("make integrate", () => {
  let feat;
  beforeEach(() => {   // a feature branch off main in a throwaway clone of connector
    feat = path.join(T, "feat"); fs.rmSync(feat, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", remote("connector"), feat], { env: GITENV });
    git(feat, "checkout", "-q", "-b", "feat/a"); put(feat, "a.txt", "a\n"); git(feat, "add", "a.txt"); git(feat, "commit", "-qm", "a");
  });
  const integrate = (extra = {}) => run("integrate.sh", [], { AGENT_TREE: "", ...extra }, feat);
  const remoteInt = () => execFileSync("git", ["--git-dir", remote("connector"), "rev-parse", "refs/heads/integration"], { env: GITENV, encoding: "utf8" }).trim();

  test("merges the branch into origin/integration and pushes it; running it again pushes nothing", () => {
    const r = integrate();
    expect(r.code).toBe(0);
    expect(execFileSync("git", ["--git-dir", remote("connector"), "merge-base", "--is-ancestor", git(feat, "rev-parse", "HEAD"), "refs/heads/integration"], { env: GITENV }).toString()).toBe("");
    const after = remoteInt();
    expect(after).not.toBe(BASE.connector);
    expect(git(feat, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/a");   // the checkout is never touched
    const again = integrate();
    expect(again.out).toMatch(/already in origin\/integration/);
    expect(remoteInt()).toBe(after);
  });
  test("a conflicting branch is refused with the fix, and integration is left as it was", () => {
    advance("connector", "a.txt");   // integration changes the same file differently
    const r = integrate();
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/conflicts with origin\/integration.*git merge origin\/integration/);
    expect(remoteInt()).not.toBe(BASE.connector);   // still the advanced head, not a half merge
    expect(git(feat, "log", "-1", "--format=%s")).toBe("a");
  });
  test("a lost race is fetched and retried, not forced", () => {
    const hook = path.join(remote("connector"), "hooks", "pre-receive");
    fs.writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${T}/raced" ]; then touch "${T}/raced"; echo "race lost" >&2; exit 1; fi\n`, { mode: 0o755 });
    try {
      const r = integrate();
      expect(r.out).toMatch(/lost a race or was refused; fetching and trying again/);
      expect(r.code).toBe(0);
      expect(remoteInt()).not.toBe(BASE.connector);
    } finally { fs.rmSync(hook, { force: true }); fs.rmSync(path.join(T, "raced"), { force: true }); }
  });
  test("refuses main, a detached HEAD and uncommitted changes, and says so when integration does not exist yet", () => {
    git(feat, "checkout", "-q", "main"); expect(integrate().out).toMatch(/is on main/);
    git(feat, "checkout", "-q", "--detach", "feat/a"); expect(integrate().out).toMatch(/detached HEAD/);
    git(feat, "checkout", "-q", "feat/a"); put(feat, "a.txt", "dirty\n"); expect(integrate().out).toMatch(/uncommitted changes/);
    git(feat, "checkout", "-q", "--", "a.txt");
    execFileSync("git", ["--git-dir", remote("connector"), "update-ref", "-d", "refs/heads/integration"], { env: GITENV });
    expect(integrate().out).toMatch(/no integration branch yet/);
  });
});

if (want("devship")) describe("make dev-ship", () => {
  const ship = (extra = {}) => run("dev_ship.sh", [], { BOX: "box1", ...extra });
  const lockGone = () => expect(fs.existsSync(path.join(T, "ds", "box1.lock"))).toBe(false);

  test("BOX is required, a stable box is refused, and neither leaves a lock or a deploy behind", () => {
    const none = run("dev_ship.sh"); expect(none.code).not.toBe(0); expect(none.out).toMatch(/BOX=<experimental alias> is required/);
    const stable = ship({ BOX: "stab" }); expect(stable.code).not.toBe(0); expect(stable.out).toMatch(/STABLE box/);
    expect(calls()).toEqual([]); expect(fs.existsSync(path.join(T, "ds", "stab.lock"))).toBe(false);
  });
  test("a box resolver that names no env file is refused before any deploy, not deployed with a default env", () => {
    const r = ship({ BOX: "silent" }); expect(r.code).not.toBe(0); expect(r.out).toMatch(/no env file/);
    expect(calls()).toEqual([]); expect(fs.existsSync(path.join(T, "ds", "silent.lock"))).toBe(false);
  });
  test("deploys the integration heads once (connector+framework, each widget), live sanity once, records the shas, frees the lock", () => {
    const heads = Object.fromEntries(NAMES.map((n) => [n, advance(n)]));
    const r = ship();
    expect(r.code).toBe(0);
    const c = calls();
    const pushes = c.filter((x) => /^dev_push/.test(x));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain(`dev_push BOX=box1 FSR_SRC=${clone("framework")} sanity_skipped=1 reason=`);
    // dev_push.sh refuses a skip with no reason, so the reason must be set
    expect(pushes[0]).toMatch(/reason=\S+/);
    expect(c.filter((x) => /^ship /.test(x)).sort()).toEqual(["ship agenticAssistant", "ship agenticAssistantMonitor"]);
    expect(c.filter((x) => /^sanity/.test(x))).toEqual(["sanity box1"]);
    expect(state()).toMatchObject({ box: "box1", ...heads });   // the sha-per-repo keys are the old format; meta only adds who and when
    expect(state().meta.connector).toMatchObject({ mode: "integration", by: "dev-ship", branch: "integration", dirty: false });
    expect(git(clone("connector"), "rev-parse", "HEAD")).toBe(heads.connector);   // the tree is at integration, detached
    lockGone();
  });
  test("a second deploy with nothing new deploys nothing; a newer integration deploys only the repos that moved", () => {
    for (const n of NAMES) advance(n);
    expect(ship().code).toBe(0);
    fs.rmSync(path.join(T, "calls.log"));
    expect(ship().out).toMatch(/already at integration/);
    expect(calls()).toEqual(["sanity box1"]);
    const moved = advance("agenticAssistant", "y.txt", state().agenticAssistant);
    fs.rmSync(path.join(T, "calls.log"));
    expect(ship().code).toBe(0);
    expect(calls()).toEqual(["ship agenticAssistant", "sanity box1"]);
    expect(state().agenticAssistant).toBe(moved);
  });
  test("REFUSES a deploy whose integration head does not contain the sha the box already runs, deploying nothing", () => {
    for (const n of NAMES) advance(n);
    expect(ship().code).toBe(0);
    const before = fs.readFileSync(path.join(T, "ds", "box1.json"), "utf8");
    const other = side("connector");   // the box runs work that integration never took in
    fs.writeFileSync(path.join(T, "ds", "box1.json"), JSON.stringify({ ...JSON.parse(before), connector: other }));
    fs.rmSync(path.join(T, "calls.log"));
    const r = ship();
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/connector: integration \(\w+\) does not contain \w+, which BOX=box1 already runs.*overwrite.*Merge origin\/integration/);
    expect(calls()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(T, "ds", "box1.json"), "utf8")).connector).toBe(other);   // the record is untouched
    lockGone();
  });
  test("a working-tree deploy by another agent that integration lacks is WARNED about by name, not refused; the deploy goes on and the record is rewritten", () => {
    for (const n of NAMES) advance(n);
    expect(ship().code).toBe(0);
    const other = side("connector");   // agent-a's working-tree deploy: a commit integration never took in, plus uncommitted files
    const rec = JSON.parse(fs.readFileSync(path.join(T, "ds", "box1.json"), "utf8"));
    rec.connector = other;
    rec.meta.connector = { mode: "worktree", by: "agent-a", branch: "feat/wip-a", dirty: true, head: other,
      parts: [{ sha: other, by: "agent-a", branch: "feat/wip-a", dirty: true, tree: "/x", kind: "worktree" }] };
    fs.writeFileSync(path.join(T, "ds", "box1.json"), JSON.stringify(rec));
    fs.rmSync(path.join(T, "calls.log"));
    const r = ship();
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/WARNING: connector: BOX=box1 runs a working-tree deploy by agent-a \(branch feat\/wip-a, with uncommitted changes\) that is NOT in integration.*replaces that work in progress.*Continuing/);
    expect(calls().filter((x) => /^dev_push/.test(x))).toHaveLength(1);   // it went on to deploy
    const after = state();
    expect(after.connector).toBe(git(clone("connector"), "rev-parse", "HEAD"));
    expect(after.meta.connector.mode).toBe("integration");   // the record now says integration runs there
    lockGone();
  });
  test("run from main, it loads box_record.sh from that main commit, not from a caller checkout that predates it", () => {
    const old = path.join(T, "oldhome");
    fs.rmSync(old, { recursive: true, force: true }); fs.mkdirSync(path.join(old, "scripts"), { recursive: true });
    for (const f of ["run_from_main.sh", "agent_tree.sh"]) fs.copyFileSync(path.join(ROOT, "scripts", f), path.join(old, "scripts", f));
    git(old, "init", "-q", "-b", "main"); git(old, "add", "-A"); git(old, "commit", "-qm", "old: no box_record.sh");
    const oldSha = git(old, "rev-parse", "HEAD");
    fs.copyFileSync(path.join(ROOT, "scripts", "box_record.sh"), path.join(old, "scripts", "box_record.sh"));
    git(old, "add", "-A"); git(old, "commit", "-qm", "main: has box_record.sh");
    const mainSha = git(old, "rev-parse", "HEAD");
    git(old, "checkout", "-q", oldSha);   // the caller's checkout predates the helper
    advance("connector");
    const r = ship({ FSR_TOOL_HOME: old, RUN_FROM_MAIN_SHA: mainSha });
    expect(r.out).not.toMatch(/box_record\.sh: No such file|could not read the per-box record/);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(old, "scripts", "box_record.sh"))).toBe(false);
    lockGone();
  });
  test("run by an older run_from_main.sh (no RUN_FROM_MAIN_SHA) from a checkout that predates box_record.sh, it takes the helper from main", () => {
    const old = path.join(T, "oldhome2"), rem = path.join(T, "remotes", "oldhome2.git");
    for (const d of [old, rem]) fs.rmSync(d, { recursive: true, force: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", rem], { env: GITENV });
    fs.mkdirSync(path.join(old, "scripts"), { recursive: true });
    for (const f of ["run_from_main.sh", "agent_tree.sh"]) fs.copyFileSync(path.join(ROOT, "scripts", f), path.join(old, "scripts", f));
    git(old, "init", "-q", "-b", "main"); git(old, "remote", "add", "origin", rem); git(old, "add", "-A"); git(old, "commit", "-qm", "old");
    const oldSha = git(old, "rev-parse", "HEAD");
    fs.copyFileSync(path.join(ROOT, "scripts", "box_record.sh"), path.join(old, "scripts", "box_record.sh"));
    git(old, "add", "-A"); git(old, "commit", "-qm", "main has the helper"); git(old, "push", "-q", "-u", "origin", "main");
    git(old, "checkout", "-q", oldSha);
    advance("connector");
    const r = ship({ FSR_TOOL_HOME: old });
    expect(r.out).not.toMatch(/box_record\.sh: No such file|could not read the per-box record/);
    expect(r.code).toBe(0);
    lockGone();
  });
  test("a held lock refuses at once and names the holder; a lock left by a dead process is taken over", () => {
    fs.mkdirSync(path.join(T, "ds", "box1.lock"), { recursive: true });
    fs.writeFileSync(path.join(T, "ds", "box1.lock", "pid"), `${process.pid}\n`);
    fs.writeFileSync(path.join(T, "ds", "box1.lock", "since"), "12:00:00\n");
    const t0 = Date.now(); const held = ship();
    expect(held.code).not.toBe(0); expect(held.out).toMatch(new RegExp(`another dev-ship to BOX=box1 is running \\(pid ${process.pid}, since 12:00:00\\)`));
    expect(Date.now() - t0).toBeLessThan(15000);   // no waiting
    expect(calls()).toEqual([]);
    fs.writeFileSync(path.join(T, "ds", "box1.lock", "pid"), "999999\n");
    for (const n of NAMES) advance(n);
    expect(ship().code).toBe(0); lockGone();
  });
});

if (want("devship")) describe("make dev-ship WIDGETS=<name>: one widget from any widgets-src repo, nothing else fetched or deployed", () => {
  const wship = (extra = {}) => run("dev_ship.sh", [], { BOX: "box1", WIDGETS: WREPO, AGENT_TREE: TREEW, DEV_SHIP_WIDGET_TREE: "devship-widgets", ...extra });
  const wroot = () => path.join(TREEW, "root", "widgets-src", WREPO);
  const rint = (ref = "refs/heads/integration") => rgitW(ref);
  const rgitW = (ref) => execFileSync("git", ["--git-dir", remote(WREPO), "rev-parse", ref], { env: GITENV, encoding: "utf8" }).trim();
  const rversion = (ref = "refs/heads/integration") => JSON.parse(execFileSync("git", ["--git-dir", remote(WREPO), "show", `${ref}:widget/info.json`], { env: GITENV, encoding: "utf8" })).version;

  test("installs the widget at its integration head alone: the box is told only about it, the version is bumped because main has the same one, live sanity runs once", () => {
    const head = advance(WREPO, "widget/redesign.js");   // same version as main, different packaged content
    const r = wship();
    expect(r.code).toBe(0);
    expect(calls()).toEqual(["ship wdemo", "sanity box1"]);   // no connector, framework, root or agentic widget was deployed
    expect(rversion()).toBe("1.0.1");                         // the bump is a commit on integration, through the widget CLI
    expect(git(wroot(), "log", "-1", "--format=%s")).toBe("Bump to 1.0.1");
    expect(rgitW("refs/heads/main")).toBe(BASE[WREPO]);        // main is never moved by a deploy
    expect(state().wdemo).toBe(rint());
    expect(state().wdemo).not.toBe(head);
    expect(state().meta.wdemo).toMatchObject({ mode: "integration", version: "1.0.1" });
    expect(git(wroot(), "rev-parse", "HEAD")).toBe(rint());
    expect(fs.existsSync(path.join(T, "ds", "box1.lock"))).toBe(false);
  });
  test("a second feature after that deploy is bumped again (the box runs 1.0.1); an unchanged integration head deploys nothing", () => {
    advance(WREPO, "widget/redesign.js");
    expect(wship().code).toBe(0);                             // 1.0.1 on the box
    expect(wship().out).toMatch(/wdemo is already at integration/);
    expect(calls().filter((x) => /^ship/.test(x))).toHaveLength(1);
    fs.rmSync(path.join(T, "calls.log"));
    git(seed(WREPO), "fetch", "-q", "origin");   // the bump commit was made in the deploy tree: the seed needs it
    advance(WREPO, "widget/second.js", state().wdemo);         // on top of the bump commit, as integration would be
    expect(wship().code).toBe(0);
    expect(rversion()).toBe("1.0.2");
    expect(calls()).toEqual(["ship wdemo", "sanity box1"]);
    expect(state().wdemo).toBe(rint());
    expect(state().meta.wdemo.version).toBe("1.0.2");
  });
  test("refuses a deploy whose integration head does not contain the sha the box runs, deploying nothing", () => {
    expect(wship().code).toBe(0);
    const other = side(WREPO);   // what the box runs and integration never took in
    const rec = JSON.parse(fs.readFileSync(path.join(T, "ds", "box1.json"), "utf8")); rec.wdemo = other;
    fs.writeFileSync(path.join(T, "ds", "box1.json"), JSON.stringify(rec));
    fs.rmSync(path.join(T, "calls.log"));
    advance(WREPO, "widget/third.js");
    const r = wship();
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/wdemo: integration \(\w+\) does not contain \w+, which BOX=box1 already runs.*overwrite/);
    expect(calls()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(T, "ds", "box1.json"), "utf8")).wdemo).toBe(other);
  });
  test("an unreachable repo that is not being deployed is never fetched: the widget deploys", () => {
    const gone = remote("agenticAssistant"), moved = `${gone}.away`;
    fs.renameSync(gone, moved);
    try {
      advance(WREPO, "widget/redesign.js");
      const r = wship();
      expect(r.out).not.toMatch(/agenticAssistant/);
      expect(r.code).toBe(0);
    } finally { fs.renameSync(moved, gone); }
  });
  test("names that are not a widget repo are refused before anything is built, deployed or locked", () => {
    for (const bad of ["root", "connector", "../x", "a b"]) {
      const r = wship({ WIDGETS: bad });
      expect(r.code).not.toBe(0);
      expect(calls()).toEqual([]);
    }
    expect(fs.existsSync(path.join(T, "ds", "box1.lock"))).toBe(false);
  });
});

// The one fact the Makefile cannot give: dev-ship is bash 4+ code. Run by macOS /bin/bash (3.2) it must say so, not die
// in `source <(...)` with "command not found". Needs a bash 3 to exist (macOS); a machine whose /bin/bash is 4+ NOT RUN here.
if (want("integrate")) describe("make dev-ship runs under bash 4+ only", () => {
  const old = fs.existsSync("/bin/bash") && Number(execFileSync("/bin/bash", ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).trim()) < 4;
  (old ? test : test.skip)("/bin/bash 3 stops dev_ship.sh with the PATH hint, before loading anything", () => {
    const r = spawnSync("/bin/bash", [path.join(ROOT, "scripts", "dev_ship.sh")], { cwd: ROOT, env: env({ BOX: "box1" }), encoding: "utf8", timeout: 60000 });
    const out = `${r.stdout || ""}${r.stderr || ""}`;
    expect(r.status).not.toBe(0);
    expect(out).toMatch(/needs bash 4\+/);
    expect(out).not.toMatch(/command not found/);
    expect(calls()).toEqual([]);
  });
});

if (want("batch")) describe("make batch-ship", () => {
  const batch = (extra = {}) => run("batch_ship.sh", [], { BOX: "box1", ...extra });
  const mainHeads = () => NAMES.map((n) => git(clone(n), "rev-parse", "refs/heads/main"));

  test("refuses when integration moved since the deploy or a head has no clean VERIFIED stamp from that box; nothing is promoted", () => {
    const heads = Object.fromEntries(NAMES.map((n) => [n, advance(n)]));
    expect(run("dev_ship.sh", [], { BOX: "box1" }).code).toBe(0);
    advance("framework", "z.txt", heads.framework);
    const moved = batch({ DRY_RUN: "1" }); expect(moved.code).not.toBe(0); expect(moved.out).toMatch(/framework: integration is \w+ but box1 runs \w+/);
    execFileSync("git", ["--git-dir", remote("framework"), "update-ref", "refs/heads/integration", heads.framework], { env: GITENV });   // back to the deployed head
    fs.writeFileSync(path.join(T, "sanity", "root", `${heads.root}.json`), JSON.stringify({ verdict: "PARTIAL", dirty: false, box: "box1" }));
    const partial = batch({ DRY_RUN: "1" }); expect(partial.code).not.toBe(0); expect(partial.out).toMatch(/root: the live-sanity stamp .* is not a clean VERIFIED one from box1 \(verdict PARTIAL/);
    expect(mainHeads()).toEqual(NAMES.map((n) => BASE[n]));
    expect(fs.existsSync(path.join(T, "batch", "stamp.json"))).toBe(false);
  });
  test("main moved past integration with a clean merge: batch-ship merges main into integration itself, deploys that head, and promotes", () => {
    for (const n of NAMES) advance(n);
    // main moves in framework (a different file, so the merge is clean)
    git(seed("framework"), "checkout", "-q", "-B", "mv", BASE.framework); put(seed("framework"), "main-only.txt", "m\n");
    git(seed("framework"), "add", "main-only.txt"); git(seed("framework"), "commit", "-qm", "main moves");
    const newMain = git(seed("framework"), "rev-parse", "HEAD"); git(seed("framework"), "push", "-q", "origin", `${newMain}:refs/heads/main`);
    const r = batch({ PATH: `${path.join(T, "bin")}:${process.env.PATH}` });
    expect(r.out).toMatch(/step 0: framework: merged \w+\/main into integration/);
    expect(r.out).toMatch(/done: integration is on main in all five repos/);
    expect(r.code).toBe(0);
    const merged = git(clone("framework"), "rev-parse", "refs/heads/main");
    expect(git(clone("framework"), "merge-base", "--is-ancestor", newMain, merged) === "" ).toBe(true);
    expect(git(clone("framework"), "show", `${merged}:main-only.txt`)).toBe("m");
  });
  test("main moved past integration with a real conflict: batch-ship stops, names the repo, deploys and promotes nothing", () => {
    advance("framework", "same.txt");
    git(seed("framework"), "checkout", "-q", "-B", "mv2", BASE.framework); put(seed("framework"), "same.txt", "different\n");
    git(seed("framework"), "add", "same.txt"); git(seed("framework"), "commit", "-qm", "conflicting main");
    git(seed("framework"), "push", "-q", "origin", "HEAD:refs/heads/main");
    const r = batch({ PATH: `${path.join(T, "bin")}:${process.env.PATH}` });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/framework: integration does not contain main .* does not merge into it cleanly/);
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(T, "batch", "stamp.json"))).toBe(false);
  });
  test("deploys, writes ONE batch stamp naming all five heads, then promotes integration to main in every repo, framework first", () => {
    const heads = Object.fromEntries(NAMES.map((n) => [n, advance(n)]));
    const r = batch({ PATH: `${path.join(T, "bin")}:${process.env.PATH}` });
    expect(r.out).toMatch(/done: integration is on main in all five repos/);
    expect(r.code).toBe(0);
    const stamp = JSON.parse(fs.readFileSync(path.join(T, "batch", "stamp.json"), "utf8"));
    expect(stamp).toMatchObject({ box: "box1", verdict: "VERIFIED" });
    expect(stamp.heads).toEqual(["framework", "connector", "agenticAssistant", "agenticAssistantMonitor", "root"].map((n) => heads[n]));
    expect(mainHeads()).toEqual(NAMES.map((n) => heads[n]));
  });
});

if (want("batchWidgets")) describe("make batch-ship WIDGETS=", () => {
  const batch = (extra = {}) => run("batch_ship.sh", [], { BOX: "box1", BATCH_WIDGETS_SRC: WSRC(), ...extra });
  beforeEach(() => {   // the widget repo: integration back to its base, no main anywhere, no local main
    execFileSync("git", ["--git-dir", wremote(), "update-ref", "refs/heads/integration", WBASE], { env: GITENV });
    execFileSync("git", ["--git-dir", wremote(), "update-ref", "-d", "refs/heads/main"], { env: GITENV, stdio: "ignore" });
    git(wclone(), "fetch", "-q", "--prune", "origin");
    git(wclone(), "update-ref", "-d", "refs/heads/main");
    git(wclone(), "update-ref", "refs/heads/feat/x", WBASE);
  });
  const wmain = () => { try { return git(wremote(), "rev-parse", "refs/heads/main"); } catch { return ""; } };

  test("a name that is a role, or not a widget repo, is refused before anything is deployed", () => {
    const role = batch({ BATCH_WIDGETS: "root", DRY_RUN: "1" });
    expect(role.code).not.toBe(0); expect(role.out).toMatch(/'root' is a role/);
    const none = batch({ BATCH_WIDGETS: "nosuchwidget", DRY_RUN: "1" });
    expect(none.code).not.toBe(0); expect(none.out).toMatch(/no widget repo nosuchwidget/);
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(T, "ds", "box1.json"))).toBe(false);
  });

  test("dev-ship deploys the widget's integration head with the roles: ship, recorded per key, and live-stamped", () => {
    for (const n of NAMES) advance(n);
    const wHead = advanceWidget();
    const r = run("dev_ship.sh", [], { BOX: "box1", BATCH_EXTRA_WIDGETS: WID, BATCH_WIDGETS_SRC: WSRC() });
    expect(r.code).toBe(0);
    expect(calls()).toEqual(expect.arrayContaining([`ship ${WID}`]));
    expect(state()[WID]).toBe(wHead);
    expect(fs.existsSync(path.join(T, "sanity", WID, `${wHead}.json`))).toBe(true);
    expect(fs.existsSync(path.join(T, "trees", "devship", "root", "widgets-src", WID, ".git"))).toBe(true);
    // the next deploy with nothing new for the widget does not ship it again
    fs.writeFileSync(path.join(T, "calls.log"), "");
    expect(run("dev_ship.sh", [], { BOX: "box1", BATCH_EXTRA_WIDGETS: WID, BATCH_WIDGETS_SRC: WSRC() }).code).toBe(0);
    expect(calls()).not.toContain(`ship ${WID}`);
  });

  test("a batch deploys only its changed roles: an unchanged framework is never dev-patched onto the box", () => {
    for (const n of NAMES) advance(n);
    advanceWidget();
    fs.writeFileSync(path.join(T, "calls.log"), "");
    const r = run("dev_ship.sh", [], { BOX: "box1", BATCH_EXTRA_WIDGETS: WID, BATCH_CHANGED_ROLES: "root", BATCH_WIDGETS_SRC: WSRC() });
    expect(r.code).toBe(0);
    expect(calls().filter((c) => c.startsWith("dev_push"))).toEqual([]);
    expect(calls()).not.toContain("ship agenticAssistant");
    expect(calls()).not.toContain("ship agenticAssistantMonitor");
    expect(calls()).toContain(`ship ${WID}`);
  });

  test("a batch that changes only the connector pushes the connector alone: framework untouched", () => {
    for (const n of NAMES) advance(n);
    advanceWidget();
    fs.writeFileSync(path.join(T, "calls.log"), "");
    const r = run("dev_ship.sh", [], { BOX: "box1", BATCH_EXTRA_WIDGETS: WID, BATCH_CHANGED_ROLES: "conn", BATCH_WIDGETS_SRC: WSRC() });
    expect(r.code).toBe(0);
    const pushes = calls().filter((c) => c.startsWith("dev_push"));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatch(/args=--connector-only/);
    expect(calls()).not.toContain("ship agenticAssistantMonitor");
  });

  test("a widget-only batch is live-checked for its widgets only: no assistant scope, no assistant stamps", () => {
    for (const n of NAMES) advance(n);
    advanceWidget();
    fs.rmSync(path.join(T, "calls.log.scope"), { force: true });
    const r = run("dev_ship.sh", [], { BOX: "box1", BATCH_EXTRA_WIDGETS: WID, BATCH_CHANGED_ROLES: "root", BATCH_WIDGETS_SRC: WSRC() });
    expect(r.code).toBe(0);
    const scope = fs.readFileSync(path.join(T, "calls.log.scope"), "utf8");
    expect(scope).toMatch(new RegExp(`^WIDGETS=${WID} STAMPS=`));
    expect(scope).not.toMatch(/agenticAssistant/);
    expect(scope).toMatch(new RegExp(`widgets-src/${WID}`));
    expect(scope).not.toMatch(/connector|framework/);
  });

  test("a batch that changes an assistant-side repo keeps the assistant scope, so the chat turn is owed", () => {
    for (const n of NAMES) advance(n);
    advanceWidget();
    fs.rmSync(path.join(T, "calls.log.scope"), { force: true });
    const r = run("dev_ship.sh", [], { BOX: "box1", BATCH_EXTRA_WIDGETS: WID, BATCH_CHANGED_ROLES: "conn", BATCH_WIDGETS_SRC: WSRC() });
    expect(r.code).toBe(0);
    const scope = fs.readFileSync(path.join(T, "calls.log.scope"), "utf8");
    expect(scope).toMatch(new RegExp(`^WIDGETS=agenticAssistant,agenticAssistantMonitor,${WID} `));
    // the assistant widget did not change in this batch: it is checked (in scope) but not stamped, deployed or recorded
    expect(scope).not.toMatch(/widgets-src\/agenticAssistant:/);
    expect(scope).not.toMatch(/widgets-src\/agenticAssistantMonitor/);
  });

  test("a widget head whose live-sanity stamp is not VERIFIED refuses the batch, naming it; nothing is promoted", () => {
    for (const n of NAMES) advance(n);
    const wHead = advanceWidget();
    expect(run("dev_ship.sh", [], { BOX: "box1", BATCH_EXTRA_WIDGETS: WID, BATCH_WIDGETS_SRC: WSRC() }).code).toBe(0);
    fs.writeFileSync(path.join(T, "sanity", WID, `${wHead}.json`), JSON.stringify({ verdict: "PARTIAL", dirty: false, box: "box1" }));
    const r = batch({ BATCH_WIDGETS: WID, DRY_RUN: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(new RegExp(`${WID}: the live-sanity stamp for ${wHead.slice(0, 9)} is not a clean VERIFIED one`));
    expect(wmain()).toBe("");
  });

  test("ONLY=root promotes only root; framework, conn and agenticAssistant(+Monitor) integration and main are untouched", () => {
    const heads = Object.fromEntries(NAMES.map((n) => [n, advance(n)]));   // every role is ahead of main
    const remoteRef = (n, ref) => execFileSync("git", ["--git-dir", remote(n), "rev-parse", ref], { env: GITENV, encoding: "utf8" }).trim();
    const r = batch({ PATH: `${path.join(T, "bin")}:${process.env.PATH}`, ONLY: "root" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/not promoted: framework, conn, agenticAssistant, agenticAssistantMonitor \(excluded by ONLY\)/);
    expect(r.out).toMatch(/done: promoted root \(ONLY=root\)/);
    // promoted: root (NO_PUSH=1 in this fixture: promote moves the local main, which is what mainHeads() reads)
    expect(git(clone("root"), "rev-parse", "refs/heads/main")).toBe(heads.root);
    // untouched: every excluded role keeps its base main and its advanced integration, unpromoted and unmerged
    for (const n of NAMES.filter((x) => x !== "root")) {
      expect(git(clone(n), "rev-parse", "refs/heads/main")).toBe(BASE[n]);
      expect(remoteRef(n, "refs/heads/integration")).toBe(heads[n]);
    }
    // no deploy of an excluded role; the stamp names only the batch's heads
    expect(calls().filter((c) => c.startsWith("dev_push"))).toEqual([]);
    expect(calls()).not.toContain("ship agenticAssistant");
    const stamp = JSON.parse(fs.readFileSync(path.join(T, "batch", "stamp.json"), "utf8"));
    expect(stamp.heads).toEqual([heads.root]);
  });
  test("ONLY names something that is not a role: refused before anything is deployed", () => {
    const r = batch({ ONLY: "rooot", DRY_RUN: "1" });
    expect(r.code).not.toBe(0); expect(r.out).toMatch(/ONLY: 'rooot' is not a role/);
    expect(calls()).toEqual([]);
  });

  test("a widget whose integration head has no .github/required-checks is refused at the CI step: no first main is created", () => {
    for (const n of NAMES) advance(n);
    advanceWidget();
    const r = batch({ BATCH_WIDGETS: WID });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(new RegExp(`${WID}: integration \\w+ has no .github/required-checks`));
    expect(wmain()).toBe("");
    expect(fs.existsSync(path.join(T, "batch", "stamp.json"))).toBe(false);
  });
});

if (want("integrate")) describe("make check and bump.sh", () => {
  let repo, home;
  const check = (extra = {}) => run("check.sh", [], { AGENT_TREE: "", FSR_TOOL_HOME: home, CHECK_MAKE: path.join(T, "bin", "fakemake"), ...extra }, repo);
  beforeEach(() => {
    home = path.join(T, "checkhome", "home"); fs.mkdirSync(home, { recursive: true });
    repo = path.join(T, "checkrepo"); fs.rmSync(repo, { recursive: true, force: true });
    const rem = path.join(T, "remotes", "checkroot.git"); fs.rmSync(rem, { recursive: true, force: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", rem], { env: GITENV });
    fs.mkdirSync(repo, { recursive: true }); git(repo, "init", "-q", "-b", "main"); git(repo, "remote", "add", "origin", rem);
    put(repo, "fortisoar-widget-harness/package.json", "{}\n");
    put(repo, "fortisoar-widget-harness/tests/foo.test.js", "// covers foo.sh\n"); put(repo, "scripts/foo.sh", "echo 1\n"); put(repo, "scripts/orphan.sh", "echo 1\n");
    put(repo, "fortisoar-widget-harness/tests/live/bar.live.test.js", "// reads docs/BAR_PLAN.md\n"); put(repo, "fortisoar-widget-harness/docs/BAR_PLAN.md", "plan 1\n");
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "base2"); git(repo, "push", "-q", "-u", "origin", "main");
    git(repo, "checkout", "-q", "-b", "feat/c");
    fs.writeFileSync(path.join(T, "bin", "fakemake"), `#!/bin/sh\necho "make $*" >> "$CALLS"\nexit \${FAKE_RC:-0}\n`, { mode: 0o755 });
  });

  test("a diff a jest file maps to runs exactly that file; green only when nothing was left out", () => {
    put(repo, "scripts/foo.sh", "echo 2\n");
    const r = check();
    expect(calls()).toEqual([expect.stringMatching(/^make -C .* test-docker TESTS=foo\.test\.js$/)]);
    expect(r.code).toBe(0); expect(r.out).toMatch(/check: green/);
  });
  test("a diff no test maps to is NOT RUN (exit 0, never green), and a failing test is FAILED with exit 1", () => {
    put(repo, "scripts/orphan.sh", "echo 2\n");
    const r = check();
    expect(r.code).toBe(0); expect(r.out).toMatch(/NOT RUN: .*no jest file maps to this diff/); expect(r.out).not.toMatch(/check: green/);
    put(repo, "scripts/foo.sh", "echo 3\n");
    const f = check({ FAKE_RC: "1" });
    expect(f.code).toBe(1); expect(f.out).toMatch(/check: FAILED:\n\s+- .*jest: foo\.test\.js/);
  });
  test("a diff that maps only to a live-only test (tests/live, the container jest ignores it) is NOT RUN (live), never FAILED, and no jest is started for it", () => {
    put(repo, "fortisoar-widget-harness/docs/BAR_PLAN.md", "plan 2\n");
    const r = check({ FAKE_RC: "1" });   // a jest start would fail loudly
    expect(calls()).toEqual([]);
    expect(r.code).toBe(0); expect(r.out).not.toMatch(/FAILED/);
    expect(r.out).toMatch(/NOT RUN: .*live-only.*bar\.live\.test\.js/); expect(r.out).not.toMatch(/check: green/);
    // a mixed diff still runs the runnable file and lists the live one as not run
    put(repo, "scripts/foo.sh", "echo 2\n");
    const m = check();
    expect(calls()).toEqual([expect.stringMatching(/test-docker TESTS=foo\.test\.js$/)]);
    expect(m.code).toBe(0); expect(m.out).toMatch(/NOT RUN: .*bar\.live\.test\.js/); expect(m.out).not.toMatch(/check: green/);
  });
  test("a connector diff runs pytest and the tool sweep against FRAMEWORK MAIN (as CI's required leg), never the PyPI pin", () => {
    const conn = path.join(T, "checkconn"); fs.rmSync(conn, { recursive: true, force: true });
    const rem = path.join(T, "remotes", "checkconn.git"); fs.rmSync(rem, { recursive: true, force: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", rem], { env: GITENV });
    fs.mkdirSync(conn, { recursive: true }); git(conn, "init", "-q", "-b", "main"); git(conn, "remote", "add", "origin", rem);
    put(conn, "connector-fsr-agentic-assistant/tests/test_x.py", "def test_x():\n    pass\n");
    put(conn, "scripts/changed_tests.sh", "#!/usr/bin/env bash\ngrep 'tests/test_.*py$' || true\n");
    git(conn, "add", "-A"); git(conn, "commit", "-qm", "base"); git(conn, "push", "-q", "-u", "origin", "main");
    git(conn, "checkout", "-q", "-b", "feat/c"); put(conn, "connector-fsr-agentic-assistant/tests/test_x.py", "def test_x():\n    assert 1\n");
    fs.mkdirSync(path.join(home, "scripts"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "scripts", "repo_paths.sh"), path.join(home, "scripts", "repo_paths.sh"));
    fs.writeFileSync(path.join(home, "scripts", "devloop_docker_py.sh"),
      '#!/usr/bin/env bash\nfw=""; [ -n "${DEVLOOP_FRAMEWORK_DIR:-}" ] && fw=$(git -C "$DEVLOOP_FRAMEWORK_DIR" rev-parse HEAD 2>/dev/null)\necho "py $1 run=${DEVLOOP_RUN:-pytest} fw=$fw" >> "$CALLS"\n', { mode: 0o755 });
    const r = run("check.sh", [], { AGENT_TREE: "", FSR_TOOL_HOME: home, FSR_FRAMEWORK_REPO: clone("framework") }, conn);
    const py = calls().filter((x) => /^py connector/.test(x));
    expect(py).toEqual([`py connector run=pytest fw=${BASE.framework}`, `py connector run=tool-sweep fw=${BASE.framework}`]);
    expect(r.code).toBe(0);
  });
  test("bump.sh makes one version-only commit: info.json version and a release-notes entry", () => {
    const c = path.join(T, "bumpconn"); fs.rmSync(c, { recursive: true, force: true }); fs.mkdirSync(c, { recursive: true });
    git(c, "init", "-q", "-b", "main"); put(c, "connector-fsr-agentic-assistant/info.json", '{\n  "name": "x",\n  "version": "1.2.3"\n}\n');
    put(c, "connector-fsr-agentic-assistant/release_notes.md", "# Release notes\n");
    put(c, "scripts/preflight_version.py", "def apply_bump(cur, level):\n    a, b, p = map(int, cur.split('.'))\n    return f'{a}.{b}.{p + 1}'\n");
    git(c, "add", "-A"); git(c, "commit", "-qm", "base");
    const r = run("bump.sh", [c, "patch"]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(c, "connector-fsr-agentic-assistant/info.json"), "utf8")).toBe('{\n  "name": "x",\n  "version": "1.2.4"\n}\n');
    expect(fs.readFileSync(path.join(c, "connector-fsr-agentic-assistant/release_notes.md"), "utf8")).toMatch(/## 1\.2\.4\n/);
    expect(git(c, "log", "-1", "--format=%s")).toBe("Bump to 1.2.4");
    expect(run("bump.sh", [c, "huge"]).code).toBe(2);
  });
});
};
