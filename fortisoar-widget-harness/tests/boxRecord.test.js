"use strict";
// scripts/box_record.sh: the additive rule for working-tree deploys to a shared box. A deploy must contain
// what the per-box record says is already running there. ONE fixture repo (a bare remote with main and
// integration, a shared clone, each "agent" a worktree of it) is built in beforeAll; every test makes its
// own branches and a fresh record dir. The helper runs under an env built from a whitelist, never process.env.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, spawn, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
let T, GITENV, SHARED, n = 0;
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: GITENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir, f, body) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); };
const stateFile = () => path.join(T, "ds", "box1.json");
const record = () => JSON.parse(fs.readFileSync(stateFile(), "utf8"));

// An agent: its own worktree on its own branch off main, like an agent tree.
function agent(name) {
  const dir = path.join(T, "agents", `${name}-${++n}`);
  git(SHARED, "worktree", "add", "-q", "-b", `feat/${name}-${n}`, dir, "main");
  return { dir, name, branch: `feat/${name}-${n}` };
}
const commit = (a, f, body, msg = f) => { put(a.dir, f, body); git(a.dir, "add", f); git(a.dir, "commit", "-qm", msg); };

// What a deploy does, as one bash run: prepare, show what the deployed tree holds, record. FILES are read from
// the tree the deploy would copy; nothing else is deployed by the test.
function deploy(a, { files = [], extra = {}, commitIt = true } = {}) {
  const script = `set -u
source "${ROOT}/scripts/box_record.sh"
br_init box1 || exit 3
br_lock_take 5 || exit 4
trap br_cleanup EXIT
br_prepare connector "${a.dir}" || exit 1
echo "OWN_TREE=$([[ "$BR_TREE" == "${a.dir}" ]] && echo yes || echo no)"
for f in ${files.join(" ") || "-"}; do [ -f "$BR_TREE/$f" ] && echo "HAS $f=$(cat "$BR_TREE/$f")"; done
${commitIt ? 'br_commit connector "' + a.dir + '"' : ":"}
`;
  const env = { PATH: process.env.PATH, HOME: T, TMPDIR: T, ...GITENV, FSR_DEV_SHIP_DIR: path.join(T, "ds"), BR_BY: a.name, BR_LOCK_WAIT: "5", ...extra };
  const r = spawnSync("bash", ["-c", script], { env, encoding: "utf8", cwd: a.dir, timeout: 60000 });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

beforeAll(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "boxrec-")));
  fs.writeFileSync(path.join(T, "gitconfig"), "");
  GITENV = { GIT_CONFIG_GLOBAL: path.join(T, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_TERMINAL_PROMPT: "0" };
  const remote = path.join(T, "remote.git"); SHARED = path.join(T, "shared");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env: GITENV });
  fs.mkdirSync(SHARED); git(SHARED, "init", "-q", "-b", "main");
  put(SHARED, "README.md", "base\n"); put(SHARED, "shared.txt", "one\ntwo\nthree\n"); git(SHARED, "add", "-A"); git(SHARED, "commit", "-qm", "base");
  git(SHARED, "remote", "add", "origin", remote); git(SHARED, "push", "-q", "origin", "main", "main:integration");
  git(SHARED, "fetch", "-q", "origin"); git(SHARED, "branch", "-q", "--set-upstream-to=origin/main", "main");
}, 60000);
afterAll(() => fs.rmSync(T, { recursive: true, force: true }));
beforeEach(() => fs.rmSync(path.join(T, "ds"), { recursive: true, force: true }));

