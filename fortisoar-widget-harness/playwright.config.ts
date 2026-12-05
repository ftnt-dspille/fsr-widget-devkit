"use strict";
// Load .env at config-time so FSR_BASE_URL/FSR_USERNAME/FSR_PASSWORD/WIDGETS_SRC
// can come from the same .env file the dev server uses. Tests that mock
// /api/3 routes still pass with stub creds; tests that hit real SOAR will
// use the credentials from .env if present.
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { defineConfig, devices } from "@playwright/test";

// Under Claude Code (CLAUDECODE set) refuse to start unless a make target set
// VIA_MAKE=1. First statement on purpose: the port claim below has side effects.
// eslint-disable-next-line @typescript-eslint/no-var-requires
require("./scripts/via-make-guard").assertViaMake("make test-e2e-spec");

// Base port for the per-worker mock servers (worker N → E2E_BASE_PORT + N).
// Each run claims its OWN free pair (tests/e2e/_port.js) so concurrent runs --
// another session, the IDE -- never share or tear down each other's servers.
// E2E_BASE_PORT pins it; E2E_REUSE=1 keeps the legacy 14401/14402 + reuse.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resolveBasePort } = require("./tests/e2e/_port.js");
const E2E_BASE_PORT: number = resolveBasePort();

dotenv.config();

// Compile each widget's own TypeScript assets (gitignored .js, see
// lib/widgetAssets.js) after .env is loaded, so a WIDGETS_SRC from .env applies.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const widgetAssets = require("./lib/widgetAssets");
widgetAssets.buildAllWidgetAssets(widgetAssets.widgetRoots());

// In the monorepo, widgets-src is a SYMLINK to ../widgets-src. Playwright's
// spec walker does not descend symlinked directories, so per-widget specs under
// it (c3charts, ztpAutomationGraph, …) were silently skipped -- discovery
// found only the harness's own tests/e2e and the top-level examples. We resolve
// the symlink to its real path and give it its own project testDir below so the
// walker actually traverses it. In a standalone GitHub clone the symlink is
// absent; realWidgetsSrc() returns null and the project is simply not added.
// WIDGETS_SRC wins, as in lib/widgetAssets.js widgetRoots(): a worktree run
// used to serve the worktree's widget but walk the SHARED checkout's specs, so
// a spec changed or added in the worktree never ran.
function realWidgetsSrc(): string | null {
  try {
    return fs.realpathSync(process.env.WIDGETS_SRC || path.join(__dirname, "widgets-src"));
  } catch {
    return null;
  }
}

