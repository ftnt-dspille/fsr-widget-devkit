"use strict";
// `make live-sanity` verdict + scoping rules. Box-free.
const { computeVerdict, formatReport } = require("../scripts/live-sanity/verdict");
const { REGISTRY, selectChecks } = require("../scripts/live-sanity/checks");

const P = (name) => ({ name, status: "PASS", detail: "ok" });
const F = (name, detail = "broke") => ({ name, status: "FAIL", detail });
const S = (name, detail) => ({ name, status: "SKIP", detail });

describe("live-sanity verdict", () => {
  test("all pass is VERIFIED and exits 0", () => {
    const v = computeVerdict([P("a"), P("b")]);
    expect(v.verdict).toBe("VERIFIED");
    expect(v.exitCode).toBe(0);
    expect(v.notRun).toEqual([]);
  });

  test("one skip demotes to PARTIAL and lists it as not run with its reason", () => {
    const v = computeVerdict([P("a"), S("ui", "WAF refuses headless")]);
    expect(v.verdict).toBe("PARTIAL");
    expect(v.exitCode).toBe(0);
    expect(v.notRun).toEqual([{ name: "ui", reason: "WAF refuses headless" }]);
    const text = formatReport([P("a"), S("ui", "WAF refuses headless")], v, { box: "x" });
    expect(text).toContain("NOT RUN (not verified):");
    expect(text).toContain("- ui: WAF refuses headless");
    expect(text).toContain("[[LIVE-SANITY-PARTIAL]]");
    expect(text).not.toContain("VERIFIED");
  });

  test("an unknown status counts as not run, never as a pass", () => {
    const v = computeVerdict([P("a"), { name: "b", status: "BLOCKED", detail: "upstream" }]);
    expect(v.verdict).toBe("PARTIAL");
    expect(v.notRun.map((n) => n.name)).toEqual(["b"]);
  });

  test("any fail is FAIL and exits non-zero, even beside skips", () => {
    const v = computeVerdict([P("a"), S("b", "x"), F("c", "no tool call")]);
    expect(v.verdict).toBe("FAIL");
    expect(v.exitCode).toBe(1);
    expect(v.failed).toEqual([{ name: "c", detail: "no tool call" }]);
  });

  test("an empty or all-skipped run proves nothing: FAIL", () => {
    expect(computeVerdict([]).verdict).toBe("FAIL");
    expect(computeVerdict([]).exitCode).toBe(1);
    expect(computeVerdict([S("a", "x")]).exitCode).toBe(1);
  });
});

describe("live-sanity scoping", () => {
  const names = (l) => l.map((c) => c.name);
  test("no widgets selects every available check", () => {
    expect(names(selectChecks(REGISTRY, []))).toEqual(names(REGISTRY.filter((c) => !c.available || c.available())));
  });
  test("a check whose target is not in this checkout is not selected (not a skip)", () => {
    const reg = [{ name: "a", lane: "x" }, { name: "later", lane: "y", available: () => false }];
    expect(names(selectChecks(reg, []))).toEqual(["a"]);
  });
  test("an unrelated widget keeps the box checks and its version check only", () => {
    expect(names(selectChecks(REGISTRY, ["fortiedrCommandTimeline"])))
      .toEqual(["connector_health", "workers", "widget_versions"]);
  });
  test("the Monitor scope adds the Monitor load, not the chat turn", () => {
    const n = names(selectChecks(REGISTRY, ["agenticAssistantMonitor"]));
    expect(n).toContain("monitor_loads");
    expect(n).not.toContain("chat_turn");
  });
  test("the assistant scope runs the chat turn, mount and designer stage", () => {
    const n = names(selectChecks(REGISTRY, ["agenticAssistant"]));
    expect(n).toEqual(expect.arrayContaining(["chat_turn", "assistant_mount", "designer_stage"]));
  });
});

