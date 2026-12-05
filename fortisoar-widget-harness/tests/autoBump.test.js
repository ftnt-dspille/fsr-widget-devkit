"use strict";
// batch-ship's step 0 (scripts/auto_bump.py): a stable package whose packaged content changed under a version that
// was already used for other content gets a patch bump on origin/integration, through the official bump paths,
// so nobody bumps by hand before `make stable`. One fixture world (five bare remotes with main and integration,
// an agent tree of clones); each test resets the refs. Scripts run with an env built from a whitelist.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const NAMES = ["framework", "connector", "root", "agenticAssistant", "agenticAssistantMonitor"];
const WIDGETS = ["agenticAssistant", "agenticAssistantMonitor"];
const CSUB = "connector-fsr-agentic-assistant";
let T, GITENV, BASE = {}, TREE;
const rel = (n) => (["root", "framework", "connector"].includes(n) ? n : path.join("root", "widgets-src", n));
const remote = (n) => path.join(T, "remotes", `${n}.git`);
const seed = (n) => path.join(T, "seed", n);
const clone = (n) => path.join(TREE, rel(n));
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: GITENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir, f, body) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); };
const rgit = (n, ...a) => execFileSync("git", ["--git-dir", remote(n), ...a], { env: GITENV, encoding: "utf8" }).trim();
const show = (n, ref, f) => rgit(n, "show", `${ref}:${f}`);
const infoOf = (n, ref) => JSON.parse(show(n, ref, n === "connector" ? `${CSUB}/info.json` : "widget/info.json"));
const env = (extra = {}) => ({ PATH: process.env.PATH, HOME: T, TMPDIR: T, ...GITENV, AGENT_TREE: TREE, CONN_REPO: clone("connector"),
  FSR_FRAMEWORK_REPO: clone("framework"), DIST_STABLE: path.join(T, "dist"), HARNESS_URL: "http://127.0.0.1:9", FROM_TREE: "1", ...extra });
const run = (extra = {}, args = []) => {
  const r = spawnSync("python3", [path.join(ROOT, "scripts", "auto_bump.py"), ...args], { cwd: ROOT, env: env({ FSR_TOOL_HOME: ROOT, ...extra }), encoding: "utf8", timeout: 120000 });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
};
// change a repo's packaged content on integration only (a feature merged in), returning the new head
function change(n, f, body) {
  git(seed(n), "checkout", "-q", "-B", `chg-${n}`, BASE[n]);
  put(seed(n), f, body); git(seed(n), "add", "-A"); git(seed(n), "commit", "-qm", `change ${f}`);
  const sha = git(seed(n), "rev-parse", "HEAD"); git(seed(n), "push", "-qf", "origin", `${sha}:refs/heads/integration`); return sha;
}
const pkgFile = (n) => (n === "connector" ? `${CSUB}/code.py` : "widget/view.controller.js");
const heads = (n) => ({ main: rgit(n, "rev-parse", "refs/heads/main"), integ: rgit(n, "rev-parse", "refs/heads/integration") });

beforeAll(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "autobump-")));
  fs.writeFileSync(path.join(T, "gitconfig"), "");
  GITENV = { GIT_CONFIG_GLOBAL: path.join(T, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_TERMINAL_PROMPT: "0" };
  TREE = path.join(T, "trees", "t");
  const files = {
    connector: { [`${CSUB}/info.json`]: '{\n  "name": "fsr-agentic-assistant",\n  "version": "0.6.1"\n}\n', [`${CSUB}/release_notes.md`]: "# Release notes\n",
      [`${CSUB}/code.py`]: "v = 1\n", "scripts/preflight_version.py": "def apply_bump(cur, level):\n    a, b, p = map(int, cur.split('.'))\n    return f'{a}.{b}.{p + 1}'\n" },
    framework: { "fsr_playbooks/x.py": "x = 1\n" },
  };
  for (const w of WIDGETS) files[w] = {
    "widget/info.json": `{\n  "name": "${w}",\n  "version": "1.0.0"\n}\n`,
    "widget/view.controller.js": `angular.module("cybersponse").controller("${w}100DevCtrl", function () { /* a */ });\n`,
    "tests/ctrl.test.js": `const CTRL_NAME = "${w}100DevCtrl";\n` };
  for (const n of NAMES) {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote(n)], { env: GITENV });
    fs.mkdirSync(seed(n), { recursive: true }); git(seed(n), "init", "-q", "-b", "main"); put(seed(n), "README.md", `${n}\n`);
    for (const [f, b] of Object.entries(files[n] || {})) put(seed(n), f, b);
    git(seed(n), "add", "-A"); git(seed(n), "commit", "-qm", "base"); git(seed(n), "remote", "add", "origin", remote(n));
    git(seed(n), "push", "-q", "origin", "main", "main:integration"); BASE[n] = git(seed(n), "rev-parse", "HEAD");
  }
  for (const n of NAMES) { fs.mkdirSync(path.dirname(clone(n)), { recursive: true }); execFileSync("git", ["clone", "-q", remote(n), clone(n)], { env: GITENV }); }
  fs.writeFileSync(path.join(TREE, "agent-tree.json"), "{}\n"); fs.writeFileSync(path.join(TREE, "agent-tree.env"), "");
}, 120000);
afterAll(() => fs.rmSync(T, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(path.join(T, "dist"), { recursive: true, force: true }); fs.mkdirSync(path.join(T, "dist"));
  for (const n of NAMES) for (const b of ["main", "integration"]) rgit(n, "update-ref", `refs/heads/${b}`, BASE[n]);
});

