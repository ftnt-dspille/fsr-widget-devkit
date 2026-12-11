"use strict";
// The box install path (make dev-ship / make stable) must start on any bash the Mac hands us, and ship.sh must
// find its env file without a sibling checkout. Both broke on a fresh Mac: /bin/bash is 3.2, where dev-ship's
// `source <(...)` of box_record.sh silently loads nothing (so `br_init: command not found`), and ship.sh's
// default env lived in a repo that no longer exists.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

describe("run_from_main.sh uses the bash on PATH and stops early when it is too old", () => {
  const rfm = read("scripts", "run_from_main.sh");
  test("the bash-version guard comes before set -e and never hard-codes a bash path", () => {
    const guard = rfm.indexOf('BASH_VERSINFO[0]:-0}" -lt 4');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(rfm.indexOf("set -euo pipefail"));
    expect(rfm).not.toMatch(/\/opt\/homebrew\/bin\/bash|\/usr\/local\/bin\/bash|exec "\$b"/);
    expect(rfm).not.toMatch(/homebrew|brew install/i);
    expect(rfm).toMatch(/first on PATH/);
  });
});

describe("ship.sh default env file", () => {
  test("defaults to the harness's own .env, not a sibling repo", () => {
    const sh = read("fortisoar-widget-harness", "scripts", "ship.sh");
    expect(sh).toMatch(/^FSR_ENV_FILE="\$\{FSR_ENV_FILE:-\$HARNESS_DIR\/\.env\}"$/m);
    expect(sh).not.toMatch(/FSRPlaybookYaml/);
  });

  test("with no env file present it stops with the path it looked for and how to fix it", () => {
    const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ship-env-")));
    try {
      const harness = path.join(T, "fortisoar-widget-harness");
      fs.mkdirSync(path.join(harness, "scripts"), { recursive: true });
      fs.copyFileSync(path.join(ROOT, "fortisoar-widget-harness", "scripts", "ship.sh"), path.join(harness, "scripts", "ship.sh"));
      const env = { ...process.env, HOME: T }; delete env.FSR_ENV_FILE; delete env.FSR_TOOL_HOME;
      const r = spawnSync("bash", [path.join(harness, "scripts", "ship.sh"), "--no-push"], { env, encoding: "utf8" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(`env file not found: ${path.join(harness, ".env")}`);
      expect(r.stderr).toMatch(/\.env\.example/);
    } finally {
      fs.rmSync(T, { recursive: true, force: true });
    }
  });
});

describe("no stale widget-push references in the ship path", () => {
  test.each([
    ["Makefile"], ["scripts/live-sanity.sh"], ["scripts/widget_unit.sh"],
    ["fortisoar-widget-harness/scripts/lint-angular.ts"], ["fortisoar-widget-harness/scripts/live-sanity/run.js"],
  ])("%s names the current commands only", (f) => {
    expect(read(f)).not.toMatch(/widget-push/);
  });
});