describe("live-sanity stamps", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { execFileSync } = require("child_process");
  const { writeStamps, readStamp, proves } = require("../scripts/live-sanity/stamp");
  let tmp, repo;
  const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsst-"));
    process.env.FSR_LIVE_SANITY_DIR = path.join(tmp, "stamps");
    repo = path.join(tmp, "demoRepo");
    fs.mkdirSync(repo);
    g("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "f.txt"), "1");
    g("add", "f.txt");
    g("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "x");
  });
  afterEach(() => { delete process.env.FSR_LIVE_SANITY_DIR; fs.rmSync(tmp, { recursive: true, force: true }); });

  test("a VERIFIED run on a clean tree writes a stamp that proves the sha", () => {
    writeStamps([repo], { box: "b", verdict: "VERIFIED", results: [P("a")] });
    const s = readStamp("demoRepo", g("rev-parse", "HEAD"));
    expect(s).toMatchObject({ repo: "demoRepo", branch: "main", dirty: false, box: "b", verdict: "VERIFIED" });
    expect(s.checks).toEqual([{ name: "a", status: "PASS", detail: "ok" }]);
    expect(proves(s)).toBe(true);
  });

  // Live: the stable box's post-install run (FAIL on a known false check)
  // replaced two widgets' experimental VERIFIED stamps; make stable then refused.
  test("another box's failing run never replaces a proving stamp", () => {
    const sha = g("rev-parse", "HEAD");
    writeStamps([repo], { box: "exp", verdict: "VERIFIED", results: [P("a")] });
    const [file] = writeStamps([repo], { box: "stable", verdict: "FAIL", results: [P("a")] });
    expect(path.basename(file)).toBe(`${sha}.stable.json`);
    expect(readStamp("demoRepo", sha)).toMatchObject({ box: "exp", verdict: "VERIFIED" });
    expect(proves(readStamp("demoRepo", sha))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ box: "stable", verdict: "FAIL" });
  });

  test("the same box's failing re-run does replace its stamp", () => {
    const sha = g("rev-parse", "HEAD");
    writeStamps([repo], { box: "exp", verdict: "VERIFIED", results: [P("a")] });
    writeStamps([repo], { box: "exp", verdict: "FAIL", results: [P("a")] });
    expect(readStamp("demoRepo", sha)).toMatchObject({ box: "exp", verdict: "FAIL" });
  });

  test("a proving run on another box replaces the stamp as before", () => {
    const sha = g("rev-parse", "HEAD");
    writeStamps([repo], { box: "exp", verdict: "VERIFIED", results: [P("a")] });
    writeStamps([repo], { box: "exp2", verdict: "VERIFIED", results: [P("a")] });
    expect(readStamp("demoRepo", sha)).toMatchObject({ box: "exp2", verdict: "VERIFIED" });
  });

  test("a dirty tree is stamped dirty and never proves the commit", () => {
    fs.writeFileSync(path.join(repo, "f.txt"), "2");
    writeStamps([repo], { box: "b", verdict: "VERIFIED", results: [P("a")] });
    const s = readStamp("demoRepo", g("rev-parse", "HEAD").slice(0, 8));
    expect(s.dirty).toBe(true);
    expect(proves(s)).toBe(false);
  });

  test("a deploy's own version bump is clean only when it is version-only", () => {
    fs.writeFileSync(path.join(repo, "info.json"), '{\n  "name": "c",\n  "version": "1.0.0"\n}\n');
    fs.writeFileSync(path.join(repo, "release_notes.md"), "# Notes\n");
    g("add", "info.json", "release_notes.md");
    g("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "y");
    fs.writeFileSync(path.join(repo, "info.json"), '{\n  "name": "c",\n  "version": "1.0.1"\n}\n');
    fs.writeFileSync(path.join(repo, "release_notes.md"), "# Notes\n\n## 1.0.1\n");
    const sha = g("rev-parse", "HEAD");
    // Without the deploy's declaration the bump is dirty, as before.
    writeStamps([repo], { box: "b", verdict: "VERIFIED", results: [P("a")] });
    expect(readStamp("demoRepo", sha).dirty).toBe(true);
    process.env.LIVE_SANITY_VERSION_BUMP_FILES = "info.json:release_notes.md";
    try {
      writeStamps([repo], { box: "b", verdict: "VERIFIED", results: [P("a")] });
      expect(proves(readStamp("demoRepo", sha))).toBe(true);
      // Anything beyond the version line is still dirty.
      fs.writeFileSync(path.join(repo, "info.json"), '{\n  "name": "d",\n  "version": "1.0.1"\n}\n');
      writeStamps([repo], { box: "b", verdict: "VERIFIED", results: [P("a")] });
      expect(readStamp("demoRepo", sha).dirty).toBe(true);
      fs.writeFileSync(path.join(repo, "info.json"), '{\n  "name": "c",\n  "version": "1.0.1"\n}\n');
      fs.writeFileSync(path.join(repo, "f.txt"), "2");
      writeStamps([repo], { box: "b", verdict: "VERIFIED", results: [P("a")] });
      expect(readStamp("demoRepo", sha).dirty).toBe(true);
    } finally { delete process.env.LIVE_SANITY_VERSION_BUMP_FILES; }
  });

  test("PARTIAL and FAIL are stamped with their verdict and do not prove", () => {
    for (const verdict of ["PARTIAL", "FAIL"]) {
      writeStamps([repo], { box: "b", verdict, results: [P("a")] });
      const s = readStamp("demoRepo", g("rev-parse", "HEAD"));
      expect(s.verdict).toBe(verdict);
      expect(proves(s)).toBe(false);
    }
  });
});

