"use strict";
// make doctor and the e2e global setup share scripts/fsr_src_check.py: looped or dangling fsr_src links and a missing
// fsr_src/app.unmin.js are named, with make assets as the fix.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const CHECK = path.join(ROOT, "scripts", "fsr_src_check.py");
let d;
beforeEach(() => { d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fsrsrccheck-"))); fs.mkdirSync(path.join(d, "fsr_src")); });
afterEach(() => fs.rmSync(d, { recursive: true, force: true }));
const check = () => spawnSync("python3", [CHECK, "--root", d], { encoding: "utf8" });

test("a healthy fsr_src (app shell present, links resolve) passes", () => {
  fs.writeFileSync(path.join(d, "fsr_src", "app.unmin.js"), "//");
  fs.mkdirSync(path.join(d, "real")); fs.symlinkSync(path.join(d, "real"), path.join(d, "fsr_src", "widgets"));
  const r = check(); expect(r.status).toBe(0); expect(r.stdout).toMatch(/OK/);
});
test("a self-referencing link is flagged by name, with make assets as the fix", () => {
  fs.writeFileSync(path.join(d, "fsr_src", "app.unmin.js"), "//");
  fs.symlinkSync(path.join(d, "fsr_src", "app_min"), path.join(d, "fsr_src", "app_min"));
  const r = check(); expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/fsr_src\/app_min .*self-referencing loop/); expect(r.stderr).toMatch(/make assets/);
});
test("a dangling link is flagged", () => {
  fs.writeFileSync(path.join(d, "fsr_src", "app.unmin.js"), "//");
  fs.symlinkSync(path.join(d, "nowhere"), path.join(d, "fsr_src", "widgets"));
  const r = check(); expect(r.status).toBe(1); expect(r.stderr).toMatch(/fsr_src\/widgets .*dangling/);
});
test("a missing app.unmin.js is flagged", () => {
  const r = check(); expect(r.status).toBe(1); expect(r.stderr).toMatch(/app\.unmin\.js is missing/); expect(r.stderr).toMatch(/make assets/);
});
test("the e2e global setup rejects once with that message instead of letting every test time out", async () => {
  const guard = require("./e2e/_appShellGuard.js");
  const prev = { r: process.env.FSR_ALL_WIDGETS_ROOT, l: process.env.E2E_LIVE };
  process.env.FSR_ALL_WIDGETS_ROOT = d; delete process.env.E2E_LIVE;
  try { await expect(guard()).rejects.toThrow(/app shell is not usable[\s\S]*app\.unmin\.js is missing[\s\S]*make assets/); }
  finally { if (prev.r === undefined) delete process.env.FSR_ALL_WIDGETS_ROOT; else process.env.FSR_ALL_WIDGETS_ROOT = prev.r; if (prev.l !== undefined) process.env.E2E_LIVE = prev.l; }
});
test("the doctor target runs the check (works with LOCAL=1: it needs no box)", () => {
  expect(fs.readFileSync(path.join(ROOT, "Makefile"), "utf8")).toMatch(/doctor:[\s\S]*?fsr_src_check\.py[\s\S]*?\n\n/);
});
