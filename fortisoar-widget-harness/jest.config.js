"use strict";

const fs = require("fs");
const path = require("path");

// Discovery roots -- merge the user's widget root with the harness's bundled
// examples/ so the example's tests run in the monorepo AND a clone, and even
// when WIDGETS_SRC is pinned (via .env or the Makefile). Mirrors server.js.
function widgetRoots() {
  const roots = [];
  if (process.env.WIDGETS_SRC) roots.push(path.resolve(process.env.WIDGETS_SRC));
  else roots.push(path.resolve(__dirname, "widgets-src")); // false-existsSync for a dangling symlink
  roots.push(path.resolve(__dirname, "examples"));
  return [...new Set(roots)].filter((p) => fs.existsSync(p));
}
const WIDGET_ROOTS = widgetRoots();

// Compile each widget's own TypeScript assets (gitignored .js, see
// lib/widgetAssets.js) before any widget test requires them.
require("./lib/widgetAssets").buildAllWidgetAssets(WIDGET_ROOTS);

// All widget dirs (across every root) that carry a tests/ folder, as
// { name, dir } -- the candidate set for the WIDGET filter.
function testableWidgets() {
  const out = [];
  for (const root of WIDGET_ROOTS) {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = path.join(root, e.name);
      if (fs.existsSync(path.join(dir, "tests"))) out.push({ name: e.name, dir });
    }
  }
  return out;
}

// Each widget repo under WIDGETS_SRC can contribute its own Jest project so the
// harness owns the test runtime (jest, jsdom, angular, angular-mocks). Widget
// repos can stay lean -- no devDependencies required for their unit tests.
//
// Widget projects are OPT-IN, never an implicit cross-widget sweep:
//   WIDGET unset                 -> harness only (the default)
//   WIDGET=agenticAssistant    -> harness + that widget
//   WIDGET=c3charts,ztpAutomationGraph  -> harness + those widgets (comma list)
//   WIDGET=all                   -> harness + every widget with a tests/ dir
// The Makefile forwards `make test-unit WIDGET=...` into this env var.
const WIDGET_FILTER = (process.env.WIDGET || "").trim();

function discoverWidgetProjects() {
  if (!WIDGET_FILTER) return []; // default: don't fan out across siblings

  const wantAll = WIDGET_FILTER === "all";
  const wanted = new Set(
    WIDGET_FILTER.split(",").map((s) => s.trim()).filter(Boolean)
  );

  return testableWidgets()
    .filter(({ name }) => wantAll || wanted.has(name))
    .map(({ dir }) => {
      // Prefer the widget's own jest.config.js so it controls testEnvironment
      // / testMatch; fall back to a sane jsdom default. testEnvironmentOptions
      // defaults to {} because jest-environment-jsdom@29 reads `.html` off it
      // at construction -- a bare `undefined` crashes the environment.
      const cfgPath = path.join(dir, "jest.config.js");
      const widgetCfg = fs.existsSync(cfgPath) ? require(cfgPath) : {};
      const hasTsConfig = fs.existsSync(path.join(dir, "tsconfig.json"));

      const baseConfig = {
        displayName: path.basename(dir),
        rootDir: dir,
        testEnvironment: widgetCfg.testEnvironment || "jsdom",
        testEnvironmentOptions: widgetCfg.testEnvironmentOptions || {},
        // Let widget tests resolve angular / angular-mocks from the harness's
        // node_modules so the widget repo doesn't need its own copy.
        moduleDirectories: [
          "node_modules",
          path.resolve(__dirname, "node_modules"),
        ],
      };

      if (hasTsConfig) {
        return {
          ...baseConfig,
          transform: {
            "^.+\\.tsx?$": [require.resolve("ts-jest"), {
              tsconfig: path.join(dir, "tsconfig.json"),
              diagnostics: { warnOnly: true },
            }],
          },
          testMatch: (widgetCfg.testMatch || ["<rootDir>/tests/**/*.test.js"]).concat(["<rootDir>/tests/**/*.test.ts"]),
        };
      } else {
        return {
          ...baseConfig,
          testMatch: widgetCfg.testMatch || ["<rootDir>/tests/**/*.test.js"],
        };
      }
    });
}

// Fail loudly on a typo'd WIDGET name rather than silently running harness only.
if (WIDGET_FILTER && WIDGET_FILTER !== "all") {
  const have = new Set(testableWidgets().map((w) => w.name));
  const missing = WIDGET_FILTER.split(",")
    .map((s) => s.trim())
    .filter((s) => s && !have.has(s));
  if (missing.length) {
    throw new Error(
      `WIDGET=${WIDGET_FILTER}: no test project for [${missing.join(", ")}]. ` +
        `Widgets with a tests/ dir: ${[...have].sort().join(", ") || "(none)"}.`
    );
  }
}