describe("auto-bump", () => {
  test("a built widget CLI is available (the widget bump is the official path)", () => {
    expect(fs.existsSync(path.join(ROOT, "fortisoar-widget-harness", "scripts", "widget.js"))).toBe(true);
  });

  test("the connector: content changed under the same version -> one 'Bump to' commit through bump.sh on integration, main untouched", () => {
    const h = change("connector", pkgFile("connector"), "v = 2\n");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/conn: 0\.6\.1 needs a patch bump \(main has 0\.6\.1 with different packaged content/);
    expect(infoOf("connector", "integration").version).toBe("0.6.2");
    expect(show("connector", "integration", `${CSUB}/release_notes.md`)).toMatch(/## 0\.6\.2\n/);
    expect(rgit("connector", "log", "-1", "--format=%s", "integration")).toBe("Bump to 0.6.2");
    expect(rgit("connector", "rev-parse", "integration~1")).toBe(h);            // exactly one commit on top of the feature
    expect(heads("connector").main).toBe(BASE.connector);                       // main moves only through promote
    expect(show("connector", "integration", pkgFile("connector"))).toBe("v = 2");
  });

  test("a widget: bumped through the widget CLI with no harness server (info.json, controller names, the tests naming them), tree-safe", () => {
    const w = "agenticAssistant";
    change(w, "widget/view.controller.js", `angular.module("cybersponse").controller("${w}100DevCtrl", function () { /* b */ });\n`);
    const r = run();   // HARNESS_URL points at a closed port: a server-based bump would fail
    expect(r.code).toBe(0);
    expect(infoOf(w, "integration").version).toBe("1.0.1");
    expect(show(w, "integration", "widget/view.controller.js")).toContain(`${w}101DevCtrl`);
    expect(show(w, "integration", "tests/ctrl.test.js")).toContain(`${w}101DevCtrl`);
    expect(rgit(w, "log", "-1", "--format=%s", "integration")).toBe("Bump to 1.0.1");
    expect(heads(w).main).toBe(BASE[w]);
    expect(infoOf("agenticAssistantMonitor", "integration").version).toBe("1.0.0");   // an unchanged package is left alone
    expect(git(clone(w), "status", "--porcelain")).toBe("");                          // the shared checkout was never touched
    expect(git(clone(w), "worktree", "list").split("\n")).toHaveLength(1);            // and the temp worktrees are gone
  });

  test("nothing changed, or already bumped: no commit, and a second run is a no-op", () => {
    const before = heads("connector").integ;
    expect(run().code).toBe(0);
    expect(heads("connector").integ).toBe(before);
    change("connector", pkgFile("connector"), "v = 3\n");
    expect(run().code).toBe(0);
    const once = heads("connector").integ;
    const second = run();
    expect(second.out).toMatch(/conn: 0\.6\.2 needs no bump/);
    expect(heads("connector").integ).toBe(once);
  });

  test("a new feature after a bump (same bumped version, drifted content) bumps again", () => {
    change("connector", pkgFile("connector"), "v = 4\n");
    expect(run().code).toBe(0);
    expect(infoOf("connector", "integration").version).toBe("0.6.2");
    git(seed("connector"), "fetch", "-q", "origin"); git(seed("connector"), "checkout", "-q", "-B", "more", "origin/integration");
    put(seed("connector"), pkgFile("connector"), "v = 5\n"); git(seed("connector"), "add", "-A"); git(seed("connector"), "commit", "-qm", "more");
    git(seed("connector"), "push", "-q", "origin", "more:refs/heads/integration");
    const r = run();
    expect(r.out).toMatch(/0\.6\.2 was introduced with different packaged content/);
    expect(infoOf("connector", "integration").version).toBe("0.6.3");
  });

  test("a main that already drifted from its own version (promoted with no bump) is fixed even though integration equals main", () => {
    const sha = change("connector", pkgFile("connector"), "v = 6\n");
    rgit("connector", "update-ref", "refs/heads/main", sha);
    const r = run();
    expect(r.code).toBe(0);
    expect(infoOf("connector", "integration").version).toBe("0.6.2");
  });

  test("an install record on any stable box: same version with other content bumps; the same content does not", () => {
    const tree = rgit("connector", "rev-parse", `main:${CSUB}`);
    fs.writeFileSync(path.join(T, "dist", "installed-box9.json"), JSON.stringify({ status: "installed", heads: {},
      artifacts: { "fsr-agentic-assistant": { version: "0.6.1", content: `${tree}+fw0.1.0` } } }));
    expect(run().out).toMatch(/conn: 0\.6\.1 needs no bump/);
    expect(infoOf("connector", "integration").version).toBe("0.6.1");
    fs.writeFileSync(path.join(T, "dist", "installed-box9.json"), JSON.stringify({ status: "installed", heads: {},
      artifacts: { "fsr-agentic-assistant": { version: "0.6.1", content: `${"0".repeat(40)}+fw0.1.0` } } }));
    const r = run();
    expect(r.out).toMatch(/box box9 was last installed with 0\.6\.1 at other content/);
    expect(infoOf("connector", "integration").version).toBe("0.6.2");
  });

  test("the connector bundles the framework wheel: a framework head that moved bumps the connector even with the connector tree unchanged", () => {
    change("framework", "fsr_playbooks/x.py", "x = 2\n");
    const r = run();
    expect(r.out).toMatch(/conn: 0\.6\.1 needs a patch bump \(main has 0\.6\.1 with another framework head/);
    expect(infoOf("connector", "integration").version).toBe("0.6.2");
  });

  test("FORCE_BUMP names a package no record explains; DRY RUN reports and changes nothing", () => {
    const dry = run({ FORCE_BUMP: "agenticAssistantMonitor" }, ["--dry-run"]);
    expect(dry.out).toMatch(/agenticAssistantMonitor: 1\.0\.0 needs a patch bump \(FORCE_BUMP\)[\s\S]*DRY RUN/);
    expect(infoOf("agenticAssistantMonitor", "integration").version).toBe("1.0.0");
    expect(run({ FORCE_BUMP: "agenticAssistantMonitor" }).code).toBe(0);
    expect(infoOf("agenticAssistantMonitor", "integration").version).toBe("1.0.1");
  });

  test("batch-ship runs it as step 0b (after main is synced in), before the dev-ship, and DRY_RUN=1 only reports", () => {
    const src = fs.readFileSync(path.join(ROOT, "scripts", "batch_ship.sh"), "utf8");
    expect(src.indexOf("step 0b")).toBeGreaterThan(-1);
    expect(src.indexOf("step 0b:")).toBeLessThan(src.indexOf("step 1:"));
    expect(src.indexOf("step 0:")).toBeLessThan(src.indexOf("step 0b:"));   // main is synced into integration first
    expect(src).toMatch(/auto_bump\.py.*\$\{DRY_RUN:\+--dry-run\}/s);
    change("connector", pkgFile("connector"), "v = 7\n");
    const r = spawnSync("bash", [path.join(ROOT, "scripts", "batch_ship.sh")], { cwd: ROOT, encoding: "utf8", timeout: 120000,
      env: env({ BOX: "box1", DRY_RUN: "1", FSR_TOOL_HOME: ROOT, FSR_DEV_SHIP_DIR: path.join(T, "ds"), FSR_LIVE_SANITY_DIR: path.join(T, "sanity"), FSR_BATCH_DIR: path.join(T, "batch") }) });
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toMatch(/step 0b: bump every stable package/);
    expect(out).toMatch(/0\.6\.1 needs a patch bump[\s\S]*DRY RUN, not bumped/);
    expect(infoOf("connector", "integration").version).toBe("0.6.1");
  });
});
