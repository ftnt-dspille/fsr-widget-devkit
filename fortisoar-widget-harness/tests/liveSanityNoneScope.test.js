"use strict";
// live-sanity scope for a batch with NO widget in it (ONLY=root): dev-ship passes WIDGETS=none.
// That sentinel means "an explicit empty widget scope": the box-level checks run, every
// widget-scoped check is named OUT, and widget_versions is OUT too (it has nothing to compare).
// It must never be read as a widget called "none". Box-free.
const { REGISTRY, selectChecks, outOfScopeChecks, resolveScope } = require("../scripts/live-sanity/checks");
const { computeVerdict } = require("../scripts/live-sanity/verdict");

const byName = (n) => REGISTRY.find((c) => c.name === n);

describe("resolveScope", () => {
  test("WIDGETS=none is an explicit empty widget scope, not a widget named none", () => {
    expect(resolveScope("none")).toEqual({ widgets: [], explicitNone: true, scope: ["none"] });
    expect(resolveScope(" none ")).toEqual({ widgets: [], explicitNone: true, scope: ["none"] });
  });

  test("unset, empty or whitespace WIDGETS keeps the default full scope (not an explicit none)", () => {
    for (const raw of [undefined, "", "   ", " , "]) {
      expect(resolveScope(raw)).toEqual({ widgets: [], explicitNone: false, scope: [] });
    }
  });

  test("named widgets pass through unchanged", () => {
    expect(resolveScope("agenticAssistant, agenticAssistantMonitor")).toEqual(
      { widgets: ["agenticAssistant", "agenticAssistantMonitor"], explicitNone: false,
        scope: ["agenticAssistant", "agenticAssistantMonitor"] });
  });
});

describe("explicit empty widget scope (WIDGETS=none)", () => {
  const { scope } = resolveScope("none");

  test("only box-level checks are selected; widget-scoped checks are not run", () => {
    const names = selectChecks(REGISTRY, scope).map((c) => c.name);
    expect(names).toContain("connector_health");
    expect(names).toContain("workers");
    // widget_versions has no widget key; it is selected and answers OUT itself (next test).
    expect(names).toContain("widget_versions");
    expect(names).not.toContain("chat_turn");
    expect(names).not.toContain("designer_stage");
  });

  test("widget-scoped checks are named OUT, not silently dropped", () => {
    const out = outOfScopeChecks(REGISTRY, scope).map((c) => c.name);
    expect(out).toEqual(expect.arrayContaining(["chat_turn", "designer_stage"]));
  });

  test("widget_versions returns OUT without touching the box (nothing to compare)", async () => {
    const r = await byName("widget_versions").run({ widgets: [], soar: undefined });
    expect(r.status).toBe("OUT");
    expect(r.detail).toMatch(/no widget in this run's scope/);
  });

  test("the box-level checks passing is VERIFIED, with the widget checks OUT (not FAIL, not PARTIAL)", async () => {
    const results = [
      { name: "box_login", status: "PASS", detail: "ok" },
      { name: "connector_health", status: "PASS", detail: "ok" },
      { name: "workers", status: "PASS", detail: "ok" },
      { name: "widget_versions", status: "OUT", detail: "no widget in this run's scope" },
      { name: "chat_turn", status: "OUT", detail: "out of scope" },
    ];
    expect(computeVerdict(results).verdict).toBe("VERIFIED");
  });

  test("an empty scope with no passing check still FAILs (proves nothing)", () => {
    expect(computeVerdict([{ name: "widget_versions", status: "OUT", detail: "x" }]).verdict).toBe("FAIL");
  });
});

describe("run.js wires the scope through (it is not only unit-tested)", () => {
  // run.js is not loadable without a box (it runs main on require), so check its import statically.
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "..", "scripts", "live-sanity", "run.js"), "utf8");
  test.each(["resolveScope", "selectChecks", "outOfScopeChecks"])("%s is imported from checks wherever it is used", (fn) => {
    if (!new RegExp(`\\b${fn}\\(`).test(src)) return;
    const imp = src.match(/const \{([^}]*)\} = require\("\.\/checks"\)/);
    expect(imp).not.toBeNull();
    expect(imp[1].split(",").map((s) => s.trim())).toContain(fn);
  });
});

describe("the default full scope is unchanged", () => {
  test("an empty scope selects every live check, widget-scoped ones included", () => {
    const names = selectChecks(REGISTRY, resolveScope("").scope).map((c) => c.name);
    expect(names).toContain("chat_turn");
    expect(names).toContain("widget_versions");
  });
});