describe("a working-tree deploy contains what the box already runs", () => {
  test("another agent's commit is merged in: the deployed tree holds both, and the deployer's own tree is untouched", () => {
    const a = agent("a"), b = agent("b");
    commit(a, "a.txt", "from a\n"); expect(deploy(a, { files: ["a.txt"] }).code).toBe(0);
    commit(b, "b.txt", "from b\n");
    const headB = git(b.dir, "rev-parse", "HEAD");
    const r = deploy(b, { files: ["a.txt", "b.txt"] });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/OWN_TREE=no/);                                   // a merged temporary copy was deployed
    expect(r.out).toMatch(/HAS a.txt=from a/); expect(r.out).toMatch(/HAS b.txt=from b/);   // BOTH are in it
    expect(r.out).toMatch(/merging it into a temporary copy/);
    expect(git(b.dir, "rev-parse", "HEAD")).toBe(headB);                    // branch not moved
    expect(fs.existsSync(path.join(b.dir, "a.txt"))).toBe(false);           // working tree not changed
    expect(git(b.dir, "status", "--porcelain")).toBe("");
    expect(git(b.dir, "stash", "list")).toBe("");
    const rec = record();
    expect(git(SHARED, "merge-base", "--is-ancestor", git(a.dir, "rev-parse", "HEAD"), rec.connector)).toBe("");   // the record's sha contains A and B
    expect(git(SHARED, "merge-base", "--is-ancestor", headB, rec.connector)).toBe("");
    expect(rec.meta.connector).toMatchObject({ mode: "worktree", by: "b", branch: b.branch, dirty: false });
    expect(rec.meta.connector.parts.map((p) => p.by).sort()).toEqual(["a", "b"]);
    expect(git(SHARED, "worktree", "list")).not.toMatch(/wt-connector/);    // the temporary tree is gone
  });

  test("a conflict with the other agent's deploy stops the deploy: files and branch are named, nothing is deployed or recorded", () => {
    const a = agent("a"), b = agent("b");
    commit(a, "shared.txt", "one\nA\nthree\n"); expect(deploy(a).code).toBe(0);
    const before = fs.readFileSync(stateFile(), "utf8");
    commit(b, "shared.txt", "one\nB\nthree\n");
    const r = deploy(b, { files: ["shared.txt"] });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/your tree conflicts with a on feat\/a-\d+ .*already on BOX=box1, in: shared\.txt/);
    expect(r.out).toMatch(/Nothing was deployed/);
    expect(r.out).not.toMatch(/HAS /);                                      // br_prepare stopped before the tree was offered
    expect(fs.readFileSync(stateFile(), "utf8")).toBe(before);              // the record is untouched
    expect(fs.existsSync(path.join(T, "ds", "box1.lock"))).toBe(false);     // the lock is freed
    expect(git(b.dir, "status", "--porcelain")).toBe("");
  });

  test("uncommitted and untracked changes are deployed with it; the deployer's tree, index and branch are left exactly as they were", () => {
    const a = agent("a"), b = agent("b");
    commit(a, "a.txt", "from a\n"); expect(deploy(a).code).toBe(0);
    put(b.dir, "shared.txt", "one\ntwo\nthree\nWIP\n");                     // tracked, modified, unstaged
    put(b.dir, "staged.txt", "staged\n"); git(b.dir, "add", "staged.txt");  // staged
    put(b.dir, "new/untracked.txt", "untracked\n");                         // untracked
    const status = git(b.dir, "status", "--porcelain"), headB = git(b.dir, "rev-parse", "HEAD"), idx = git(b.dir, "ls-files", "-s");
    const r = deploy(b, { files: ["a.txt", "shared.txt", "staged.txt", "new/untracked.txt"] });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/HAS a.txt=from a/);
    expect(r.out).toMatch(/HAS shared.txt=one\ntwo\nthree\nWIP/);
    expect(r.out).toMatch(/HAS staged.txt=staged/); expect(r.out).toMatch(/HAS new\/untracked.txt=untracked/);
    expect(git(b.dir, "status", "--porcelain")).toBe(status);
    expect(git(b.dir, "rev-parse", "HEAD")).toBe(headB);
    expect(git(b.dir, "ls-files", "-s")).toBe(idx);                         // the index is as it was
    expect(git(b.dir, "stash", "list")).toBe("");
    expect(record().meta.connector.dirty).toBe(true);
  });

  test("the box's work in progress by someone else is carried by the next deployer too, uncommitted files included", () => {
    const a = agent("a"), b = agent("b"), c = agent("c");
    put(a.dir, "wip-a.txt", "a wip\n"); expect(deploy(a).code).toBe(0);     // A deploys only uncommitted work
    commit(b, "b.txt", "from b\n"); expect(deploy(b, { files: ["wip-a.txt"] }).out).toMatch(/HAS wip-a.txt=a wip/);
    commit(c, "c.txt", "from c\n");
    const r = deploy(c, { files: ["wip-a.txt", "b.txt", "c.txt"] });
    expect(r.out).toMatch(/HAS wip-a.txt=a wip/); expect(r.out).toMatch(/HAS b.txt=from b/); expect(r.out).toMatch(/HAS c.txt=from c/);
    expect(record().meta.connector.parts.map((p) => p.by).sort()).toEqual(["a", "b", "c"]);
  });

  test("your own earlier deploy is replaced, not merged: redeploying edited files never conflicts with yourself", () => {
    const a = agent("a");
    put(a.dir, "shared.txt", "one\nfirst\nthree\n"); expect(deploy(a).code).toBe(0);
    put(a.dir, "shared.txt", "one\nsecond\nthree\n");
    const r = deploy(a, { files: ["shared.txt"] });
    expect(r.code).toBe(0); expect(r.out).toMatch(/OWN_TREE=yes/); expect(r.out).toMatch(/HAS shared.txt=one\nsecond/);
  });

  test("with no record, or a record this tree already contains, the deployer's own tree is deployed as it is", () => {
    const a = agent("a");
    expect(deploy(a).out).toMatch(/OWN_TREE=yes/);
    const b = agent("b"); git(b.dir, "merge", "-q", "--no-edit", a.branch);   // b already contains a's deploy
    expect(deploy(b).out).toMatch(/OWN_TREE=yes/);
  });

  test("the record keeps the old format: box and one sha per repo at the top level", () => {
    const a = agent("a"); commit(a, "a.txt", "x\n"); deploy(a);
    expect(record()).toMatchObject({ box: "box1", connector: git(a.dir, "rev-parse", "HEAD") });
  });
});