describe("live-sanity batch scope: out-of-scope checks are named, never silently passed", () => {
  const { outOfScopeChecks } = require("../scripts/live-sanity/checks");
  const O = (name, detail) => ({ name, status: "OUT", detail });
  const names = (l) => l.map((c) => c.name);

  test("a widget-only scope lists the assistant chat turn as out of scope, with the reason", () => {
    const out = outOfScopeChecks(REGISTRY, ["soarshelfUpdater"]);
    expect(names(out)).toContain("chat_turn");
    expect(names(out)).not.toContain("connector_health");
    expect(out.find((c) => c.name === "chat_turn").reason).toMatch(/no agenticAssistant/);
  });

  test("an assistant-scoped run has no out-of-scope chat turn: it is selected and must pass", () => {
    expect(names(outOfScopeChecks(REGISTRY, ["agenticAssistant"]))).not.toContain("chat_turn");
    expect(names(selectChecks(REGISTRY, ["agenticAssistant"]))).toContain("chat_turn");
  });

  test("no widgets means every check is in scope: nothing is out of scope", () => {
    expect(outOfScopeChecks(REGISTRY, [])).toEqual([]);
  });

  test("a widget-only batch reaches VERIFIED with the chat turn named NOT RUN, not PARTIAL", () => {
    const results = [P("connector_health"), P("widget_versions"), O("chat_turn", "out of scope")];
    const v = computeVerdict(results);
    expect(v.verdict).toBe("VERIFIED");
    expect(v.exitCode).toBe(0);
    const text = formatReport(results, v, { box: "x" });
    expect(text).toMatch(/^  NOT\s+chat_turn\s+out of scope/m);
    expect(text).toContain("- chat_turn: out of scope");
    expect(text).toContain("[[LIVE-SANITY-VERIFIED]]");
    expect(text).toContain("1 out of scope");
  });

  test("an assistant-in-batch run that did not run the chat turn is still PARTIAL (required, not out of scope)", () => {
    const v = computeVerdict([P("connector_health"), S("chat_turn", "CONN_REPO not set")]);
    expect(v.verdict).toBe("PARTIAL");
  });

  test("an out-of-scope line never counts as a pass, and a failure still fails", () => {
    expect(computeVerdict([O("chat_turn", "x")]).verdict).toBe("FAIL");
    expect(computeVerdict([P("a"), O("chat_turn", "x"), F("b")]).verdict).toBe("FAIL");
  });
});
