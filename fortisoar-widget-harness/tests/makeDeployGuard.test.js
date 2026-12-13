"use strict";
// The Makefile half of the effect-level guards (TESTING.md, "Guardrails").
// Protected deploy targets must run deploy-guard before anything else. That is
// checked with `make -n`, which prints the plan and runs nothing (a $(MAKE) line
// recurses under -n but the sub-make prints too). The refusal itself is checked by
// running deploy-guard alone, which has no other recipe, so no deploy can start.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
// Each `make -n` here recurses through several sub-makes; on a machine with slow process spawns the 60 s default is too
// tight. MAKE_SPAWN_TIMEOUT_MS raises it (the assertions stay exactly as strict).
const SPAWN_TIMEOUT_MS = Number(process.env.MAKE_SPAWN_TIMEOUT_MS) || 60000;

const REPO = path.resolve(__dirname, "..", "..");
// The GitHub/PyPI release path -- the user's to run. Box-only dev deploys
// (dev-ship, batch-ship) are agent-allowed and are asserted separately below.
const PROTECTED = ["release"];
// Box deploys that publish nothing: the agent's (owner: only publishing a release is off limits).
// ship-verify is one: lint, unit, e2e, deploy to BOX=<experimental> via ship.sh, live sweep. It makes
// no GitHub release, so it must not carry the release gate.
const AGENT_DEPLOYS = ["dev-ship", "batch-ship", "ship-verify"];
// Every target that drives a jest or Playwright run. Keep in step with the
// "Effect-level guards" block at the top of the Makefile.
const RUNNERS = [
  "test-unit", "test-e2e-headed", "test-e2e-spec", "turn-hermetic", "test-mcp-surface-live",
  "test-live-sweep", "test-matrix-live", "test-matrix-local",
  "test-designer-stage-live", "widget-inspect", "introspect", "introspect-soar",
];
const GUARD_LINE = /^if \[ -n "\$CLAUDECODE" \] && \[ "\$CONFIRM_DEPLOY" != 1 \]/;
const GUARD_MSG = /publishing a release is the user's to run; a human can override with CONFIRM_DEPLOY=1/;

function make(args, env = {}) {
  const base = { ...process.env };
  for (const k of ["CLAUDECODE", "CONFIRM_DEPLOY", "VIA_MAKE"]) delete base[k];
  const r = spawnSync("make", args, { cwd: REPO, env: { ...base, ...env }, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

describe.each(PROTECTED)("make %s", (target) => {
  test("runs deploy-guard before any other step under CLAUDECODE", () => {
    const r = make(["-n", target, "WIDGET=x"], { CLAUDECODE: "1" });
    expect(r.code).toBe(0);
    const first = r.out.split("\n").find((l) => l.trim() !== "");
    expect(first).toMatch(GUARD_LINE);
  });

  test("the same plan with CONFIRM_DEPLOY=1 is not refused", () => {
    const r = make(["-n", target, "WIDGET=x", "CONFIRM_DEPLOY=1"], { CLAUDECODE: "1" });
    expect(r.code).toBe(0);
  });
});

describe.each(AGENT_DEPLOYS)("make %s (a box deploy)", (target) => {
  test("does not run deploy-guard under CLAUDECODE", () => {
    const r = make(["-n", target, "BOX=x"], { CLAUDECODE: "1" });
    expect(r.code).toBe(0);
    expect(r.out.split("\n").some((l) => GUARD_LINE.test(l))).toBe(false);
  });
});

describe("deploy-guard (run for real: it has no other recipe)", () => {
  test("refuses under CLAUDECODE without CONFIRM_DEPLOY, exit 2, one-line reason", () => {
    const r = make(["deploy-guard"], { CLAUDECODE: "1" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/deploy-guard: publishing a release is the user's to run/);
    expect(r.out.trim().split("\n").filter((l) => GUARD_MSG.test(l))).toHaveLength(1);
  });

  test("CONFIRM_DEPLOY=1 lets it through", () => {
    const r = make(["deploy-guard", "CONFIRM_DEPLOY=1"], { CLAUDECODE: "1" });
    expect(r.code).toBe(0);
  });

  test("a human shell (no CLAUDECODE) is never refused", () => {
    const r = make(["deploy-guard"]);
    expect(r.code).toBe(0);
  });
});

describe("runner marks and unguarded targets", () => {
  test("every runner target is marked VIA_MAKE in the Makefile", () => {
    const mk = fs.readFileSync(path.join(REPO, "Makefile"), "utf8");
    const line = mk.split("\n").find((l) => /: export VIA_MAKE := 1$/.test(l));
    expect(line).toBeDefined();
    const marked = line.split(":")[0].trim().split(/\s+/);
    for (const t of RUNNERS) expect(marked).toContain(t);
  });

  test("ship.sh is a box-only deploy: no guard in the script, so an agent may run it", () => {
    // Intended (commit e221931, TESTING.md "Script headers", widget.ts requireHuman(..., boxOnly)):
    // ship.sh only pushes a widget to a lab box over REST, nothing permanent. The release
    // path (release.sh, widget ship) is what stays refused, and that is asserted below.
    const sh = fs.readFileSync(
      path.join(REPO, "fortisoar-widget-harness", "scripts", "ship.sh"), "utf8");
    expect(sh).not.toMatch(/VIA_LOOP/);   // make loop is gone
    const r = spawnSync("bash", [path.join(REPO, "fortisoar-widget-harness", "scripts", "ship.sh"),
                                  "--bogus-flag"],
      { cwd: REPO, env: { ...process.env, CLAUDECODE: "1", VIA_WIDGET_PUSH: "",
                          CONFIRM_DEPLOY: "" }, encoding: "utf8", timeout: Math.max(20000, SPAWN_TIMEOUT_MS / 3) });
    expect(`${r.stdout || ""}${r.stderr || ""}`).not.toMatch(GUARD_MSG);
    expect(`${r.stdout || ""}${r.stderr || ""}`).toMatch(/unknown flag/);
  });

  test("release.sh still refuses a bare agent run (the release path stays the user's)", () => {
    const r = spawnSync("bash", [path.join(REPO, "fortisoar-widget-harness", "scripts", "release.sh"), "noSuchWidget"],
      { cwd: REPO, env: { ...process.env, CLAUDECODE: "1", CONFIRM_DEPLOY: "" }, encoding: "utf8", timeout: Math.max(20000, SPAWN_TIMEOUT_MS / 3) });
    expect(r.status).toBe(2);
    expect(`${r.stdout || ""}${r.stderr || ""}`).toMatch(/the user's to run; a human can override with CONFIRM_DEPLOY=1/);
  });

  test("test targets are not deploy-guarded under CLAUDECODE", () => {
    const unit = make(["-n", "test-unit"], { CLAUDECODE: "1" });
    expect(unit.code).toBe(0);
    expect(unit.out).not.toMatch(GUARD_MSG);
    const e2e = make(["-n", "test-e2e-spec", "WIDGET=x"], { CLAUDECODE: "1" });
    expect(e2e.code).toBe(0);
    expect(e2e.out).not.toMatch(GUARD_MSG);
  });
});
