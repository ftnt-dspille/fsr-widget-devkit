"use strict";
// Playwright globalSetup: the mock e2e suites mount widgets inside the FortiSOAR app shell (fsr_src/app.unmin.js). When it
// is missing or fsr_src holds looped links, every test used to time out one by one (hundreds of 26s waits). Fail once,
// up front, with the fix. Live runs (E2E_LIVE) proxy the shell from the box and skip this.
const path = require("path");
const { spawnSync } = require("child_process");

module.exports = async () => {
  if (process.env.E2E_LIVE || process.env.E2E_SKIP_SHELL_CHECK === "1") return;
  const repo = path.resolve(__dirname, "..", "..", "..");
  const root = process.env.FSR_ALL_WIDGETS_ROOT || repo;   // the root whose fsr_src is checked (tests point it at a fixture)
  const r = spawnSync("python3", [path.join(repo, "scripts", "fsr_src_check.py"), "--root", root], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`e2e cannot run: the FortiSOAR app shell is not usable.\n${r.stderr || r.stdout}`);
  }
};