const sharedUse = { ...devices["Desktop Chrome"] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- playwright config is dynamic
const projects: any[] = [
  {
    name: "chromium",
    testDir: __dirname,
    testMatch: [
      "tests/e2e/**/*.spec.js",
      "tests/e2e/**/*.spec.ts",
      "examples/*/tests/e2e/**/*.spec.js",
      "examples/*/tests/e2e/**/*.spec.ts",
    ],
    use: sharedUse,
  },
];
const widgetsSrc = realWidgetsSrc();
if (widgetsSrc) {
  projects.push({
    name: "widgets",
    testDir: widgetsSrc,
    testMatch: ["*/tests/e2e/**/*.spec.js", "*/tests/e2e/**/*.spec.ts"],
    use: sharedUse,
  });
}

// Discover specs both in the harness's own tests/e2e/ AND in each widget's
// tests/e2e/ folder, so per-widget regression tests live alongside the
// widget source they exercise.
export default defineConfig({
  // testDir is the harness itself (not the monorepo parent) so a standalone
  // GitHub clone discovers specs too. widgets-src is the monorepo's symlink
  // when present; examples/ ships the bundled example spec for a fresh clone.
  testDir: __dirname,
  // Phase 4 hermetic enforcement: after the suite, fail if any per-worker server
  // recorded a 599 HERMETIC-MISS (a leak to the forticloud proxy). No-op on live
  // runs. See tests/e2e/_hermeticTeardown.ts.
  globalTeardown: require.resolve("./tests/e2e/_hermeticTeardown.ts"),
  // By default the e2e suite runs FULLY LOCALLY against the mocked SOAR proxy --
  // no FortiSOAR login required. Specs whose filename contains "Live"/"live"
  // drive a real box and are excluded unless E2E_LIVE=1 (see `test:e2e:live`).
  testIgnore: process.env.E2E_LIVE
    ? []
    : ["**/*[Ll]ive*.spec.js", "**/*[Ll]ive*.spec.ts"],
  // Per-test budget. The heavy AngularJS app-shell is served single-threaded
  // per worker port, so under parallel load a widget's boot ready-probe can eat
  // ~30s on its own; a 45s cap then squeezed slow-boot tests into intermittent
  // timeouts (a load flake, not a defect). 90s gives comfortable headroom.
  timeout: 90000,
  expect: { timeout: 10000 },
  // NO retries -- a retry masks a real failure as "flaky" (green-with-asterisk),
  // which we explicitly reject: a test that fails once is a failure. Boot starves
  // under worker contention, so the fix is fewer workers + a longer boot wait,
  // not a retry that hides the symptom. `trace: "retain-on-failure"` captures the
  // failing run directly.
  retries: 0,
  // Fail once with the fix when the app shell is missing or fsr_src has looped links (instead of one timeout per test).
  globalSetup: require.resolve("./tests/e2e/_appShellGuard.js"),
  // 2 workers, and crucially each gets its OWN dev server (see webServer below)
  // so they never contend on a single shared Node process. This is what lets us
  // run retries:0 without boot-timeout flakes. Keep workers == webServer count:
  // a worker's parallelIndex selects its server port (14401 + index) via the
  // _isolated.ts baseURL fixture. Live runs go serial against the real box.
  workers: process.env.E2E_LIVE ? 1 : 2,
  fullyParallel: true,
  reporter: "list",
  // Playwright deletes outputDir at the START of a run. Shared, one run wiped
  // another's traces (and test-results/live captures). Scoped to this run.
  outputDir: `test-results/e2e-${E2E_BASE_PORT}`,
  // Tests run against dedicated harness servers (from 14401 up) so they never
  // collide with a developer's `pnpm start` on 14400. Each invocation boots
  // its own pair on ports it claimed (see tests/e2e/_port.js).
  use: {
    baseURL: `http://localhost:${E2E_BASE_PORT}`,
    trace: "retain-on-failure",
  },
  // Two projects: the harness's own tests/e2e + examples (testDir __dirname),
  // and the symlinked monorepo widgets-src resolved to its real path (see
  // realWidgetsSrc above). Both share the Desktop Chrome device. The widgets
  // project is omitted entirely in a standalone clone where the symlink is gone.
  projects,
  // One dev server PER WORKER (ports 14401, 14402) so the two workers never
  // share a Node process. parallelIndex → port mapping lives in _isolated.ts.
  webServer: [E2E_BASE_PORT, E2E_BASE_PORT + 1].map((port) => ({
    command: `node server.js`,
    url: `http://localhost:${port}`,
    // Never adopt a server this run did not boot: it may be another run's (and
    // vanish mid-test) or an orphan booted with other env. Opt in for a watch.
    reuseExistingServer: process.env.E2E_REUSE === "1",
    timeout: 60000,
    env: {
      FSR_BASE_URL:
        process.env.FSR_BASE_URL ||
        process.env.FORTISOAR_HOST ||
        "https://soar.test.invalid",
      FSR_USERNAME:
        process.env.FSR_USERNAME ||
        process.env.FORTISOAR_USERNAME ||
        "admin",
      FSR_PASSWORD:
        process.env.FSR_PASSWORD ||
        process.env.FORTISOAR_PASSWORD ||
        "test",
      WIDGETS_SRC: process.env.WIDGETS_SRC || "",
      PORT: String(port),
      // Mock gate runs hermetic by default: the proxy fallthrough to forticloud
      // is disabled and any un-snapshotted asset returns a loud 599 HERMETIC-MISS
      // instead of silently proxying (a real-box 502 could otherwise red a mock
      // test). Live runs (E2E_LIVE) leave it off so they reach the real box.
      // Override with FSR_HERMETIC=0 to debug against the proxy.
      FSR_HERMETIC: process.env.FSR_HERMETIC || (process.env.E2E_LIVE ? "0" : "1"),
    },
  })),
});
