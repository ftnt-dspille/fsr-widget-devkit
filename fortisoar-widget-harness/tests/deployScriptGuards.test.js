"use strict";
// The deploy-script half of the effect-level guards (TESTING.md, "Guardrails"):
// ship.sh, release.sh and the widget.js push/ship subcommands refuse under CLAUDECODE before doing
// anything. Box deploys that publish nothing (scripts/push.sh, the theme install.sh and soar-add-theme.sh)
// are the agent's: only publishing a release is the user's.
//
// These are run for real, so every probe passes arguments that are harmless even
// if a guard were removed: a bogus flag, a widget folder that does not exist, a
// missing env file, or the non-root path. Nothing here may reach a box.

const path = require("path");
const { spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..", "..");
const HARNESS = path.join(REPO, "fortisoar-widget-harness");
const GUARD_MSG = /the user's to run; a human can override with CONFIRM_DEPLOY=1/;

function run(cmd, args, { env = {}, cwd = REPO } = {}) {
  const base = { ...process.env };
  for (const k of ["CLAUDECODE", "CONFIRM_DEPLOY", "VIA_MAKE", "VIA_LOOP", "VIA_WIDGET_PUSH", "DRY_RUN", "ENV"]) delete base[k];
  const r = spawnSync(cmd, args, { cwd, env: { ...base, ...env }, encoding: "utf8", timeout: 30000 });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

// [label, command, args, extra env] -- each is harmless if its guard is absent.
// ship.sh is NOT here: it is a box-only push, agent-allowed (see the VIA_WIDGET_PUSH block below).
const REFUSED = [
  ["release.sh", "bash", [path.join(HARNESS, "scripts/release.sh"), "noSuchWidget"], {}],
  // widget.js push is a box-only push too (requireHuman(..., boxOnly)): not refused, see the VIA_WIDGET_PUSH block.
  ["widget.js ship", "node", [path.join(HARNESS, "scripts/widget.js"), "ship", "noSuchWidget"], {}],
];

describe.each(REFUSED)("%s refuses under CLAUDECODE before doing anything", (_label, cmd, args, env) => {
  test("exit 2 with the one-line reason", () => {
    const r = run(cmd, args, { env: { CLAUDECODE: "1", ...env } });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(GUARD_MSG);
  });
});

// Box deploys that publish nothing run under CLAUDECODE: each probe stops on its own harmless error
// (missing env file, not root), never on the guard.
const AGENT_ALLOWED = [
  ["install.sh", "bash", [path.join(REPO, "scripts/install.sh")], {}],
  ["soar-add-theme.sh", "bash", [path.join(REPO, "scripts/soar-add-theme.sh")], {}],
];

describe.each(AGENT_ALLOWED)("%s is not refused under CLAUDECODE (a box deploy, not a release)", (_label, cmd, args, env) => {
  test("no guard refusal", () => {
    const r = run(cmd, args, { env: { CLAUDECODE: "1", ...env } });
    expect(r.out).not.toMatch(GUARD_MSG);
    expect(r.code).not.toBe(2);
  });
});

describe("the retired make loop marker opens nothing", () => {
  // `make loop` (and its VIA_LOOP marker) was removed. A stray VIA_LOOP=1 must not open the release guard.
  test("release.sh under CLAUDECODE with only VIA_LOOP=1 is still refused", () => {
    const r = run("bash", [path.join(HARNESS, "scripts/release.sh"), "noSuchWidget"], {
      env: { CLAUDECODE: "1", VIA_LOOP: "1" },
    });
    expect(r.out).toMatch(GUARD_MSG);
    expect(r.code).toBe(2);
  });
});

describe("ship.sh is a box-only push and is not refused under CLAUDECODE", () => {
  test("ship.sh under CLAUDECODE with no marker gets past the guard (agents may push to a box)", () => {
    const r = run("bash", [path.join(HARNESS, "scripts/ship.sh"), "--bogus-flag"], {
      env: { CLAUDECODE: "1" },
    });
    expect(r.out).not.toMatch(GUARD_MSG);
    expect(r.out).toMatch(/unknown flag/);
  });
});

describe("make widget-push's box-only push is not refused", () => {
  // make widget-push exports VIA_WIDGET_PUSH=1 and calls ship.sh -> widget.js push.
  // Box-only (REST to a box, no GitHub/PyPI), so agents own it (CLAUDE.md). Each
  // probe carries a harmless target so nothing reaches a box even past the guard.
  test("ship.sh under CLAUDECODE with VIA_WIDGET_PUSH=1 gets past the guard", () => {
    const r = run("bash", [path.join(HARNESS, "scripts/ship.sh"), "--bogus-flag"], {
      env: { CLAUDECODE: "1", VIA_WIDGET_PUSH: "1" },
    });
    expect(r.out).not.toMatch(GUARD_MSG);
    expect(r.out).toMatch(/unknown flag/);
  });

  test("widget.js push under CLAUDECODE with VIA_WIDGET_PUSH=1 gets past requireHuman", () => {
    const r = run("node", [path.join(HARNESS, "scripts/widget.js"), "push", "noSuchWidget"], {
      env: { CLAUDECODE: "1", VIA_WIDGET_PUSH: "1" },
    });
    expect(r.out).not.toMatch(GUARD_MSG);
  });

  test("widget.js ship is NOT exempted by the box-only markers (release path)", () => {
    const r = run("node", [path.join(HARNESS, "scripts/widget.js"), "ship", "noSuchWidget"], {
      env: { CLAUDECODE: "1", VIA_WIDGET_PUSH: "1" },
    });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(GUARD_MSG);
  });
});

describe("the same probes are not refused for a human shell", () => {
  // Without CLAUDECODE the guard must stay silent. The probes still fail on their
  // own terms (usage, unknown flag, missing folder, non-root), which is the point:
  // they prove the guard did not fire, and that nothing was deployed.
  test.each(REFUSED)("%s", (_label, cmd, args, env) => {
    const r = run(cmd, args, { env });
    expect(r.out).not.toMatch(GUARD_MSG);
  });
});
