"use strict";
// Root scripts that use bash 4+ features (mapfile, declare -A, source <(...), ${!arr[@]} on an
// associative array) must stop at once under macOS /bin/bash 3.2, with one clear message, and never
// mis-run silently ("br_init: command not found"). They all source scripts/require_bash4.sh before
// their first bash-4 construct. The real 3.2 bash is not available on every machine, so the old
// version is simulated with the helper's RB4_ASSUME_MAJOR seam.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..", "..");
const SCRIPTS = path.join(REPO, "scripts");
const HELPER = path.join(SCRIPTS, "require_bash4.sh");
const SOURCE_LINE = /^\. "\$\{RB4_HELPER:-\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/require_bash4\.sh\}"/;
const BASH4 = /\bmapfile\b|\breadarray\b|\bdeclare -[a-zA-Z]*A\b|source <\(|\. <\(|\$\{!\w+\[@\]\}|\blocal -n\b|\bwait -n\b/;

const env = (extra = {}) => {
  const base = { ...process.env };
  for (const k of ["RB4_HELPER", "RB4_ASSUME_MAJOR", "CLAUDECODE", "CONFIRM_DEPLOY"]) delete base[k];
  return { ...base, ...extra };
};

// The entry points: every root script whose code (not its comments) uses a bash-4 construct.
const ENTRY = fs.readdirSync(SCRIPTS)
  .filter((f) => f.endsWith(".sh") && f !== "require_bash4.sh")
  .filter((f) => fs.readFileSync(path.join(SCRIPTS, f), "utf8").split("\n")
    .some((l) => !/^\s*#/.test(l) && BASH4.test(l)))
  .sort();

describe("the shared helper", () => {
  test("is there", () => {
    expect(fs.existsSync(HELPER)).toBe(true);
  });

  test("refuses an old bash with one clear message naming how to get a bash 4+", () => {
    const r = spawnSync("bash", ["-c", `. "${HELPER}"; echo REACHED`], { encoding: "utf8", env: env({ RB4_ASSUME_MAJOR: "3" }) });
    expect(r.status).toBe(2);
    expect(r.stdout).not.toMatch(/REACHED/);
    expect(r.stderr).toMatch(/needs bash 4\+, but the bash running it is/);
    expect(r.stderr).toMatch(/brew install bash/);
    expect(r.stderr).toMatch(/PATH/);
  });

  test("lets a bash 4+ through silently", () => {
    const r = spawnSync("bash", ["-c", `. "${HELPER}"; echo REACHED`], { encoding: "utf8", env: env({ RB4_ASSUME_MAJOR: "5" }) });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/REACHED/);
    expect(r.stderr).toBe("");
  });
});

describe("wrappers that run a script from a temp copy hand it the helper", () => {
  // A script run from a temp copy has BASH_SOURCE in /tmp, so its scripts/ neighbour is not there.
  // Each such wrapper must export RB4_HELPER (the helper from the same commit). Found by promote:
  // promote_main.sh ran hooks_central.sh from a temp copy and failed to find require_bash4.sh.
  test.each(["run_from_main.sh", "promote_main.sh"])("%s exports RB4_HELPER", (f) => {
    expect(fs.readFileSync(path.join(SCRIPTS, f), "utf8")).toMatch(/RB4_HELPER=/);
  });
});

describe("the entry points", () => {
  test("the scan finds the known bash-4 scripts (so the per-script tests cannot pass on an empty list)", () => {
    for (const f of ["dev_ship.sh", "box_record.sh", "check.sh", "batch_ship.sh", "integrate.sh", "agent_tree.sh", "stable.sh", "soar-add-theme.sh"]) {
      expect(ENTRY).toContain(f);
    }
  });

  test.each(ENTRY)("%s sources the helper before its first bash-4 construct", (f) => {
    const lines = fs.readFileSync(path.join(SCRIPTS, f), "utf8").split("\n");
    const src = lines.findIndex((l) => SOURCE_LINE.test(l));
    const first = lines.findIndex((l) => !/^\s*#/.test(l) && BASH4.test(l));
    expect(src).toBeGreaterThanOrEqual(0);
    expect(src).toBeLessThan(first);
  });

  test.each(ENTRY)("%s stops at once under an old bash, before doing anything", (f) => {
    const r = spawnSync("bash", [path.join(SCRIPTS, f)], {
      cwd: REPO, encoding: "utf8", timeout: 30000,
      env: env({ RB4_ASSUME_MAJOR: "3", BOX: "", WIDGET: "" }),
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/needs bash 4\+, but the bash running it is/);
    expect(r.stderr).not.toMatch(/command not found/);
    expect(r.stdout).toBe("");
  });
});