// Suites that test the push/promote TOOLING by spawning make, git and hook
// scripts hundreds of times. Each process start is slow on an endpoint-protected
// machine (~0.15-0.3s), so these two-dozen-process-per-test suites take minutes,
// and none of them exercises widget code. They belong to the repo's own gate, never
// to a ship: `make test-unit` (which every ship path calls) sets SKIP_TOOLING_TESTS=1
// unless FULL=1, and `make test-full` / `make test` run them. THIS is the one list.
// A bare `pnpm test` (SKIP_TOOLING_TESTS unset) also runs them.
const TOOLING_SUITES = [
  "guardOtherReposInstall", "guardOtherReposInstall.connector", "liveSanityVerdict", "makeBoxRoles", "makeBoxSelection",
  "makeDeployGuard", "makeE2eSpecArgs", "promoteGate", "promoteGate.hook", "promoteGate.ci", "promoteGate.push", "devLoop.integrate", "devLoop.devship", "devLoop.batch", "devLoop.batchWidgets", "driftCheck", "promoteGate.dryRun", "liveSanityScope", "makeArgs", "bashGuard", "promoteRunsMain", "agentTreeRunsMain", "toolingRunsMain", "hooksCentral", "agentTree", "testDocker", "e2eDocker", "localChatDocker", "stableSource", "worktreeWidgetsSrc", "localData", "localChatSidecar",
  "deployScriptGuards", "e2ePort", "lintAngular", "lintEmptySet",
  "shipSkipsToolingSuites",
  // These read gitignored, machine-local data (tests/live/captures,
  // introspection-reports). It is not committed, so their result depends on the
  // machine, not the commit: never a ship gate. A worktree reads the main
  // checkout's copy (scripts/localData.js).
  "cardKeyParity", "fixtureAudit", "introspectGateStale",
];
const SKIP_TOOLING = process.env.SKIP_TOOLING_TESTS === "1";

const PROJECTS = [
  {
      displayName: "harness",
      rootDir: __dirname,
      testEnvironment: "node",
      setupFiles: ["<rootDir>/tests/setupFromTree.js"],
      // Jest's default is 5s PER TEST, which is a tight budget for this project:
      // it transforms TS through ts-jest, and several suites boot a real server
      // or walk the widget roots on disk. Alone that is fine (server.test.ts is
      // 30 tests in ~1.8s), but under `make test-unit WIDGET=…` the harness and
      // widget projects compete for the same workers and a single test can be
      // starved past 5s -- observed as server.test.ts failing 1 run in 3 while
      // passing standalone every time. The work is not slow, the slice is; give
      // it headroom rather than let CPU contention read as a product failure.
      // (A genuine hang still fails, just 30s later.)
      transform: {
        "^.+\\.tsx?$": [require.resolve("ts-jest"), {
          tsconfig: {
            ...require("./tsconfig.json").compilerOptions,
            jsx: "react",
          },
          diagnostics: { warnOnly: true },
        }],
      },
      testMatch: ["<rootDir>/tests/**/*.test.js", "<rootDir>/tests/**/*.test.ts"],
      testPathIgnorePatterns: [
        "<rootDir>/tests/e2e/",
        "<rootDir>/tests/live/",
        // Ignore .js test files if a corresponding .ts version exists (avoid running tests twice)
        "<rootDir>/tests/soarEnv\\.test\\.js",
        "<rootDir>/tests/server\\.test\\.js",
        ...(SKIP_TOOLING ? TOOLING_SUITES.map((n) => `<rootDir>/tests/${n}\\.test\\.[jt]s$`) : []),
      ],
    },
  ...discoverWidgetProjects(),
];

module.exports = {
  // testTimeout is a root-config option in jest 29 (not a project option: inside a project jest warned "Unknown option"
  // and ignored it, so the 30 s budget never applied and the default 5 s did). The budget covers the spawn-heavy suites.
  testTimeout: 30000,
  // Under Claude Code (CLAUDECODE set) the run refuses to start unless a make
  // target set VIA_MAKE=1. Runs once, before any test (TESTING.md, Guardrails).
  globalSetup: "<rootDir>/scripts/jest-via-make.js",
  // A suite that collects nothing must not look like a suite that passes
  // (PLAN_testing_that_can_fail 0.2). `passWithNoTests: false` is Jest's
  // default, but it only guards the run as a WHOLE -- with `projects`, one
  // project can match zero files while the others keep the run green, and a
  // widget whose tests/ dir moved would just quietly stop being tested. The
  // reporter closes that per-project hole; it needs the expected names because
  // Jest drops a zero-file project before any reporter sees it.
  passWithNoTests: false,
  reporters: [
    "default",
    ["<rootDir>/scripts/jest-empty-project-reporter.js",
     { expectProjects: PROJECTS.map((p) => p.displayName) }],
  ],
  projects: PROJECTS,
};
