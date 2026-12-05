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
    const block = STABLE.slice(STABLE.indexOf("RECORD_DIR="), STABLE.indexOf("five() {"));
    const probe = (extra) => spawnSync("bash", ["-c", `${extra}
CONN_REPO=/shared/conn SRC_ROOT=/tmp/t/root SRC_FW=/tmp/t/fw SRC_CONN=/tmp/t/conn BOX=81 BOX_ENV=/e
${block}
INSTALL_ENV env | grep '^DIST_STABLE='`], { encoding: "utf8", env: { PATH: process.env.PATH } }).stdout.trim();
    expect(probe("")).toBe("DIST_STABLE=/shared/conn/dist/stable");
    expect(probe("export DIST_STABLE=/custom/dist")).toBe("DIST_STABLE=/custom/dist");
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

  test("it no longer bumps, re-proves or leases, and the recipe passes no BUMP", () => {
    expect(STABLE).not.toMatch(/stable_bump|stable_prove|\blease|box-lease|\bBUMP\b/);
    expect(fs.existsSync(path.join(SCRIPTS, "stable_bump.sh"))).toBe(false);
    expect(fs.existsSync(path.join(SCRIPTS, "stable_prove.sh"))).toBe(false);
    const env = { ...process.env }; delete env.MAKELEVEL; delete env.BUMP;
    const r = spawnSync("make", ["-n", "-C", path.join(SCRIPTS, ".."), "stable", "BOX=81"], { encoding: "utf8", env });
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/\bBUMP\b/);
  });
});
