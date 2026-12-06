"use strict";
// live-sanity box-call ceilings come from the connector's ONE patience policy file, and a
// slow-but-healthy check is a WARN that counts as a pass. Box-free: a temp connector repo.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { boxTimeoutMs, boxPolicy } = require("../scripts/live-sanity/checks");
const { computeVerdict, formatReport, WARN } = require("../scripts/live-sanity/verdict");

function fakeConn(policy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsbp-"));
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.writeFileSync(path.join(dir, "scripts", "box_policy.json"), JSON.stringify(policy));
  return { connRepo: dir };
}

describe("live-sanity box patience", () => {
  test("a box call's ceiling is the policy deadline plus one call, so a retry can finish", () => {
    const ctx = fakeConn({ call_timeout_s: 90, deadline_s: 300 });
    expect(boxPolicy(ctx).deadline_s).toBe(300);
    expect(boxTimeoutMs(ctx)).toBeGreaterThanOrEqual((300 + 90) * 1000);
  });

  test("changing the policy file changes every box ceiling (one source, no hard-coded copies)", () => {
    const short = boxTimeoutMs(fakeConn({ call_timeout_s: 10, deadline_s: 20 }));
    const long = boxTimeoutMs(fakeConn({ call_timeout_s: 90, deadline_s: 600 }));
    expect(long).toBeGreaterThan(short);
  });

  test("a slow-but-healthy WARN is a pass with a note, never a failure or a not-run", () => {
    const results = [{ name: "a", status: "PASS", detail: "ok" }, { name: "workers", status: WARN, detail: "slow" }];
    const v = computeVerdict(results);
    expect(v.verdict).toBe("VERIFIED");
    expect(v.failed).toEqual([]);
    expect(v.notRun).toEqual([]);
    expect(formatReport(results, v)).toContain("warn");
  });
});
