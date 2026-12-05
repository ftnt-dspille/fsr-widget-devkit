"use strict";
// make stable BOX=<alias>: the one-shot path. Wiring checks on stable.sh and its Makefile recipe; nothing touches a box.
// (The bump ship and the stamp re-proof moved out: bump.sh is a plain script, batch-ship proves and promotes.)
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPTS = path.join(__dirname, "..", "..", "scripts");
const STABLE = fs.readFileSync(path.join(SCRIPTS, "stable.sh"), "utf8");

describe("stable.sh wiring", () => {
  test("the preflight and the install read the install record from the SAME place: the connector checkout, never the temp tree", () => {
    // prefix assignments expand left to right: a DIST_STABLE default written after CONN_REPO="$SRC_CONN" resolved into the
    // temp tree, which has no record, so a resumable install read as same-version conflicts.
    const block = STABLE.slice(STABLE.indexOf("_cg="), STABLE.indexOf("five() {"));
    const probe = (extra) => spawnSync("bash", ["-c", `${extra}
CONN_REPO=/shared/conn SRC_ROOT=/tmp/t/root SRC_FW=/tmp/t/fw SRC_CONN=/tmp/t/conn BOX=81 BOX_ENV=/e
${block}
INSTALL_ENV env | grep '^DIST_STABLE='`], { encoding: "utf8", env: { PATH: process.env.PATH } }).stdout.trim();
    expect(probe("")).toBe("DIST_STABLE=/shared/conn/dist/stable");
    expect(probe("export DIST_STABLE=/custom/dist")).toBe("DIST_STABLE=/custom/dist");
  });

  test("run from a worktree or agent tree of the connector, the record dir is still the SHARED checkout's", () => {
    const fs = require("fs"), os = require("os"), path = require("path"), { execFileSync } = require("child_process");
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "recdir-")));
    const g = (...a) => execFileSync("git", ["-C", path.join(d, "shared"), ...a], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" } });
    fs.mkdirSync(path.join(d, "shared")); g("init", "-q", "-b", "main"); g("commit", "-q", "--allow-empty", "-m", "x"); g("worktree", "add", "-q", "--detach", path.join(d, "tree"));
    const block = STABLE.slice(STABLE.indexOf("_cg="), STABLE.indexOf("five() {"));
    const out = spawnSync("bash", ["-c", `CONN_REPO=${path.join(d, "tree")} SRC_ROOT=/t SRC_FW=/t SRC_CONN=/t BOX=81 BOX_ENV=/e\n${block}\nINSTALL_ENV env | grep '^DIST_STABLE='`], { encoding: "utf8", env: { PATH: process.env.PATH } }).stdout.trim();
    fs.rmSync(d, { recursive: true, force: true });
    expect(out).toBe(`DIST_STABLE=${path.join(d, "shared")}/dist/stable`);
  });

  test("ONE pass gathers release-check, the preflight and the guard before anything is built, and refuses with the complete list", () => {
    const g = STABLE.slice(STABLE.indexOf("gather() {"), STABLE.indexOf("blocked() {"));
    expect(g).toContain('"$RC_SH" verify');
    expect(g).toContain('stable_install.py" --preflight');
    expect(g).toContain("stable_guard.py");
    expect(g).toContain("--json");
    expect(STABLE.indexOf("stable_pass\n")).toBeLessThan(STABLE.indexOf('stable_install.py" ${ARGS'));
    expect(STABLE).toMatch(/Everything that blocks BOX=\$BOX, with the one command for each/);
  });

  test("a blocker names its fix: batch-ship (whose auto-bump step bumps) for a version conflict and for a head with no experimental-box proof; no hand bump", () => {
    expect(STABLE).not.toContain("scripts/bump.sh");
    expect(STABLE).toMatch(/Fix: make batch-ship BOX=<experimental alias>.*patch-bumps each package/);
    expect(STABLE).toContain("make batch-ship BOX=<experimental alias>");
  });

  test("the install record lives in the SHARED connector checkout, never in an agent tree's connector (a tree's record is lost with the tree)", () => {
    expect(STABLE).toMatch(/--git-common-dir/);
    expect(STABLE).toMatch(/RECORD_DIR="\$\{DIST_STABLE:-\$SHARED_CONN\/dist\/stable\}"/);
    expect(STABLE).not.toMatch(/RECORD_DIR="\$\{DIST_STABLE:-\$CONN_REPO\/dist\/stable\}"/);
  });

  test("it no longer bumps, re-proves or leases, and the recipe passes no BUMP", () => {
    expect(STABLE).not.toMatch(/stable_bump|stable_prove|\blease|box-lease|\bBUMP\b/);
    expect(fs.existsSync(path.join(SCRIPTS, "stable_bump.sh"))).toBe(false);
    expect(fs.existsSync(path.join(SCRIPTS, "stable_prove.sh"))).toBe(false);
    const env = { ...process.env }; delete env.MAKELEVEL; delete env.BUMP;
    const r = spawnSync("make", ["-n", "-C", path.join(SCRIPTS, ".."), "stable", "BOX=81"], { encoding: "utf8", env });
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/\bBUMP\b/);
  });
});
