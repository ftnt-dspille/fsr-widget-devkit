"use strict";
// make release-check (the batch gate) and its record, which make stable requires.
// Trees are tiny git repos; the container runner, python and the CI door are fakes.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "..", "..", "scripts", "release_check.sh");
const STABLE = fs.readFileSync(path.join(__dirname, "..", "..", "scripts", "stable.sh"), "utf8");
const MAKEFILE = fs.readFileSync(path.join(__dirname, "..", "..", "Makefile"), "utf8");
let T, ENV, trees, REC;

const git = (d, ...a) => execFileSync("git", ["-C", d, ...a], { env: ENV, encoding: "utf8" }).trim();
function tree(name, files = { "a.txt": "a\n" }) {
  const d = path.join(T, name); fs.mkdirSync(d, { recursive: true });
  for (const [f, b] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), b); }
  git(d, "init", "-q", "-b", "main"); git(d, "add", "-A"); git(d, "commit", "-qm", "i");
  return d;
}
function run(args, env = {}) {
  const r = spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", timeout: 60000, env: { ...ENV, ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const log = () => (fs.existsSync(path.join(T, "calls.log")) ? fs.readFileSync(path.join(T, "calls.log"), "utf8").split("\n").filter(Boolean) : []);

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relchk-")));
  fs.writeFileSync(path.join(T, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
  REC = path.join(T, "rec");
  const bin = path.join(T, "bin"); fs.mkdirSync(bin);
  ENV = { ...process.env, GIT_CONFIG_GLOBAL: path.join(T, "gitconfig"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
          FSR_RELEASE_CHECK_DIR: REC, RC_CI_WAIT: "0", RC_CI_POLL: "0", CALLS: path.join(T, "calls.log") };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "FSR_TOOL_HOME"]) delete ENV[k];
  fs.writeFileSync(path.join(T, "pydock"), '#!/usr/bin/env bash\necho "container $* | FW=$DEVLOOP_FRAMEWORK_DIR" >> "$CALLS"\n[ "$1" = framework ] && exit "${PYDFW_RC:-0}"\nexit "${PYD_RC:-0}"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(T, "fakepy"), '#!/usr/bin/env bash\necho "python $* | cwd=$PWD" >> "$CALLS"\nexit "${PY_RC:-0}"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(T, "fakedoor"), '#!/usr/bin/env bash\necho "door $* " >> "$CALLS"\ncase "$4" in "${CI_RED:-none}") echo "RED ($4)"; exit 1;; "${CI_PENDING:-none}") echo pending; exit 3;; esac\necho "green"; exit 0\n', { mode: 0o755 });
  trees = { root: tree("root"), fw: tree("fw", { "fsr_playbooks/tests/t.py": "", "tooling/tests/t.py": "" }), conn: tree("conn"), aa: tree("aa"), mon: tree("mon") };
  ENV = { ...ENV, RC_SRC_ROOT: trees.root, RC_SRC_FW: trees.fw, RC_SRC_CONN: trees.conn, RC_SRC_AA: trees.aa, RC_SRC_MON: trees.mon,
          RC_PY_DOCKER: path.join(T, "pydock"), RC_PY: path.join(T, "fakepy"), RC_DOOR: path.join(T, "fakedoor") };
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));
const heads = () => [trees.root, trees.fw, trees.conn, trees.aa, trees.mon];

describe("release-check run", () => {
  test("runs the full connector suite against the framework tree, both framework suites, CI on all five mains, and records the heads", () => {
    const r = run(["run"]);
    expect(r.code).toBe(0);
    const l = log();
    expect(l.find((x) => /^container connector /.test(x))).toContain(`connector ${trees.conn} | FW=${trees.fw}`);
    // the framework suites run in the container too, one process per suite, with the marker filter
    const fwRuns = l.filter((x) => /^container framework /.test(x));
    expect(fwRuns.length).toBe(2);
    expect(fwRuns[0]).toContain(`framework ${trees.fw} -m not live and not slow fsr_playbooks/tests`);
    expect(fwRuns[1]).toContain("tooling/tests");
    expect(l.filter((x) => /^python -m pytest/.test(x)).length).toBe(0);
    expect(l.filter((x) => /^door ci status/.test(x)).length).toBe(5);
    expect(fs.readdirSync(REC).length).toBe(1);
    expect(run(["verify", ...heads()]).code).toBe(0);
  });
  test("a red connector suite fails and records nothing", () => {
    const r = run(["run"], { PYD_RC: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/full connector suite is red/);
    expect(fs.existsSync(REC)).toBe(false);
  });
  test("a red framework suite fails and records nothing (container, and host when no engine)", () => {
    const r = run(["run"], { PYDFW_RC: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/framework fsr_playbooks\/tests is red/);
    expect(log().some((x) => /^python -m pytest/.test(x))).toBe(false);
    expect(run(["run"], { PYDFW_RC: "75", PY_RC: "1" }).code).not.toBe(0);
    expect(fs.existsSync(REC)).toBe(false);
  });
  test("no container engine for the framework suites (exit 75): both run on the host instead", () => {
    const r = run(["run"], { PYDFW_RC: "75" });
    expect(r.code).toBe(0);
    expect(log().filter((x) => /^python -m pytest/.test(x)).length).toBe(2);
  });
  test("red CI on any main fails; a CI run that never finishes fails after the wait", () => {
    expect(run(["run"], { CI_RED: "conn" }).out).toMatch(/CI on conn main is not green/);
    expect(run(["run"], { CI_PENDING: "aa" }).code).not.toBe(0);
    expect(fs.existsSync(REC)).toBe(false);
  });
});

describe("release-check: infrastructure failures are not red (Q13)", () => {
  // the container runner exits 75 for "no engine" and for "the image could not be built" (registry, DNS): never rc 1
  test("a container that cannot run (75) falls back to the host for the connector suite, with the parity env pointing at the release trees", () => {
    fs.mkdirSync(path.join(trees.root, "fortisoar-widget-harness"), { recursive: true });
    for (const w of ["agenticAssistant", "agenticAssistantMonitor"]) fs.mkdirSync(path.join(trees.root, "widgets-src", w), { recursive: true });
    fs.writeFileSync(path.join(T, "fakepy"), '#!/usr/bin/env bash\necho "python $* | cwd=$PWD | AW=$FSR_ALL_WIDGETS | WH=$FSR_WIDGET_HARNESS" >> "$CALLS"\nexit "${PY_RC:-0}"\n', { mode: 0o755 });
    const r = run(["run"], { PYD_RC: "75" });
    expect(r.code).toBe(0);
    const py = log().find((x) => /^python -m pytest/.test(x) && x.includes(`cwd=${trees.conn}`));
    expect(py).toContain(`AW=${trees.root}`);
    expect(py).toContain(`WH=${path.join(trees.root, "fortisoar-widget-harness")}`);
    expect(fs.readdirSync(REC).length).toBe(1);
  });
  test("the host fallback fails loudly (NOT RUN) and records nothing when the parity trees are missing", () => {
    const r = run(["run"], { PYD_RC: "75" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/NOT RUN/);
    expect(r.out).not.toMatch(/suite is red/);
    expect(log().some((x) => /^python -m pytest/.test(x))).toBe(false);
    expect(fs.existsSync(REC)).toBe(false);
  });
  test("a red host fallback is still red and records nothing", () => {
    fs.mkdirSync(path.join(trees.root, "fortisoar-widget-harness"), { recursive: true });
    for (const w of ["agenticAssistant", "agenticAssistantMonitor"]) fs.mkdirSync(path.join(trees.root, "widgets-src", w), { recursive: true });
    const r = run(["run"], { PYD_RC: "75", PY_RC: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/suite is red/);
    expect(fs.existsSync(REC)).toBe(false);
  });
  test("devloop_docker_py.sh: an image build that fails (pull, DNS) exits 75 as infrastructure, not the build's rc", () => {
    const bin = path.join(T, "fakebin"); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "docker"), '#!/usr/bin/env bash\n[ "$1" = info ] && exit 0\n[ "$1" = build ] && { cat >/dev/null; echo "dial tcp: lookup registry-1.docker.io: i/o timeout" >&2; exit 1; }\nexit 99\n', { mode: 0o755 });
    const repo = path.join(T, "pyrepo"); fs.mkdirSync(repo);
    const r = spawnSync("bash", [path.join(__dirname, "..", "..", "scripts", "devloop_docker_py.sh"), "framework", repo], {
      encoding: "utf8", timeout: 60000, env: { ...ENV, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.status).toBe(75);
    expect(`${r.stdout}${r.stderr}`).toMatch(/INFRASTRUCTURE/);
  });
});

describe("release-check verify (what make stable asks)", () => {
  test("refuses heads nobody checked, and refuses once any main moved", () => {
    expect(run(["verify", ...heads()]).code).toBe(1);
    expect(run(["run"]).code).toBe(0);
    expect(run(["verify", ...heads()]).code).toBe(0);
    fs.writeFileSync(path.join(trees.conn, "b.txt"), "b\n"); git(trees.conn, "add", "-A"); git(trees.conn, "commit", "-qm", "moved");
    const r = run(["verify", ...heads()]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/NOT passed on what these mains ship/);
  });
});

describe("release-check keys on what ships (package-inputs), not on the head", () => {
  const INPUTS = [
    "conn_main ship connector-fsr-agentic-assistant", "conn_main extra scripts",
    "fsr-playbook-framework ship fsr_playbooks",
    "agenticAssistant ship .", "agenticAssistantMonitor ship .",
    "fsr_all_widgets extra scripts", ""].join("\n");
  const commit = (d, file, body, msg = "m") => {
    fs.mkdirSync(path.dirname(path.join(d, file)), { recursive: true });
    fs.writeFileSync(path.join(d, file), body); git(d, "add", "-A"); git(d, "commit", "-qm", msg);
  };
  beforeEach(() => {
    commit(trees.root, ".github/package-inputs", INPUTS);
    commit(trees.conn, "connector-fsr-agentic-assistant/info.json", '{"version":"1.0.0"}\n');
    commit(trees.fw, "fsr_playbooks/x.py", "x = 1\n");
    expect(run(["run"]).code).toBe(0);
    expect(run(["verify", ...heads()]).code).toBe(0);
  });
  test("a tooling-only or fixture-only move on any main keeps the record valid", () => {
    commit(trees.conn, "scripts/changed_tests.sh", "# rule\n");
    commit(trees.conn, "tests/fixtures/eval.json", "{}\n");
    commit(trees.root, "scripts/door.sh", "# door\n");
    commit(trees.fw, "tooling/t.py", "t = 1\n");
    expect(run(["verify", ...heads()]).code).toBe(0);
  });
  test("a move on a shipped path (connector package, framework package, a widget, .github) invalidates it", () => {
    for (const [d, f] of [[trees.conn, "connector-fsr-agentic-assistant/op.py"], [trees.fw, "fsr_playbooks/x.py"],
                          [trees.aa, "widget/view.html"], [trees.mon, "README.md"], [trees.root, ".github/workflows/ci.yml"]]) {
      commit(d, f, `changed ${f}\n`);
      const r = run(["verify", ...heads()]);
      expect([f, r.code]).toEqual([f, 1]);
    }
  });
  test("carry: version-only bump commits carry the record forward; anything more is refused", () => {
    const old = heads().map((d) => d + "-old");
    for (const [i, d] of heads().entries()) execFileSync("git", ["clone", "-q", d, old[i]], { env: ENV });
    commit(trees.conn, "connector-fsr-agentic-assistant/info.json", '{"version":"1.0.1"}\n', "Bump to 1.0.1");
    expect(run(["verify", ...heads()]).code).toBe(1);
    const r = run(["carry", ...old, ...heads()]);
    expect(r.code).toBe(0);
    expect(run(["verify", ...heads()]).code).toBe(0);
    commit(trees.conn, "connector-fsr-agentic-assistant/op.py", "code\n", "Bump to 1.0.2");
    expect(run(["carry", ...heads().map((d) => d + "-old"), ...heads()]).out).toMatch(/more than a version bump/);
    commit(trees.conn, "scripts/x.sh", "x\n", "not a bump");
    expect(run(["carry", ...old, ...heads()]).code).toBe(1);
  });
});

describe("carry recognises a widget version bump by what changed, not by its message", () => {
  const INPUTS = ["conn_main ship connector-fsr-agentic-assistant", "agenticAssistant ship .", "agenticAssistantMonitor ship .", "fsr_all_widgets extra scripts", ""].join("\n");
  const commit = (d, files, msg) => {
    for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), body); }
    git(d, "add", "-A"); git(d, "commit", "-qm", msg);
  };
  // what the widget CLI's bump rewrites: info.json, both controllers (their names carry 1.4.8 as 148) and the tests naming them
  const widget = (v) => {
    const c = v.replace(/\./g, "");
    return { "widget/info.json": `{\n  "name": "w",\n  "version": "${v}",\n  "x": 1\n}\n`,
      "widget/view.controller.js": `.controller('w${c}DevCtrl', w${c}DevCtrl);\nfunction w${c}DevCtrl() { return 1; }\n`,
      "widget/edit.controller.js": `.controller('editW${c}DevCtrl', editW${c}DevCtrl);\n`,
      "tests/view.test.js": `const NAME = "w${c}DevCtrl";\n` };
  };
  let old;
  beforeEach(() => {
    commit(trees.root, { ".github/package-inputs": INPUTS }, "inputs");
    commit(trees.aa, widget("1.4.7"), "w");
    commit(trees.mon, widget("1.1.5"), "w");
    expect(run(["run"]).code).toBe(0);
    old = heads().map((d) => d + "-old");
    for (const [i, d] of heads().entries()) execFileSync("git", ["clone", "-q", d, old[i]], { env: ENV });
  });
  test("a widget bump (info.json, both controllers, the tests naming them) carries, whatever its commit message", () => {
    commit(trees.aa, widget("1.4.8"), "bump the assistant widget");
    commit(trees.mon, widget("1.1.6"), "Bump to 1.1.6");
    expect(run(["verify", ...heads()]).code).toBe(1);
    const r = run(["carry", ...old, ...heads()]);
    expect(r.out).toMatch(/carried over the version-only bumps/);
    expect(r.code).toBe(0);
    expect(run(["verify", ...heads()]).code).toBe(0);
  });
  test("a code change dressed as a bump (right message, a controller line that names no version) is refused", () => {
    const w = widget("1.4.8"); w["widget/view.controller.js"] += "fetchEverything();\n";
    commit(trees.aa, w, "Bump to 1.4.8");
    const r = run(["carry", ...old, ...heads()]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/does not name the version/);
    expect(run(["verify", ...heads()]).code).toBe(1);
  });
  test("a widget file outside the version files is refused even with a bump message", () => {
    const w = widget("1.4.8"); w["widget/view.html"] = "<b>new</b>\n";
    commit(trees.aa, w, "Bump to 1.4.8");
    expect(run(["carry", ...old, ...heads()]).out).toMatch(/more than a version bump/);
  });
  test("a root repo that moved at all is not carried", () => {
    commit(trees.root, { "scripts/x.sh": "x\n" }, "Bump to 9.9.9");
    expect(run(["carry", ...old, ...heads()]).code).toBe(1);
  });
});

describe("wiring", () => {
  const gather = () => STABLE.slice(STABLE.indexOf("gather() {"), STABLE.indexOf("blocked() {"));
  test("make stable verifies the record before it guards or installs, except for --build-only", () => {
    const g = gather();
    expect(g).toMatch(/if \(\( ! BUILD_ONLY \)\); then[\s\S]*release_check\.sh|RC_SH" verify/);
    expect(g.indexOf('"$RC_SH" verify')).toBeGreaterThan(0);
    expect(g.indexOf('"$RC_SH" verify')).toBeLessThan(g.indexOf("stable_guard.py"));
    expect(g.indexOf("if (( ! BUILD_ONLY )); then")).toBeLessThan(g.indexOf('"$RC_SH" verify'));
    expect(STABLE.indexOf("stable_pass\n")).toBeLessThan(STABLE.indexOf('stable_install.py" ${ARGS'));
  });
  test("a record that is missing blocks the install (the report names make release-check)", () => {
    expect(STABLE).toMatch(/release-check has not passed[^\n]*Run: make release-check/);
    expect(STABLE).toMatch(/blocked; then report; exit 1; fi/);
  });
  test("make release-check exists", () => {
    expect(MAKEFILE).toMatch(/^release-check:.*\n\t@\$\(RFM\) release_check\.sh run/m);
  });
});