describe("the shared deploy lock", () => {
  test("a held lock is waited for, then refused naming the holder; a dead holder's lock is taken over; a holder's own children pass", () => {
    const a = agent("a");
    // The holder is a live process that is NOT an ancestor of the deploy (an ancestor holder is a parent: see below).
    const holder = spawn("sleep", ["120"], { stdio: "ignore", detached: true }); holder.unref();
    try {
      fs.mkdirSync(path.join(T, "ds", "box1.lock"), { recursive: true });
      fs.writeFileSync(path.join(T, "ds", "box1.lock", "pid"), `${holder.pid}\n`);
      fs.writeFileSync(path.join(T, "ds", "box1.lock", "since"), "12:00:00\n"); fs.writeFileSync(path.join(T, "ds", "box1.lock", "by"), "dev-ship\n");
      const held = deploy(a, { extra: { BR_LOCK_WAIT: "2" } });
      expect(held.code).toBe(4); expect(held.out).toMatch(new RegExp(`holds the lock \\(pid ${holder.pid}, dev-ship, since 12:00:00\\)`));
      expect(deploy(a, { extra: { BR_LOCK_HELD_BOX: "box1" } }).code).toBe(0);   // dev-ship passes the lock down to its children
    } finally { try { process.kill(holder.pid); } catch (e) { /* gone */ } }
    fs.rmSync(path.join(T, "ds", "box1.lock"), { recursive: true, force: true }); fs.mkdirSync(path.join(T, "ds", "box1.lock"));
    fs.writeFileSync(path.join(T, "ds", "box1.lock", "pid"), "999999\n");
    expect(deploy(a).code).toBe(0);
  });

  test("an old dev-ship (pid file only, nothing exported) that holds the lock does not deadlock its own child: the child sees its parent holds it, passes, and leaves the lock for the parent", () => {
    // The parent is a bash that mkdirs the lock and writes ITS pid, like dev-ship before BR_LOCK_HELD_BOX existed,
    // then runs the child deploy step (a grandchild bash, as dev-ship -> dev_push.sh is).
    const lock = path.join(T, "ds", "box1.lock");
    const script = `set -u
mkdir -p "${T}/ds"; mkdir "${lock}"; echo $$ > "${lock}/pid"; date +%H:%M:%S > "${lock}/since"
bash -c 'source "${ROOT}/scripts/box_record.sh"; br_init box1 || exit 3; br_lock_take 3 || exit 4; echo CHILD_PASSED; br_cleanup'; echo "child rc=$?"
[ -d "${lock}" ] && echo LOCK_STILL_HELD_BY_PARENT
rm -rf "${lock}"`;
    const env = { PATH: process.env.PATH, HOME: T, TMPDIR: T, ...GITENV, FSR_DEV_SHIP_DIR: path.join(T, "ds") };
    const t0 = Date.now();
    const r = spawnSync("bash", ["-c", script], { env, encoding: "utf8", timeout: 30000 });
    const out = `${r.stdout || ""}${r.stderr || ""}`;
    expect(out).toMatch(/CHILD_PASSED/); expect(out).toMatch(/child rc=0/); expect(out).toMatch(/LOCK_STILL_HELD_BY_PARENT/);
    expect(Date.now() - t0).toBeLessThan(2500);   // never waited on its own parent
  });
});
