"use strict";
// scripts/door.sh: the two front doors (make check, make ship). Real throwaway git
// repos with a bare remote, a stub `make` that records what the door asked for, and
// the real promote classifier (.github/package-inputs). Nothing here touches a box.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const DOOR = process.env.DOOR_UNDER_TEST || path.join(ROOT, "scripts", "door.sh");
let T, ENV, LOG, W;

// A box.sh stand-in with the real one's surface the door uses: --list, --role, --lease, --leases, --need. Leases are files
// in $LEASE_DIR holding the holder; a lease is refused when another holder has it, as the real one does.
// FREE_AFTER=<n> frees every lease on the n-th --lease call (a box another agent gave back while we waited).
const BOX_STUB = [
  "#!/usr/bin/env bash",
  'L="${LEASE_DIR:-/nonexistent}"; mkdir -p "$L"; me="${FSR_LEASE_HOLDER:-}"',
  'echo "box.sh $* | holder=$me BOX=${BOX:-}" >> "$DOOR_LOG.box"',
  'take() { f="$L/$1"; if [ -s "$f" ] && [ "$(cat "$f")" != "$me" ]; then echo "box lease: BOX=$1 is held by $(cat "$f")" >&2; return 2; fi; echo "$me" > "$f"; }',
  'case "$1" in',
  '  --list) echo "159 mssp 92 soar-ga 81"; exit 0 ;;',
  '  --role) if [ -n "${NO_EXP:-}" ]; then echo stable; else case "$2" in 92|soar-ga|mssp) echo experimental ;; *) echo stable ;; esac; fi; exit 0 ;;',
  '  --lease) n=$(cat "$L/.tries" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$L/.tries"',
  '           if [ -n "${FREE_AFTER:-}" ] && [ "$n" -ge "$FREE_AFTER" ]; then for f in "$L"/*; do [ -f "$f" ] && rm -f "$f"; done; fi',
  '           take "$2"; exit $? ;;',
  '  --leases) for f in "$L"/*; do [ -s "$f" ] && echo "$(basename "$f")  held by $(cat "$f") until 12:00:00 (gen 1)"; done; exit 0 ;;',
  '  --need) [ "${BOX_RC:-0}" = 0 ] || { echo "box is stable" >&2; exit 2; }; [ -z "${BOX:-}" ] || take "$BOX" || exit 2; exit 0 ;;',
  "esac",
  "exit 0",
  "",
].join("\n");

const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: ENV, encoding: "utf8" }).trim();
const write = (dir, rel, body) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
const boxlog = () => { try { return fs.readFileSync(`${LOG}.box`, "utf8").split("\n").filter(Boolean); } catch { return []; } };
const log = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean) : []);

// A repo named like the real one (the door and promote key on the main checkout's name).
function repo(name, files) {
  const dir = path.join(T, name);
  const bare = path.join(T, `${name}.remote.git`);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { env: ENV });
  git(dir, "init", "-q", "-b", "main");
  for (const [f, b] of Object.entries(files)) write(dir, f, b);
  git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "base");
  git(dir, "remote", "add", "origin", bare); git(dir, "push", "-q", "-u", "origin", "main");
  return { dir, bare };
}
const branch = (dir, name, files, msg = "change") => {
  git(dir, "switch", "-q", "-c", name);
  for (const [f, b] of Object.entries(files)) write(dir, f, b);
  git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", msg);
};
const remoteHas = (bare, br) => { try { execFileSync("git", ["-C", bare, "rev-parse", "--verify", "-q", `refs/heads/${br}`], { env: ENV }); return true; } catch { return false; } };

// The ship pool: 92 and soar-ga carry ship_pool = true; "mssp" is experimental but not in the pool.
function REG() {
  const f = path.join(T, "instances.toml");
  if (!fs.existsSync(f)) fs.writeFileSync(f, '[instances.92]\nrole = "experimental"\nship_pool = true\n[instances.soar-ga]\nrole = "experimental"\nship_pool = true\n[instances.mssp]\nrole = "experimental"\n');
  return f;
}
function door(mode, env = {}) {
  const r = spawnSync("bash", [DOOR, mode], {
    cwd: T, encoding: "utf8", timeout: 60000,
    env: { ...ENV, FROM_TREE: "1", FSR_TOOL_HOME: ROOT, DOOR_MAKE: W.make, DOOR_LOG: LOG, FSR_LIVE_SANITY_DIR: path.join(T, "stamps"), PYFSR_INSTANCES: REG(),
           FSR_LAP_LEDGER: path.join(T, "laps.tsv"), LEASE_DIR: path.join(T, "leases"), CONN_REPO: W.conn.dir, FSR_FRAMEWORK_REPO: W.fw.dir, DOOR_REPO: W.conn.dir, DOOR_ENGINE: "up", DOOR_PY_DOCKER: path.join(T, "fakepydock"), DOOR_TYPES_PY: path.join(T, "fakepy"), ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "door-")));
  fs.writeFileSync(path.join(T, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
  ENV = { ...process.env, FULL: "", GIT_CONFIG_GLOBAL: path.join(T, "gitconfig"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "CLAUDECODE", "AGENT_TREE", "DOOR_REPO", "BOX", "DRY_RUN", "FSR_LEASE_HOLDER", "DOOR_DOCKER"]) delete ENV[k];
  LOG = path.join(T, "make.log");
  const make = path.join(T, "fakemake");
  fs.writeFileSync(make, `#!/usr/bin/env bash
echo "make $* | FSR_SRC=\${FSR_SRC:-} PROMOTE_DRY_RUN=\${PROMOTE_DRY_RUN:-} CONN_REPO=\${CONN_REPO:-} SKIPCI=\${PROMOTE_SKIP_CI:-} PER=\${PREPUSH_PER_CHANGE:-} DEFER=\${PROMOTE_CI_DEFER:-} RERUN=\${PROMOTE_CI_RERUN:-} HOLDER=\${FSR_LEASE_HOLDER:-}" >> "$DOOR_LOG"
if [ -n "\${DOOR_FAIL:-}" ] && [[ "$*" == *"$DOOR_FAIL"* ]]; then exit "\${DOOR_FAIL_RC:-1}"; fi
# DOOR_FAIL_DRY / DOOR_FAIL_REAL: fail a promote of the matching repo only in its dry run / only when it really merges
if [ -n "\${DOOR_FAIL_DRY:-}" ] && [ -n "\${PROMOTE_DRY_RUN:-}" ] && [[ "$*" == *"promote"*"$DOOR_FAIL_DRY"* ]]; then exit 1; fi
if [ -n "\${DOOR_FAIL_REAL:-}" ] && [ -z "\${PROMOTE_DRY_RUN:-}" ] && [[ "$*" == *"promote"*"$DOOR_FAIL_REAL"* ]]; then exit 1; fi
if [[ "$*" == *local-chat* ]]; then   # the report local-chat-report.py prints; DOOR_CHAT picks what the model did
  case "\${DOOR_CHAT:-good}" in
    good) echo "local-chat: tools called: get_record, lookup"; T=400; echo "local-chat: verdict card: malicious; cards: ['verdict_card']" ;;
    silent) echo "local-chat: tools called: none"; T=0; echo "local-chat: verdict card: none; cards: []" ;;
    chatty) echo "local-chat: tools called: none"; T=300; echo "local-chat: verdict card: none; cards: []" ;;
    nocard) echo "local-chat: tools called: get_record"; T=300; echo "local-chat: verdict card: none; cards: []" ;;
    noreport) ;;
    leak) echo "local-chat: tools called: none"; T=0; echo "local-chat: verdict card: none; cards: []"
          ( exec sleep 100 ) & ;;   # a sidecar that outlives the turn and keeps the inherited stdout open
  esac
  if [ -n "\${OUT:-}" ]; then mkdir -p "$OUT"; { echo "**Assistant:**"; echo; [ "\${T:-0}" -gt 0 ] && echo "some answer"; echo; } > "$OUT/transcript.md"; fi
  echo "TIMEOUT=\${TIMEOUT:-unset}" >> "$DOOR_LOG"
fi
exit 0
`, { mode: 0o755 });
  // The container runner every door run sees by default: it records the call and answers 75 (no engine), so the host path runs.
  fs.writeFileSync(path.join(T, "fakepydock"), `#!/usr/bin/env bash\necho "pydocker $* | FW=$DEVLOOP_FRAMEWORK_DIR RUN=$DEVLOOP_RUN" >> "$DOOR_LOG"\nrc="\${PYD_RC:-75}"; [ -n "$DEVLOOP_RUN" ] && [ "$rc" = 5 ] && rc=0\nexit "$rc"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(T, "fakepy"), `#!/usr/bin/env bash\necho "python $* | PYTHONPATH=$PYTHONPATH | cwd=$PWD" >> "$DOOR_LOG"\nexit "\${PY_RC:-0}"\n`, { mode: 0o755 });
  const conn = repo("conn_main", {
    "connector-fsr-agentic-assistant/a.py": "A = 1\n", "scripts/dev_push_deps.sh": "#!/bin/sh\n", "README.md": "r\n",
    "connector-fsr-agentic-assistant/info.json": '{\n  "name": "connector-x",\n  "version": "0.6.23",\n  "category": "utilities"\n}\n',
    "connector-fsr-agentic-assistant/release_notes.md": "# Release notes\n\n## 0.6.23 (2026-01-01)\n\n- older\n",
    // stands in for the connector's scripts/preflight_version.py (the door reuses its apply_bump)
    "scripts/preflight_version.py": "def apply_bump(v, bump):\n    a, b, c = [int(x) for x in v.split('.')]\n    return {'major': f'{a+1}.0.0', 'minor': f'{a}.{b+1}.0', 'patch': f'{a}.{b}.{c+1}'}[bump]\n",
    "tests/test_a.py": "from a import A\n",
    // the connector's own selection is tested in the connector; here it only has to be called with the changed files on stdin
    "scripts/changed_tests.sh": "#!/usr/bin/env bash\ncat >/dev/null; echo tests/test_a.py\n",
    "scripts/dev_env.sh": `#!/usr/bin/env bash\necho "${path.join(T, "fakepy")}"\n`,
    "scripts/box.sh": BOX_STUB,
  });
  const fw = repo("fsr-playbook-framework", { "fsr_playbooks/llm/loop.py": "x = 1\n", "fsr_playbooks/tests/test_loop.py": "import loop\n", "README.md": "r\n",
    // stands in for the framework CI definition (scripts/ci_suite.sh types = mypy + the ratchet); logs PY and exits TYPES_RC
    "scripts/ci_suite.sh": '#!/usr/bin/env bash\necho "ci_suite $* | PY=$PY" >> "$DOOR_LOG"\nexit "${TYPES_RC:-0}"\n' });
  W = { make, conn, fw };
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

describe("make check", () => {
  test("runs the connector's mapped tests (shell-heavy left to CI), the tool sweep, and local-chat when the agent loop changed", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const r = door("check", { FULL: "1" });
    expect(r.code).toBe(0);
    const l = log();
    expect(l.some((x) => /^make -C \S+ test PYTEST_ARGS=-m 'not shell' --disable-warnings tests\/test_a\.py/.test(x.split(" | ")[0]))).toBe(true);
    expect(l.some((x) => /^make -C \S+ tool-sweep/.test(x))).toBe(true);
    expect(l.some((x) => /local-chat(-docker)? BUNDLE=ka_c2_beacon/.test(x))).toBe(true);
  });

  describe("the per-change loop leaves the slow parts (widget e2e, local-chat) to the batch gate (FULL=1)", () => {
    const widget = () => {
      const w = repo("widgets-src/mywidget", { "widget/info.json": "{}\n", "widget/view.html": "<p>a</p>\n", "widget/a.js": "a\n" });
      branch(w.dir, "feat/w", { "widget/view.html": "<p>b</p>\n" });
      return w;
    };
    test("a widget markup change runs its unit tests but no e2e, and says e2e is deferred", () => {
      const w = widget();
      const r = door("check", { DOOR_REPO: w.dir });
      expect(r.code).toBe(0);
      expect(log().some((x) => /test-docker WIDGET=mywidget/.test(x))).toBe(true);
      expect(log().some((x) => /test-e2e-spec/.test(x))).toBe(false);
      expect(r.out).toMatch(/e2e is part of the batch gate/);
    });
    test("FULL=1 runs the widget e2e in the Playwright container; no engine (rc 2) falls back to the host with a loud note; DOOR_DOCKER=0 is the host", () => {
      const w = widget();
      let r = door("check", { DOOR_REPO: w.dir, FULL: "1" });
      expect(r.code).toBe(0);
      expect(log().some((x) => /test-docker WIDGET=mywidget/.test(x))).toBe(true);
      expect(log().some((x) => /^make -C \S+ test-e2e-docker WIDGET=mywidget WIDGETS_SRC=\S+/.test(x))).toBe(true);
      expect(log().some((x) => /test-e2e-spec/.test(x))).toBe(false);
      fs.writeFileSync(LOG, "");
      r = door("check", { DOOR_REPO: w.dir, FULL: "1", DOOR_ENGINE: "down" });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/no container engine .* running the widget e2e on the HOST/);
      expect(log().some((x) => /test-e2e-spec WIDGET=mywidget/.test(x))).toBe(true);
      fs.writeFileSync(LOG, "");
      door("check", { DOOR_REPO: w.dir, FULL: "1", DOOR_DOCKER: "0" });
      expect(log().some((x) => /test-e2e-docker/.test(x))).toBe(false);
      expect(log().some((x) => /test-e2e-spec WIDGET=mywidget/.test(x))).toBe(true);
    });
    test("a red e2e container run fails the door and does not retry on the host", () => {
      const w = widget();
      const r = door("check", { DOOR_REPO: w.dir, FULL: "1", DOOR_FAIL: "test-e2e-docker", DOOR_FAIL_RC: "2" });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/FAILED.*e2e \(container\)/);
      expect(log().some((x) => /test-e2e-spec/.test(x))).toBe(false);
    });
    test("widget unit tests go to the container by default; no engine (rc 2) falls back to the host with a loud note; DOOR_DOCKER=0 is the host", () => {
      const w = widget();
      let r = door("check", { DOOR_REPO: w.dir });
      expect(r.code).toBe(0);
      expect(log().some((x) => /^make -C \S+ test-docker WIDGET=mywidget WIDGETS_SRC=\S+/.test(x))).toBe(true);
      expect(log().some((x) => /test-unit WIDGET=mywidget/.test(x))).toBe(false);
      fs.writeFileSync(LOG, "");
      r = door("check", { DOOR_REPO: w.dir, DOOR_ENGINE: "down" });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/no container engine .* running the widget unit tests on the HOST/);
      expect(log().some((x) => /test-unit WIDGET=mywidget/.test(x))).toBe(true);
      fs.writeFileSync(LOG, "");
      door("check", { DOOR_REPO: w.dir, DOOR_DOCKER: "0" });
      expect(log().some((x) => /test-docker/.test(x))).toBe(false);
      expect(log().some((x) => /test-unit WIDGET=mywidget/.test(x))).toBe(true);
    });
    test("a red container run fails the door (not a host retry)", () => {
      const w = widget();
      const r = door("check", { DOOR_REPO: w.dir, DOOR_FAIL: "test-docker", DOOR_FAIL_RC: "2" });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/FAILED.*unit \(container\)/);
      expect(log().some((x) => /test-unit WIDGET=mywidget/.test(x))).toBe(false);
    });
    test("local-chat runs in the container by default, even where the host has no harness; no engine (rc 2) falls back to the host with a loud note; DOOR_DOCKER=0 is the host", () => {
      branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
      let r = door("check", { FULL: "1" });
      expect(r.code).toBe(0);
      expect(log().some((x) => /^make -C \S+ local-chat-docker BUNDLE=ka_c2_beacon/.test(x))).toBe(true);
      expect(log().some((x) => /^make -C \S+ local-chat BUNDLE=/.test(x))).toBe(false);
      fs.writeFileSync(LOG, "");
      r = door("check", { FULL: "1", DOOR_ENGINE: "down" });
      expect(r.out).toMatch(/no container engine .* running local-chat on the HOST/);
      expect(log().some((x) => /^make -C \S+ local-chat BUNDLE=ka_c2_beacon/.test(x))).toBe(true);
      fs.writeFileSync(LOG, "");
      door("check", { FULL: "1", DOOR_DOCKER: "0" });
      expect(log().some((x) => /local-chat-docker/.test(x))).toBe(false);
      expect(log().some((x) => /^make -C \S+ local-chat BUNDLE=ka_c2_beacon/.test(x))).toBe(true);
    });
    test("a red container local-chat fails the door and is not retried on the host", () => {
      branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
      const r = door("check", { FULL: "1", DOOR_FAIL: "local-chat-docker", DOOR_FAIL_RC: "2" });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/FAILED.*local-chat ka_c2_beacon/);
      expect(log().some((x) => /^make -C \S+ local-chat BUNDLE=/.test(x))).toBe(false);
    });
    test("an agent-loop diff runs no local-chat per change, and names it as deferred; FULL=1 runs it", () => {
      branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
      const r = door("check");
      expect(r.code).toBe(0);
      expect(log().some((x) => /local-chat/.test(x))).toBe(false);
      expect(log().some((x) => /^make -C \S+ test PYTEST_ARGS=/.test(x))).toBe(true);
      expect(r.out).toMatch(/local-chat is part of the batch gate/);
    });
  });

  describe("the whole per-change gate runs in the container by default; the host is the explicit fallback", () => {
    test("connector: the tool sweep goes to the container (no host make tool-sweep); no engine (75) falls back to the host make", () => {
      branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
      let r = door("check", { PYD_RC: "0" });
      expect(r.code).toBe(0);
      expect(log().some((x) => /^pydocker connector .*RUN=tool-sweep$/.test(x))).toBe(true);
      expect(log().some((x) => /^make -C \S+ tool-sweep/.test(x))).toBe(false);
      fs.writeFileSync(LOG, "");
      r = door("check");   // fakepydock answers 75: no engine
      expect(log().some((x) => /^make -C \S+ tool-sweep/.test(x))).toBe(true);
    });
    test("connector: a red container tool sweep fails the door", () => {
      branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
      const r = door("check", { PYD_RC: "1" });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/FAILED.*tool-sweep/);
    });
    test("framework: the type gate (mypy + ratchet) goes to the container; red fails; no engine (75) runs ci_suite on the host", () => {
      branch(W.fw.dir, "feat/x", { "fsr_playbooks/llm/loop.py": "x = 2\n" });
      let r = door("check", { DOOR_REPO: W.fw.dir, PYD_RC: "0" });
      expect(r.code).toBe(0);
      expect(log().some((x) => /^pydocker framework .*RUN=types$/.test(x))).toBe(true);
      expect(log().some((x) => /^ci_suite types/.test(x))).toBe(false);
      fs.writeFileSync(LOG, "");
      r = door("check", { DOOR_REPO: W.fw.dir, PYD_RC: "1" });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/FAILED.*mypy \+ ratchet/);
      fs.writeFileSync(LOG, "");
      r = door("check", { DOOR_REPO: W.fw.dir });
      expect(log().some((x) => /^ci_suite types/.test(x))).toBe(true);
    });
    test("FULL=1 on a connector agent-loop diff and a widget markup diff leaves nothing on the host: no host pytest, jest, e2e, sweep or local-chat", () => {
      branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
      let r = door("check", { FULL: "1", PYD_RC: "0" });
      expect(r.code).toBe(0);
      const w = repo("widgets-src/mywidget", { "widget/info.json": "{}\n", "widget/view.html": "<p>a</p>\n" });
      branch(w.dir, "feat/w", { "widget/view.html": "<p>b</p>\n" });
      r = door("check", { FULL: "1", DOOR_REPO: w.dir });
      expect(r.code).toBe(0);
      const host = log().filter((x) => /^python -m pytest|^make -C \S+ (test PYTEST_ARGS|tool-sweep|test-unit|test-e2e-spec|local-chat BUNDLE)/.test(x));
      expect(host).toEqual([]);
      expect(log().some((x) => /local-chat-docker/.test(x))).toBe(true);
      expect(log().some((x) => /test-e2e-docker/.test(x))).toBe(true);
    });
  });

  describe("scoped pytest runs in the Linux container when an engine answers", () => {
    const connBranch = () => branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const pyHost = () => log().filter((x) => /^python -m pytest/.test(x));
    test("connector: the mapped tests go to the container with the framework checkout, WITHOUT the shell-test exclusion, and not to the host", () => {
      connBranch();
      const r = door("check", { PYD_RC: "0" });
      expect(r.code).toBe(0);
      const c = log().find((x) => /^pydocker connector /.test(x));
      expect(c).toContain(`connector ${W.conn.dir} --disable-warnings tests/test_a.py`);
      expect(c).not.toContain("not shell");
      expect(c).toContain(`FW=${W.fw.dir}`);
      expect(log().some((x) => /^make -C \S+ test PYTEST_ARGS/.test(x))).toBe(false);
    });
    test("connector: a red container run fails the door; no engine (75) and DOOR_DOCKER=0 run the host command with the old exclusion", () => {
      connBranch();
      expect(door("check", { PYD_RC: "1" }).out).toMatch(/check FAILED: conn_main pytest: tests\/test_a\.py/);
      for (const env of [{ PYD_RC: "75" }, { PYD_RC: "0", DOOR_DOCKER: "0" }]) {
        fs.writeFileSync(LOG, "");
        expect(door("check", env).code).toBe(0);
        expect(log().some((x) => /^make -C \S+ test PYTEST_ARGS=-m 'not shell' --disable-warnings tests\/test_a\.py/.test(x))).toBe(true);
      }
    });
    test("connector: nothing collected (5) in the container is NOT RUN, not a pass", () => {
      connBranch();
      const r = door("check", { PYD_RC: "5" });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/NOT RUN: conn_main: pytest collected nothing/);
    });
    test("framework: one container call per suite with the marker filter, never the host pytest; no engine falls back to the host", () => {
      git(W.fw.dir, "switch", "-q", "-c", "feat/x");
      write(W.fw.dir, "tooling/tests/test_t.py", "import loop\n"); write(W.fw.dir, "fsr_playbooks/llm/loop.py", "x = 2\n");
      git(W.fw.dir, "add", "-A"); git(W.fw.dir, "commit", "-qm", "both suites");
      const r = door("check", { DOOR_REPO: W.fw.dir, PYD_RC: "0" });
      expect(r.code).toBe(0);
      const c = log().filter((x) => /^pydocker framework /.test(x) && /RUN=$/.test(x));
      expect(c).toHaveLength(2);
      expect(c.filter((x) => /-m not live and not slow .*tooling\/tests\/test_t\.py/.test(x))).toHaveLength(1);
      expect(c.filter((x) => /-m not live and not slow .*fsr_playbooks\/tests\/test_loop\.py/.test(x))).toHaveLength(1);
      expect(pyHost()).toHaveLength(0);
      fs.writeFileSync(LOG, "");
      expect(door("check", { DOOR_REPO: W.fw.dir, PYD_RC: "75" }).code).toBe(0);
      expect(pyHost()).toHaveLength(2);
    });
    test("framework: a red container run fails the door", () => {
      branch(W.fw.dir, "feat/x", { "fsr_playbooks/llm/loop.py": "x = 2\n" });
      const r = door("check", { DOOR_REPO: W.fw.dir, PYD_RC: "1" });
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/FAILED: .*pytest \(fsr_playbooks\/tests\)/);
    });
  });

  describe("a local-chat that did nothing is never a pass", () => {
    const run = (chat, env = {}) => { branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" }); return door("check", { DOOR_CHAT: chat, FULL: "1", ...env }); };
    test("a good turn passes and the turn is bounded by a timeout well under local-chat's 600s default", () => {
      const r = run("good");
      expect(r.code).toBe(0);
      expect(r.out).not.toMatch(/NOT RUN: conn_main: local-chat/);
      const t = log().find((x) => /^TIMEOUT=/.test(x));
      expect(Number(t.split("=")[1])).toBeLessThanOrEqual(300);
    });
    test("no tools and no answer (timeout or dead gateway) is NOT RUN with the reason, not 'check passed'", () => {
      const r = run("silent");
      expect(r.out).toMatch(/NOT RUN: conn_main: local-chat ka_c2_beacon: the model gave no answer/);
      expect(r.out).toMatch(/NOT RUN/);
    });
    test("a model that answered but called no tools fails", () => {
      const r = run("chatty");
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/FAILED conn_main local-chat ka_c2_beacon: the model answered but called no tools/);
    });
    test("tools ran but no verdict card on a triage bundle fails", () => {
      const r = run("nocard");
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/no verdict card/);
    });
    test("no report at all is NOT RUN", () => {
      expect(run("noreport").out).toMatch(/NOT RUN: conn_main: local-chat ka_c2_beacon: no report was produced/);
    });
    test("a child that outlives local-chat and holds its stdout does not hang the door, and is killed", () => {
      const t0 = Date.now();
      const r = run("leak", { DOOR_CHAT_TIMEOUT: "5", DOOR_CHAT_GRACE: "5" });
      expect(Date.now() - t0).toBeLessThan(30000);
      expect(r.out).toMatch(/NOT RUN: conn_main: local-chat ka_c2_beacon: the model gave no answer/);
      expect(r.out).toMatch(/tools called: none/);
      const alive = spawnSync("pgrep", ["-f", "sleep 100"], { encoding: "utf8" }).stdout.trim();
      expect(alive).toBe("");
    });
    test("DOOR_CHAT_TIMEOUT overrides the bound", () => {
      run("good", { DOOR_CHAT_TIMEOUT: "77" });
      expect(log()).toContain("TIMEOUT=77");
    });
  });

  test("a diff outside the agent loop runs no local-chat, and a diff no test maps to is reported NOT RUN, not passed", () => {
    branch(W.conn.dir, "feat/x", { "README.md": "changed\n" });
    fs.writeFileSync(path.join(W.conn.dir, "scripts/changed_tests.sh"), "#!/usr/bin/env bash\ncat >/dev/null\n");
    git(W.conn.dir, "commit", "-qam", "no tests map");
    const r = door("check");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/NOT RUN: conn_main: no pytest file maps to this diff/);
    expect(r.out).toMatch(/1 part\(s\) NOT RUN|part\(s\) NOT RUN/);
    expect(log().some((x) => /local-chat/.test(x))).toBe(false);
  });

  test("a failing test makes the door fail and names it", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const r = door("check", { DOOR_FAIL: "PYTEST_ARGS" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/check FAILED: conn_main pytest/);
  });

  test("a framework diff in the agent loop runs local-chat; a sweep spec in the diff picks its bundle", () => {
    branch(W.fw.dir, "feat/x", { "fsr_playbooks/llm/loop.py": "x = 2\n" });
    const r = door("check", { DOOR_REPO: W.fw.dir, FULL: "1" });
    expect(r.code).toBe(0);
    expect(log().some((x) => /local-chat(-docker)? BUNDLE=ka_c2_beacon/.test(x))).toBe(true);
    expect(log().some((x) => /^python -m pytest .*fsr_playbooks\/tests\/test_loop\.py/.test(x))).toBe(true);
    git(W.conn.dir, "switch", "-q", "-c", "feat/y");
    write(W.conn.dir, "scripts/conversations/sweep/my_row.json", "{}\n"); write(W.conn.dir, "connector-fsr-agentic-assistant/a.py", "A = 3\n");
    git(W.conn.dir, "add", "-A"); git(W.conn.dir, "commit", "-qm", "row");
    fs.writeFileSync(LOG, "");
    door("check", { FULL: "1" });
    expect(log().some((x) => /local-chat(-docker)? BUNDLE=my_row/.test(x))).toBe(true);
  });

  test("a connector checked out under another name (its real main checkout is fsr-playbook-builder) is still the connector", () => {
    const moved = path.join(T, "fsr-playbook-builder");
    fs.renameSync(W.conn.dir, moved); W.conn.dir = moved;
    branch(moved, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const r = door("check", { CONN_REPO: moved, DOOR_REPO: moved });
    expect(r.code).toBe(0);
    expect(r.out).not.toMatch(/no check is defined/);
    expect(log().some((x) => /tool-sweep/.test(x))).toBe(true);
  });

  test("uncommitted and untracked work is checked too, not only commits", () => {
    git(W.conn.dir, "switch", "-q", "-c", "feat/x");
    write(W.conn.dir, "connector-fsr-agentic-assistant/new_mod.py", "Z = 1\n");   // untracked, uncommitted
    const r = door("check");
    expect(r.out).toMatch(/1 file\(s\) changed/);
    expect(log().some((x) => /tool-sweep/.test(x))).toBe(true);
  });
});

describe("make check: suites and worktrees", () => {

  describe("framework type gate (mypy + ratchet)", () => {
    const typeRuns = () => log().filter((x) => /^ci_suite types/.test(x));
    test("a diff that touches framework python runs scripts/ci_suite.sh types with the gate interpreter", () => {
      branch(W.fw.dir, "feat/x", { "fsr_playbooks/llm/loop.py": "x = 2\n" });
      const r = door("check", { DOOR_REPO: W.fw.dir });
      expect(r.code).toBe(0);
      expect(typeRuns()).toHaveLength(1);
      expect(typeRuns()[0]).toMatch(/PY=\S*fakepy$/);
    });
    test("a red type gate fails the door (a new type error must not pass make check)", () => {
      branch(W.fw.dir, "feat/x", { "fsr_playbooks/llm/loop.py": "x = 2\n" });
      const r = door("check", { DOOR_REPO: W.fw.dir, TYPES_RC: "1" });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/check FAILED: .*mypy \+ ratchet/);
    });
    test("a framework diff with no python (a workflow file) does not run the type gate", () => {
      branch(W.fw.dir, "feat/x", { ".github/workflows/ci.yml": "name: CI\n" });
      door("check", { DOOR_REPO: W.fw.dir });
      expect(typeRuns()).toHaveLength(0);
    });
  });
  test("the framework's tooling tests and fsr_playbooks tests run in separate pytest processes, never one", () => {
    git(W.fw.dir, "switch", "-q", "-c", "feat/x");
    write(W.fw.dir, "tooling/tests/test_t.py", "import loop\n");
    write(W.fw.dir, "fsr_playbooks/llm/loop.py", "x = 2\n");   // both suites import `loop`
    git(W.fw.dir, "add", "-A"); git(W.fw.dir, "commit", "-qm", "both suites");
    const r = door("check", { DOOR_REPO: W.fw.dir });
    expect(r.code).toBe(0);
    const runs = log().filter((x) => /^python -m pytest /.test(x));
    expect(runs).toHaveLength(2);
    expect(runs.filter((x) => /tooling\/tests\/test_t\.py/.test(x))).toHaveLength(1);
    expect(runs.filter((x) => /fsr_playbooks\/tests\/test_loop\.py/.test(x))).toHaveLength(1);
    for (const x of runs) expect(/tooling\/tests/.test(x) && /fsr_playbooks\/tests/.test(x)).toBe(false);
  });

  // A root worktree of a checkout whose harness is set up (node_modules, local-chat python).
  function rootWorktree({ shared = true, sameLock = true } = {}) {
    const main = path.join(T, "fsr_all_widgets"), wt = path.join(T, "root_wt");
    fs.mkdirSync(main, { recursive: true });
    git(main, "init", "-q", "-b", "main");
    write(main, "fortisoar-widget-harness/pnpm-lock.yaml", "lock: 1\n");
    write(main, "README.md", "r\n");
    git(main, "add", "-A"); git(main, "commit", "-qm", "base");
    git(main, "worktree", "add", "-q", wt, "-b", "wt");
    if (!sameLock) write(wt, "fortisoar-widget-harness/pnpm-lock.yaml", "lock: 2\n");
    if (shared) {
      fs.mkdirSync(path.join(main, "fortisoar-widget-harness/node_modules"), { recursive: true });
      fs.mkdirSync(path.join(main, "fortisoar-widget-harness/.venv-localdev"), { recursive: true });
    }
    fs.symlinkSync(path.join(ROOT, "scripts"), path.join(wt, "scripts"));
    return { main, wt };
  }
  const agentLoopBranch = () => branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });

  test("local-chat from a root worktree reuses the shared checkout's node_modules and local-chat python", () => {
    const { wt } = rootWorktree();
    agentLoopBranch();
    const r = door("check", { FSR_TOOL_HOME: wt, FULL: "1", DOOR_DOCKER: "0" });
    expect(r.code).toBe(0);
    expect(log().some((x) => /local-chat BUNDLE=/.test(x))).toBe(true);
    expect(fs.lstatSync(path.join(wt, "fortisoar-widget-harness/node_modules")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(wt, "fortisoar-widget-harness/.venv-localdev")).isSymbolicLink()).toBe(true);
  });

  test.each([["the shared checkout has no node_modules", { shared: false }], ["the lockfile differs", { sameLock: false }]])(
    "a worktree that cannot be set up reports local-chat NOT RUN with the reason, and does not fail (%s)", (_n, opts) => {
      rootWorktree(opts);
      agentLoopBranch();
      const r = door("check", { FSR_TOOL_HOME: path.join(T, "root_wt"), FULL: "1", DOOR_DOCKER: "0" });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/NOT RUN: conn_main: local-chat ka_c2_beacon: the harness is not set up/);
      expect(log().some((x) => /local-chat/.test(x))).toBe(false);
    });
  describe("root jest selection", () => {
    const rootRepo = () => repo("root_main", {
      "fortisoar-widget-harness/jest.config.js": 'const TOOLING_SUITES = [\n  "promoteGate", "door",\n  // a comment\n  "cardKeyParity",\n];\n',
      "fortisoar-widget-harness/tests/promoteGate.test.js": "// mentions promote.sh\n",
      "fortisoar-widget-harness/tests/other.test.js": "// mentions promote.sh\n",
      "scripts/promote.sh": "#!/bin/sh\n",
    });
    const run = (env = {}) => { const r = rootRepo(); branch(r.dir, "feat/x", { "scripts/promote.sh": "#!/bin/sh\n# x\n" }); return door("check", { DOOR_REPO: r.dir, ...env }); };

    test("every jest file goes to the container, tooling or not; only the files that read widget checkouts stay on the host", () => {
      const r = run();
      expect(r.code).toBe(0);
      expect(log().some((x) => /make -C \S+ test-docker TESTS=other\.test\.js promoteGate\.test\.js /.test(x))).toBe(true);
      expect(log().some((x) => /test-unit/.test(x))).toBe(false);
    });

    test("a jest file that reads the widget checkouts (not in the container) stays on the host", () => {
      const r = rootRepo(); branch(r.dir, "feat/x", { "scripts/promote.sh": "#!/bin/sh\n# x\n", "fortisoar-widget-harness/tests/cardDomCoverage.test.js": "// x\n" });
      expect(door("check", { DOOR_REPO: r.dir }).code).toBe(0);
      expect(log().some((x) => /test-docker TESTS=\S*cardDomCoverage/.test(x))).toBe(false);
      expect(log().some((x) => /test-unit FULL=1 TESTS=cardDomCoverage\.test\.js /.test(x))).toBe(true);
    });

    test.each(["cardKeyParity", "fixtureAudit"])("%s reads the real widget source and fixtures (absent in the container), so it stays on the host", (name) => {
      const r = rootRepo(); branch(r.dir, "feat/x", { "scripts/promote.sh": "#!/bin/sh\n# x\n", [`fortisoar-widget-harness/tests/${name}.test.js`]: "// x\n" });
      expect(door("check", { DOOR_REPO: r.dir }).code).toBe(0);
      expect(log().some((x) => new RegExp(`test-docker TESTS=\\S*${name}`).test(x))).toBe(false);
      expect(log().some((x) => new RegExp(`test-unit FULL=1 TESTS=${name}\\.test\\.js `).test(x))).toBe(true);
    });

    test("no container engine (exit 2): NOT RUN with the reason, never a host run; DOOR_DOCKER=0 is the explicit host run", () => {
      const r = run({ DOOR_ENGINE: "down" });
      expect(r.out).toMatch(/NOT RUN: \S+ jest: no container engine .*other\.test\.js promoteGate\.test\.js/);
      expect(log().some((x) => /test-unit/.test(x))).toBe(false);
    });

    test("a failing container run fails the door and names the files", () => {
      const r = run({ DOOR_FAIL: "test-docker", DOOR_FAIL_RC: "2" })   /* make exits 2 on ANY recipe failure: red is not "no engine" */;
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/FAILED .*jest \(container\): other\.test\.js promoteGate\.test\.js/);
    });

    test("DOOR_DOCKER=0 runs everything on the host", () => {
      const r = run({ DOOR_DOCKER: "0" });
      expect(r.code).toBe(0);
      expect(log().some((x) => /test-docker/.test(x))).toBe(false);
    });
  });
});

describe("make ship", () => {
  test("a tooling-only branch is pushed and promoted with no box, no dev-push, no BOX needed", () => {
    branch(W.conn.dir, "feat/x", { "tests/test_a.py": "from a import A\n# more\n" });
    const r = door("ship");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/conn_main \(feat\/x\): tooling/);
    expect(remoteHas(W.conn.bare, "feat/x")).toBe(true);
    const l = log();
    expect(l.some((x) => /dev-push|widget-push|doctor/.test(x))).toBe(false);
    expect(l.some((x) => x.startsWith(`make -C ${ROOT} promote REPO=${W.conn.dir} BRANCH=feat/x`) || /promote REPO=.* BRANCH=feat\/x/.test(x))).toBe(true);
  });

  test("no BOX and no experimental box in the registry is refused before anything is pushed", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const r = door("ship", { NO_EXP: "1" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/no experimental box in the ship pool/);
    expect(remoteHas(W.conn.bare, "feat/x")).toBe(false);
    expect(log()).toEqual([]);
  });

  test("a stable box is refused before anything is pushed", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const r = door("ship", { BOX: "demo", BOX_RC: "2" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/BOX=demo is a stable box and cannot take code/);
    expect(remoteHas(W.conn.bare, "feat/x")).toBe(false);
  });

  test("a shipped diff pushes the branch, puts the code on the box (which stamps it), then promotes, in that order", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const r = door("ship", { BOX: "92" });
    expect(r.code).toBe(0);
    expect(remoteHas(W.conn.bare, "feat/x")).toBe(true);
    const l = log().map((x) => x.split(" | ")[0]);
    const dev = l.findIndex((x) => /dev-push BOX=92/.test(x));
    const pro = l.findIndex((x) => /promote REPO=.* BRANCH=feat\/x/.test(x));
    expect(dev).toBeGreaterThanOrEqual(0);
    expect(pro).toBeGreaterThan(dev);
    expect(l[l.length - 1]).toMatch(/box-release BOX=92/);   // the lease the pushes took is freed at the end
  });

  test("the box lease is freed when the ship stops early, too", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    door("ship", { BOX: "92", DOOR_FAIL: "dev-push" });
    expect(log().some((x) => /box-release BOX=92/.test(x))).toBe(true);
  });

  test("a head that already has a VERIFIED clean stamp is not put on the box again", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const sha = git(W.conn.dir, "rev-parse", "HEAD");
    write(path.join(T, "stamps"), `conn_main/${sha}.json`, JSON.stringify({ sha, verdict: "VERIFIED", dirty: false }));
    const r = door("ship", { BOX: "92" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/head already stamped VERIFIED/);
    expect(log().some((x) => /dev-push|doctor/.test(x))).toBe(false);
  });

  test("a stamp for a dirty tree does not count", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const sha = git(W.conn.dir, "rev-parse", "HEAD");
    write(path.join(T, "stamps"), `conn_main/${sha}.json`, JSON.stringify({ sha, verdict: "VERIFIED", dirty: true }));
    door("ship", { BOX: "92" });
    expect(log().some((x) => /dev-push/.test(x))).toBe(true);
  });

  test("DRY_RUN=1 hands promote the dry-run switch, so nothing merges", () => {
    branch(W.conn.dir, "feat/x", { "tests/test_a.py": "# x\n" });
    const r = door("ship", { DRY_RUN: "1" });
    expect(r.code).toBe(0);
    expect(log().some((x) => /promote REPO=/.test(x) && /PROMOTE_DRY_RUN=1/.test(x))).toBe(true);
  });

  test("refuses a dirty tree, main, and a detached HEAD", () => {
    branch(W.conn.dir, "feat/x", { "tests/test_a.py": "# x\n" });
    write(W.conn.dir, "README.md", "dirty\n");
    expect(door("ship").out).toMatch(/uncommitted changes to tracked files/);
    git(W.conn.dir, "checkout", "-q", "--", "README.md");
    git(W.conn.dir, "switch", "-q", "main");
    expect(door("ship").out).toMatch(/is on main/);
    git(W.conn.dir, "checkout", "-q", "--detach", "feat/x");
    const r = door("ship");
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/detached HEAD/);
    expect(remoteHas(W.conn.bare, "feat/x")).toBe(false);
  });

  test("a branch with nothing ahead of main ships nothing", () => {
    git(W.conn.dir, "switch", "-q", "-c", "feat/x");
    const r = door("ship");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/nothing to ship|nothing ahead|nothing in the tree/);
    expect(log()).toEqual([]);
  });

  test("BUMP on a branch with nothing ahead of main makes exactly one version-only commit and ships it", () => {
    git(W.conn.dir, "switch", "-q", "-c", "release/x");
    const before = git(W.conn.dir, "rev-parse", "HEAD");
    const r = door("ship", { BOX: "92", BUMP: "patch" });
    expect(r.code).toBe(0);
    expect(git(W.conn.dir, "rev-list", "--count", `${before}..HEAD`)).toBe("1");
    expect(git(W.conn.dir, "show", "-s", "--format=%s", "HEAD")).toBe("Bump to 0.6.24");
    expect(git(W.conn.dir, "diff", "--name-only", `${before}..HEAD`).split("\n").sort()).toEqual(
      ["connector-fsr-agentic-assistant/info.json", "connector-fsr-agentic-assistant/release_notes.md"]);
    expect(git(W.conn.dir, "show", "HEAD:connector-fsr-agentic-assistant/info.json")).toBe(
      '{\n  "name": "connector-x",\n  "version": "0.6.24",\n  "category": "utilities"\n}');
    expect(git(W.conn.dir, "show", "HEAD:connector-fsr-agentic-assistant/release_notes.md")).toMatch(/## 0\.6\.24\n[\s\S]*## 0\.6\.23/);
    expect(remoteHas(W.conn.bare, "release/x")).toBe(true);
    const l = log();
    expect(l.some((x) => /dev-push/.test(x))).toBe(true);
    expect(l.some((x) => /promote REPO=.* BRANCH=release\/x/.test(x))).toBe(true);
  });

  test("BUMP on a widget branch with nothing ahead of main runs the widget's own bump (widget-push BUMP=) on the box, once", () => {
    const wd = repo("agenticAssistant", { "widget/info.json": '{"name":"agenticAssistant","version":"1.4.7"}\n', "README.md": "r\n" });
    git(wd.dir, "switch", "-q", "-c", "bump/x");
    const r = door("ship", { DOOR_REPO: wd.dir, BOX: "92", BUMP: "patch" });
    expect(r.out).toMatch(/BUMP=patch: bumping through widget-push on 92/);
    const pushes = log().filter((x) => /widget-push/.test(x));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatch(/WIDGET=agenticAssistant/);
    expect(pushes[0]).toMatch(/BUMP=patch/);
    expect(pushes[0]).toMatch(/BOX=92/);
  });

  test("a widget branch with nothing ahead and no BUMP bumps nothing", () => {
    const wd = repo("agenticAssistant", { "widget/info.json": '{"name":"agenticAssistant","version":"1.4.7"}\n' });
    git(wd.dir, "switch", "-q", "-c", "bump/x");
    door("ship", { DOOR_REPO: wd.dir, BOX: "92" });
    expect(log().filter((x) => /widget-push/.test(x))).toHaveLength(0);
  });

  test("without BUMP (or with BUMP=none) the same empty branch still ships nothing and commits nothing", () => {
    git(W.conn.dir, "switch", "-q", "-c", "release/x");
    const before = git(W.conn.dir, "rev-parse", "HEAD");
    for (const env of [{}, { BUMP: "none" }]) {
      const r = door("ship", { BOX: "92", ...env });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/nothing ahead of main/);
      expect(git(W.conn.dir, "rev-parse", "HEAD")).toBe(before);
    }
    expect(log()).toEqual([]);
  });

  test("a failing box step stops before promote", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const r = door("ship", { BOX: "92", DOOR_FAIL: "dev-push" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/stopped before promote/);
    expect(log().some((x) => /promote REPO=/.test(x))).toBe(false);
  });

  test("in an agent tree it ships every changed repo, framework before connector, and only the changed ones", () => {
    const tree = path.join(T, "tree");
    fs.mkdirSync(path.join(tree, "root"), { recursive: true });
    git(W.conn.dir, "worktree", "add", "-q", "-b", "feat/c", path.join(tree, "connector"), "main");
    git(W.fw.dir, "worktree", "add", "-q", "-b", "feat/f", path.join(tree, "framework"), "main");
    fs.writeFileSync(path.join(tree, "agent-tree.json"), "{}");
    write(path.join(tree, "connector"), "tests/test_a.py", "# c\n"); git(path.join(tree, "connector"), "add", "-A"); git(path.join(tree, "connector"), "commit", "-qm", "c");
    write(path.join(tree, "framework"), "README.md", "# f\n"); git(path.join(tree, "framework"), "add", "-A"); git(path.join(tree, "framework"), "commit", "-qm", "f");
    const r = door("ship", { AGENT_TREE: tree, DOOR_REPO: "" });
    expect(r.code).toBe(0);
    const pro = log().filter((x) => /promote REPO=/.test(x) && !/PROMOTE_DRY_RUN=1/.test(x)).map((x) => x.split(" | ")[0]);
    expect(pro.length).toBe(2);
    expect(pro[0]).toMatch(/fsr-playbook-framework|framework/);
    expect(pro[1]).toMatch(/connector/);
  });
});

// A tree with a framework branch and a connector branch, each one commit ahead (tooling paths: no box, CI is the proof).
function jointTree() {
  const tree = path.join(T, "tree");
  fs.mkdirSync(path.join(tree, "root"), { recursive: true });
  git(W.conn.dir, "worktree", "add", "-q", "-b", "feat/c", path.join(tree, "connector"), "main");
  git(W.fw.dir, "worktree", "add", "-q", "-b", "feat/f", path.join(tree, "framework"), "main");
  fs.writeFileSync(path.join(tree, "agent-tree.json"), "{}");
  for (const [d, f] of [["connector", "tests/test_a.py"], ["framework", "README.md"]]) { write(path.join(tree, d), f, "# c\n"); git(path.join(tree, d), "add", "-A"); git(path.join(tree, d), "commit", "-qm", d); }
  return tree;
}
const promotes = () => log().filter((x) => /promote REPO=/.test(x)).map((x) => ({ kind: /fsr-playbook-framework|framework/.test(x.split(" | ")[0]) ? "fw" : "conn", dry: /PROMOTE_DRY_RUN=1/.test(x) }));

describe("make ship: framework and connector land together", () => {
  test("both are checked (dry run: CI, proof, merge) before either is merged, then merged back to back, framework first", () => {
    const r = door("ship", { AGENT_TREE: jointTree(), DOOR_REPO: "" });
    expect(r.code).toBe(0);
    expect(promotes()).toEqual([{ kind: "fw", dry: true }, { kind: "conn", dry: true }, { kind: "fw", dry: false }, { kind: "conn", dry: false }]);
  });
  test("a connector that is not ready stops the ship with NOTHING merged, framework included", () => {
    const r = door("ship", { AGENT_TREE: jointTree(), DOOR_REPO: "", DOOR_FAIL_DRY: "connector" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/NOTHING was merged/);
    expect(promotes().some((p) => !p.dry)).toBe(false);
  });
  test("a framework that is not ready stops the ship before the connector is even tried", () => {
    const r = door("ship", { AGENT_TREE: jointTree(), DOOR_REPO: "", DOOR_FAIL_DRY: "framework" });
    expect(r.code).toBe(2);
    expect(promotes()).toEqual([{ kind: "fw", dry: true }]);
  });
  test("when the second promote fails after the first merged, it is loud, names the recovery, and reverts or forces nothing", () => {
    const tree = jointTree();
    const r = door("ship", { AGENT_TREE: tree, DOOR_REPO: "", DOOR_FAIL_REAL: "connector" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/HALF LANDED: fsr-playbook-framework main was promoted, but conn_main \(feat\/c\) was NOT/);
    expect(r.out).toContain(`make promote REPO=${path.join(tree, "connector")} BRANCH=feat/c`);
    expect(r.out).toMatch(/Do not force-push or reset main/);
    expect(log().some((x) => /push -f|--force|reset|update-ref/.test(x))).toBe(false);
  });
  test("the connector's bundled-framework leg is deferred in the connector pre-check and re-run once in the real promote, after the framework merged", () => {
    const tree = jointTree();
    const NAME = "test (bundled framework)";
    fs.mkdirSync(path.join(tree, "connector", ".github"), { recursive: true });
    fs.writeFileSync(path.join(tree, "connector", ".github", "required-checks"), `# required\nlint\n${NAME}\n`);
    git(path.join(tree, "connector"), "add", "-A"); git(path.join(tree, "connector"), "commit", "-qm", "checks");
    const r = door("ship", { AGENT_TREE: tree, DOOR_REPO: "" });
    expect(r.code).toBe(0);
    const rows = log().filter((x) => /promote REPO=/.test(x)).map((x) => ({ kind: /fsr-playbook-framework|framework/.test(x.split(" | ")[0]) ? "fw" : "conn", dry: /PROMOTE_DRY_RUN=1/.test(x), defer: (x.match(/DEFER=(.*?) RERUN=/) || [])[1], rerun: (x.match(/RERUN=(.*?) HOLDER=/) || [])[1] }));
    expect(rows).toEqual([
      { kind: "fw", dry: true, defer: "", rerun: "" },
      { kind: "conn", dry: true, defer: NAME, rerun: "" },
      { kind: "fw", dry: false, defer: "", rerun: "" },
      { kind: "conn", dry: false, defer: "", rerun: NAME },
    ]);
  });
  test("a framework-only ship while the connector checkout is on a branch is refused, and the message names the joint path", () => {
    branch(W.fw.dir, "feat/f", { "fsr_playbooks/a.py": "A = 2\n" });
    branch(W.conn.dir, "feat/wip", { "connector-fsr-agentic-assistant/a.py": "A = 99\n" });
    const r = door("ship", { DOOR_REPO: W.fw.dir, BOX: "92" });
    spawnSync("sleep", ["2"]);   // the door dies with its background branch push still running; let it finish before cleanup
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/framework ships through a connector at its main/);
    expect(r.out).toMatch(/ship them together from ONE agent tree/);
    expect(r.out).toMatch(/re-runs the connector's bundled-framework CI leg/);
  });
  test("a framework-only ship has no joint pre-check (one repo: unchanged)", () => {
    branch(W.fw.dir, "feat/f", { "README.md": "# f\n" });
    const r = door("ship", { DOOR_REPO: W.fw.dir });
    expect(r.code).toBe(0);
    expect(promotes()).toEqual([{ kind: "fw", dry: false }]);
  });
});

describe("make ship: the cross-repo gate tests connector MAIN for a framework-only ship", () => {
  test("the connector suite runs on a checkout of the connector's remote main, not on a branch the shared connector checkout has out", () => {
    // the shared connector checkout sits on an unmerged branch with a commit main does not have
    branch(W.conn.dir, "feat/wip", { "connector-fsr-agentic-assistant/a.py": "A = 99\n" });
    git(W.conn.dir, "switch", "-q", "main"); git(W.conn.dir, "switch", "-q", "feat/wip");
    const mainSha = git(W.conn.dir, "rev-parse", "refs/remotes/origin/main");
    fs.writeFileSync(path.join(T, "fakepy"), `#!/usr/bin/env bash\necho "python $* | head=$(git rev-parse HEAD) | cwd=$PWD" >> "$DOOR_LOG"\nexit "\${PY_RC:-0}"\n`, { mode: 0o755 });
    branch(W.fw.dir, "feat/f", { "README.md": "# f\n" });
    const r = door("ship", { DOOR_REPO: W.fw.dir, DOOR_DOCKER: "0", FULL: "1" });
    expect(r.code).toBe(0);
    const py = log().find((x) => /^python -m pytest/.test(x));
    expect(py).toContain(`head=${mainSha}`);
  });
  test("a connector main that the framework change would break refuses the ship; nothing is promoted", () => {
    branch(W.fw.dir, "feat/f", { "README.md": "# f\n" });
    const r = door("ship", { DOOR_REPO: W.fw.dir, DOOR_DOCKER: "0", PY_RC: "1", FULL: "1" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/connector's suite is RED against this framework head, so connector main would go red/);
    expect(promotes()).toEqual([]);
  });
});

describe("make ship: BOX unset picks a free experimental box", () => {
  const ship = (env = {}) => { branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" }); return door("ship", { DOOR_BOX_POLL: "0.1", ...env }); };
  const lease = (box, holder) => write(path.join(T, "leases"), box, `${holder}\n`);
  const devPush = () => log().map((x) => x.split(" | ")[0]).find((x) => /dev-push BOX=/.test(x));
  test("takes a free experimental box, never a stable one (stable 159 is listed first and free)", () => {
    const r = ship();
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/took the lease on experimental box 92/);
    expect(devPush()).toMatch(/BOX=92/);
    expect(boxlog().some((x) => /--lease (159|81)/.test(x))).toBe(false);
    expect(log().some((x) => /box-release BOX=92/.test(x))).toBe(true);
  });
  test("skips a box another agent holds", () => {
    lease("92", "tree:other");
    const r = ship();
    expect(r.code).toBe(0);
    expect(devPush()).toMatch(/BOX=soar-ga/);
    expect(fs.readFileSync(path.join(T, "leases", "92"), "utf8").trim()).toBe("tree:other");
  });
  test("prefers the box that last ran this tree's code (the newest stamp on the branch names it)", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    const sha = git(W.conn.dir, "rev-parse", "HEAD");
    write(path.join(T, "stamps"), `conn_main/${sha}.json`, JSON.stringify({ sha, verdict: "VERIFIED", dirty: true, box: "soar-ga" }));
    const r = door("ship", { DOOR_BOX_POLL: "0.1" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/took the lease on experimental box soar-ga \(last ran this code: soar-ga\)/);
    expect(devPush()).toMatch(/BOX=soar-ga/);
  });
  test("an experimental box outside the ship pool is never picked, even with the pool leased", () => {
    lease("92", "tree:a"); lease("soar-ga", "tree:b");
    const r = ship({ DOOR_BOX_WAIT: "1" });
    expect(boxlog().some((x) => /--lease mssp/.test(x))).toBe(false);
    expect(r.out).not.toMatch(/took the lease on experimental box mssp/);
  });
  test("all leased: waits, prints who holds what, and goes ahead when one frees", () => {
    lease("92", "tree:a"); lease("soar-ga", "tree:b");
    const r = ship({ FREE_AFTER: "5", DOOR_BOX_WAIT: "30" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/every experimental box is leased; waiting/);
    expect(r.out).toMatch(/92 {2}held by tree:a/);
    expect(r.out).toMatch(/soar-ga {2}held by tree:b/);
    expect(devPush()).toMatch(/BOX=(92|soar-ga)/);
  });
  test("all leased past the bound: refused naming the holders, and nothing is pushed", () => {
    lease("92", "tree:a"); lease("soar-ga", "tree:b");
    const r = ship({ DOOR_BOX_WAIT: "1" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/stayed leased for 1s/);
    expect(r.out).toMatch(/92 {2}held by tree:a/);
    expect(remoteHas(W.conn.bare, "feat/x")).toBe(false);
    expect(log()).toEqual([]);
  });
  test("BOX= still pins: no search, and a held pinned box is refused, not swapped", () => {
    lease("92", "tree:other");
    const r = ship({ BOX: "92" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/BOX=92 \(experimental box\) cannot take code right now: .*held by tree:other/);
    expect(r.out).not.toMatch(/stable box/);
    expect(boxlog().some((x) => /--list|--lease/.test(x))).toBe(false);
  });
  test("a tooling-only diff picks no box at all", () => {
    branch(W.conn.dir, "feat/x", { "tests/test_a.py": "from a import A\n# more\n" });
    expect(door("ship").code).toBe(0);
    expect(boxlog()).toEqual([]);
  });
});

describe("make ship: one lease holder identity for every step", () => {
  const holders = () => [...log().filter((x) => /^make /.test(x)).map((x) => (x.match(/HOLDER=(.*)$/) || [])[1]), ...boxlog().map((x) => (x.match(/holder=(\S*)/) || [])[1])];
  test("from a plain shell, the door's lease calls, dev-push and the release all carry the same holder", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    expect(door("ship", { USER: "dev" }).code).toBe(0);
    const h = holders();
    expect(h.length).toBeGreaterThan(3);
    expect(new Set(h)).toEqual(new Set(["manual:dev"]));
  });
  test("in an agent tree the holder is tree:<name> for the door and for the dev-push it runs from the tree", () => {
    const tree = jointTree(); write(path.join(tree, "connector"), "connector-fsr-agentic-assistant/a.py", "A = 3\n");
    git(path.join(tree, "connector"), "add", "-A"); git(path.join(tree, "connector"), "commit", "-qm", "code");
    const r = door("ship", { AGENT_TREE: tree, DOOR_REPO: "", BOX: "92" });
    expect(r.code).toBe(0);
    expect(new Set(holders())).toEqual(new Set(["tree:tree"]));
  });
  test("an exported FSR_LEASE_HOLDER wins", () => {
    branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" });
    expect(door("ship", { BOX: "92", FSR_LEASE_HOLDER: "tree:mine" }).code).toBe(0);
    expect(new Set(holders())).toEqual(new Set(["tree:mine"]));
  });
});

// CI of main: a fake `gh` answers `repos/<owner>/<repo>/commits/<ref>/check-runs` from files named
// <repo>__<ref> holding the post-jq rows (id, sha, name, status, conclusion). No file = GitHub unreadable.
describe("CI of main is never out of sight", () => {
  let GH;
  // 6th column = the check suite of the run; suite 100 is a push-to-main run, anything else is another trigger (a tag release)
  const rows = (...r) => r.map(([id, name, st, co, sha = "aaaaaaaa11111111", suite = 100]) => [id, sha, name, st, co || "", suite].join("\t")).join("\n") + "\n";
  const ci = (repoName, ref, body) => fs.writeFileSync(path.join(GH, `${repoName}__${ref}`), body);
  const onGithub = (r, name) => git(r.dir, "remote", "add", "github", `https://github.com/o/${name}.git`);
  const run = (mode, args, env = {}) => {
    const r = spawnSync("bash", [DOOR, mode, ...args], { cwd: T, encoding: "utf8", timeout: 60000,
      env: { ...ENV, FROM_TREE: "1", FSR_TOOL_HOME: ROOT, DOOR_MAKE: W.make, DOOR_LOG: LOG, FSR_LIVE_SANITY_DIR: path.join(T, "stamps"), PYFSR_INSTANCES: REG(),
             FSR_LAP_LEDGER: path.join(T, "laps.tsv"), CONN_REPO: W.conn.dir, FSR_FRAMEWORK_REPO: W.fw.dir, DOOR_REPO: W.conn.dir,
             DOOR_RED_WAIT: "0", DOOR_RED_POLL: "0", DOOR_DOCKER: "0", PATH: `${path.join(T, "bin")}:${process.env.PATH}`, ...env } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  beforeEach(() => {
    GH = path.join(T, "ghdata"); fs.mkdirSync(GH);
    fs.mkdirSync(path.join(T, "bin"));
    fs.writeFileSync(path.join(T, "bin", "gh"), `#!/usr/bin/env bash
slug="\${2#repos/}"; repo="\${slug#*/}"; repo="\${repo%%/*}"
case "$slug" in
  */actions/runs*) f="${GH}/\${repo}__runs"; if [ -f "$f" ]; then cat "$f"; else echo 100; fi; exit 0 ;;
esac
ref="\${slug#*/commits/}"; ref="\${ref%%/*}"
f="${GH}/\${repo}__\${ref}"; [ -f "$f" ] || exit 1; cat "$f"
`, { mode: 0o755 });
    onGithub(W.conn, "conn_main"); onGithub(W.fw, "fsr-playbook-framework");
  });

  test("status names the repo, says green, and says unknown (never green) when GitHub cannot be read or there is no GitHub remote", () => {
    ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "success"]));
    expect(run("ci", ["status", W.conn.dir]).out).toMatch(/ci main: conn_main \(o\/conn_main\) green at aaaaaaaa/);
    fs.rmSync(path.join(GH, "conn_main__main"));
    const r = run("ci", ["status", W.conn.dir]);
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/unknown/);
    expect(run("ci", ["status", T]).out).toMatch(/unknown/);
  });

  test("a red main is flagged loudly with the failing job name; the newest run of a name wins", () => {
    ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "failure"], [2, "lint", "completed", "success"]));
    const r = run("ci", ["status", W.conn.dir]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/RED at aaaaaaaa: failing test \(bundled framework\)/);
    ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "failure"], [3, "test (bundled framework)", "completed", "success"]));
    expect(run("ci", ["status", W.conn.dir]).code).toBe(0);
  });

  test("only the repo's required checks make main red: an allowed-to-fail leg does not", () => {
    write(W.conn.dir, ".github/required-checks", "test (bundled framework)\n");
    git(W.conn.dir, "add", "-A"); git(W.conn.dir, "commit", "-qm", "req"); git(W.conn.dir, "push", "-q", "origin", "main");
    ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "success"], [2, "test (pinned framework)", "completed", "failure"]));
    expect(run("ci", ["status", W.conn.dir]).code).toBe(0);
    ci("conn_main", "main", rows([1, "test (bundled framework)", "in_progress"]));
    expect(run("ci", ["status", W.conn.dir]).out).toMatch(/pending/);
  });

  test("a release run triggered by a tag on the same commit is not main's CI: only push-to-main runs count", () => {
    write(W.conn.dir, ".github/required-checks", "unit\n");
    git(W.conn.dir, "add", "-A"); git(W.conn.dir, "commit", "-qm", "req"); git(W.conn.dir, "push", "-q", "origin", "main");
    ci("conn_main", "main", rows([1, "unit", "completed", "success", "aaaaaaaa11111111", 200], [2, "release", "completed", "success", "aaaaaaaa11111111", 200]));
    const r = run("ci", ["status", W.conn.dir]);
    expect(r.out).not.toMatch(/green/);
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/unknown: no push-to-main CI run/);
    ci("conn_main", "main", rows([1, "unit", "completed", "success", "aaaaaaaa11111111", 200], [3, "unit", "completed", "failure", "aaaaaaaa11111111", 100]));
    expect(run("ci", ["status", W.conn.dir]).code).toBe(1);   // the push-to-main run is the one that counts, and it is red
  });

  test("ci all prints one line per repo: a red repo and an unreadable one are both flagged, none is dropped", () => {
    ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "failure"]));
    // framework unreadable (no data file), root and the widgets have no GitHub remote
    const r = run("ci", ["all"]);
    expect(r.code).toBe(1);
    const lines = r.out.split("\n").filter((l) => /ci main:/.test(l));
    expect(lines.length).toBe(5);
    for (const n of ["root", "connector", "framework", "agenticAssistant", "agenticAssistantMonitor"]) expect(lines.some((l) => l.includes(`ci main: ${n}`))).toBe(true);
    expect(lines.filter((l) => /^!!! /.test(l)).length).toBe(5);
    expect(r.out).toMatch(/!!! ci main: connector \(o\/conn_main\) RED/);
    expect(r.out).toMatch(/!!! ci main: framework .*unknown/);
  });

  test("ci all with only unreadable repos exits 3 and flags them", () => {
    const r = run("ci", ["all"]);
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/!!! ci main: connector .*unknown/);
  });

  test("drift_check asks about the connector and framework it was given, not the door's default guess", () => {
    ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "failure"]));
    const r = spawnSync("python3", [path.join(ROOT, "scripts/drift_check.py"), "--root", ROOT, "--ledger", path.join(T, "laps.tsv"), "--connector", W.conn.dir, "--framework", W.fw.dir],
      { encoding: "utf8", env: { ...ENV, CONN_REPO: path.join(T, "nowhere"), FSR_FRAMEWORK_REPO: path.join(T, "nowhere2"), PATH: `${path.join(T, "bin")}:${process.env.PATH}` } });
    expect(r.stdout).toMatch(/ci main: connector \(o\/conn_main\) RED/);
    expect(r.stdout).toMatch(/WARN CI RED ON MAIN/);
  });

  test("drift_check warns when main's CI cannot be read at all", () => {
    const r = spawnSync("python3", [path.join(ROOT, "scripts/drift_check.py"), "--root", ROOT, "--ledger", path.join(T, "laps.tsv")],
      { encoding: "utf8", env: { ...ENV, CONN_REPO: W.conn.dir, FSR_FRAMEWORK_REPO: W.fw.dir, PATH: `${path.join(T, "bin")}:${process.env.PATH}` } });
    expect(r.stdout).toMatch(/WARN CI OF MAIN UNREADABLE/);
  });

  test("make doctor's drift check (drift_check.py) prints every repo's main CI line and flags a red one", () => {
    ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "failure"]));
    const r = spawnSync("python3", [path.join(ROOT, "scripts/drift_check.py"), "--root", ROOT, "--ledger", path.join(T, "laps.tsv")],
      { encoding: "utf8", env: { ...ENV, CONN_REPO: W.conn.dir, FSR_FRAMEWORK_REPO: W.fw.dir, PATH: `${path.join(T, "bin")}:${process.env.PATH}` } });
    const out = r.stdout.split("\n").filter((l) => !/doc drift/.test(l)).join("\n");
    expect(out).toMatch(/ci main: connector \(o\/conn_main\) RED at aaaaaaaa: failing test \(bundled framework\)/);
    expect(out).toMatch(/WARN CI RED ON MAIN/);
    expect(r.status).toBe(0);
  });

  describe("ship while main is red", () => {
    const ship = () => { branch(W.conn.dir, "feat/x", { "tests/test_a.py": "# x\n" }); return run("ship", []); };
    const promoted = () => log().some((x) => /promote REPO=/.test(x));
    beforeEach(() => ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "failure"])));

    test("both doors print the main CI line at the start", () => {
      branch(W.conn.dir, "feat/x", { "tests/test_a.py": "# x\n" });
      expect(run("check", []).out).toMatch(/door: ci main: conn_main .* RED/);
    });

    test("refused when the branch has no green CI on the failing check yet; main is untouched and the branch was pushed to read its CI", () => {
      const r = ship();
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/main is red on: test \(bundled framework\)/);
      expect(r.out).toMatch(/not finished or has not started/);
      expect(promoted()).toBe(false);
      expect(remoteHas(W.conn.bare, "feat/x")).toBe(true);
    });

    test("refused when the branch is red on it too", () => {
      branch(W.conn.dir, "feat/x", { "tests/test_a.py": "# x\n" });
      ci(`conn_main`, git(W.conn.dir, "rev-parse", "HEAD"), rows([9, "test (bundled framework)", "completed", "failure"]));
      const r = run("ship", []);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/red on the same checks too/);
      expect(promoted()).toBe(false);
    });

    test("allowed when the branch is green on the failing check: it may be the fix", () => {
      branch(W.conn.dir, "feat/x", { "tests/test_a.py": "# x\n" });
      ci("conn_main", git(W.conn.dir, "rev-parse", "HEAD"), rows([9, "test (bundled framework)", "completed", "success"]));
      const r = run("ship", []);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/green on the checks main fails/);
      expect(promoted()).toBe(true);
    });

    test("a green main does not wait on anything", () => {
      ci("conn_main", "main", rows([1, "test (bundled framework)", "completed", "success"]));
      expect(ship().code).toBe(0);
      expect(promoted()).toBe(true);
    });
  });

  describe("a framework ship runs the connector suite against the new framework head first", () => {
    const fwShip = (env = {}) => { branch(W.fw.dir, "feat/f", { "README.md": "# f\n" }); return run("ship", [], { DOOR_REPO: W.fw.dir, FULL: "1", ...env }); };
    test("a red connector suite refuses the framework promote", () => {
      const r = fwShip({ PY_RC: "1" });
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/cross-repo gate: the connector's suite is RED against this framework head/);
      expect(log().some((x) => /promote REPO=/.test(x))).toBe(false);
    });
    test("green: the connector's main is tested with PYTHONPATH on the framework head, then promote goes ahead", () => {
      const r = fwShip();
      expect(r.code).toBe(0);
      const py = log().find((x) => /^python -m pytest/.test(x));
      expect(py).toContain(`PYTHONPATH=${W.fw.dir}:${W.fw.dir}/tooling`);
      expect(py).not.toContain(`cwd=${W.conn.dir}\n`);   // a throwaway worktree of the connector's main, not the shared checkout
      expect(log().some((x) => /promote REPO=/.test(x))).toBe(true);
      expect(git(W.conn.dir, "worktree", "list").split("\n").length).toBe(1);   // and it is removed again
    });
    describe("the connector suite runs in the Linux container when an engine answers", () => {
      let PYD;
      beforeEach(() => {
        PYD = path.join(T, "fakepydock");
        fs.writeFileSync(PYD, `#!/usr/bin/env bash\necho "pydocker $* | FW=$DEVLOOP_FRAMEWORK_DIR" >> "$DOOR_LOG"\nexit "\${PYD_RC:-0}"\n`, { mode: 0o755 });
      });
      const viaBox = (env = {}) => fwShip({ DOOR_DOCKER: "1", DOOR_PY_DOCKER: PYD, ...env });
      test("the gate goes to the container with the framework head and never starts the host pytest", () => {
        const r = viaBox();
        expect(r.code).toBe(0);
        const l = log();
        const c = l.find((x) => /^pydocker connector /.test(x));
        expect(c).toBeDefined();
        expect(c).toContain(`FW=${W.fw.dir}`);
        expect(l.some((x) => /^python -m pytest/.test(x))).toBe(false);
        expect(l.some((x) => /promote REPO=/.test(x))).toBe(true);
      });
      test("a red container run refuses the framework promote, same as a red host run", () => {
        const r = viaBox({ PYD_RC: "1" });
        expect(r.code).toBe(2);
        expect(r.out).toMatch(/cross-repo gate: the connector's suite is RED against this framework head/);
        expect(log().some((x) => /^python -m pytest/.test(x))).toBe(false);
        expect(log().some((x) => /promote REPO=/.test(x))).toBe(false);
      });
      test("no container engine (exit 75): the same suite runs on the host instead", () => {
        const r = viaBox({ PYD_RC: "75" });
        expect(r.code).toBe(0);
        expect(r.out).toMatch(/no container engine; running the connector suite on the host/);
        expect(log().some((x) => /^python -m pytest/.test(x))).toBe(true);
      });
      test("a pytest exit of 2 (interrupted) is a failure, not 'no engine'", () => {
        const r = viaBox({ PYD_RC: "2" });
        expect(r.code).toBe(2);
        expect(log().some((x) => /^python -m pytest/.test(x))).toBe(false);
      });
      test("DOOR_DOCKER=0 forces the host", () => {
        const r = viaBox({ DOOR_DOCKER: "0" });
        expect(r.code).toBe(0);
        expect(log().some((x) => /^pydocker/.test(x))).toBe(false);
        expect(log().some((x) => /^python -m pytest/.test(x))).toBe(true);
      });
    });
    test("a connector change shipped in the same tree is the one tested (its branch, not main)", () => {
      const tree = path.join(T, "tree");
      fs.mkdirSync(path.join(tree, "root"), { recursive: true });
      git(W.conn.dir, "worktree", "add", "-q", "-b", "feat/c", path.join(tree, "connector"), "main");
      git(W.fw.dir, "worktree", "add", "-q", "-b", "feat/f", path.join(tree, "framework"), "main");
      fs.writeFileSync(path.join(tree, "agent-tree.json"), "{}");
      for (const [d, f] of [["connector", "tests/test_a.py"], ["framework", "README.md"]]) { write(path.join(tree, d), f, "# c\n"); git(path.join(tree, d), "add", "-A"); git(path.join(tree, d), "commit", "-qm", d); }
      const r = run("ship", [], { AGENT_TREE: tree, DOOR_REPO: "", FULL: "1" });
      expect(r.code).toBe(0);
      expect(log().find((x) => /^python -m pytest/.test(x))).toContain(`cwd=${path.join(tree, "connector")}`);
    });
  });
});

describe("make ship is per-change: scoped tests, no full suite, no CI wait; FULL=1 is the old gate", () => {
  const shipConn = (env = {}) => { branch(W.conn.dir, "feat/x", { "connector-fsr-agentic-assistant/a.py": "A = 2\n" }); return door("ship", { BOX: "92", DOOR_DOCKER: "0", ...env }); };
  const promotes = () => log().filter((x) => /^make .*promote REPO=/.test(x));
  test("runs the tests the diff touches and promotes with the CI wait and the full pre-push suite switched off", () => {
    const r = shipConn();
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/per-change ship: scoped tests passed/);
    expect(log().some((x) => /^make .* test PYTEST_ARGS=.*tests\/test_a\.py/.test(x))).toBe(true);
    expect(log().some((x) => /^pydocker|^python -m pytest -q --no-header -n auto/.test(x))).toBe(false);
    expect(promotes().length).toBe(1);
    expect(promotes()[0]).toMatch(/SKIPCI=1 PER=1 DEFER=/);
  });
  test("FULL=1 keeps the old gate: nothing is switched off", () => {
    const r = shipConn({ FULL: "1" });
    expect(r.code).toBe(0);
    expect(promotes()[0]).toMatch(/SKIPCI= PER= DEFER=/);
    expect(r.out).not.toMatch(/per-change ship/);
  });
  test("a red scoped test refuses the ship before promote", () => {
    const r = shipConn({ DOOR_FAIL: "PYTEST_ARGS" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/the tests this diff touches are RED/);
    expect(promotes()).toEqual([]);
  });
  test("a framework ship does not run the connector suite (release-check does); FULL=1 does", () => {
    branch(W.fw.dir, "feat/f", { "README.md": "# f\n" });
    fs.writeFileSync(path.join(T, "fakepy"), `#!/usr/bin/env bash\necho "python $* | cwd=$PWD" >> "$DOOR_LOG"\nexit 0\n`, { mode: 0o755 });
    expect(door("ship", { DOOR_REPO: W.fw.dir, DOOR_DOCKER: "0" }).code).toBe(0);
    expect(log().some((x) => /^python -m pytest -q --no-header -n auto/.test(x))).toBe(false);
  });
});

// The currency-check fetch must never hang the door. remote_of/fetch_main are extracted
// from door.sh and exercised against a repo whose fetch blocks (a sleeping GIT_SSH_COMMAND):
// fetch_main is bounded by DOOR_FETCH_TIMEOUT, so it returns in ~the timeout, not the hang.
describe("door fetch_main is bounded and never hangs on a prompting/stalled remote", () => {
  const DOORSH = process.env.DOOR_UNDER_TEST || path.join(ROOT, "scripts", "door.sh");
  const defs = () => {
    const src = fs.readFileSync(DOORSH, "utf8").split("\n");
    const pick = (needle) => src.find((l) => l.includes(needle));
    const rem = pick("remote_of() {");
    const fm = pick("fetch_main() {");
    if (!rem || !fm) throw new Error("remote_of/fetch_main not found in door.sh");
    return `${rem}\n${fm}\n`;
  };
  const mkrepo = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "door-fm-"));
    execFileSync("git", ["-C", d, "init", "-q"]);
    execFileSync("git", ["-C", d, "commit", "-q", "--allow-empty", "-m", "x"], {
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
    execFileSync("git", ["-C", d, "branch", "-M", "main"]);
    execFileSync("git", ["-C", d, "remote", "add", "origin", "ssh://git@192.0.2.1:22/stall.git"]);
    try { execFileSync("git", ["-C", d, "branch", "--set-upstream-to=origin/main", "main"]); } catch { /* no remote ref; remote_of still resolves origin */ }
    return d;
  };

  test("fetch_main returns within the timeout when the remote stalls", () => {
    const d = mkrepo();
    const script = `${defs()}\nstart=$(date +%s)\nDOOR_FETCH_TIMEOUT=3 fetch_main "${d}"\nrc=$?\necho "rc=$rc elapsed=$(( $(date +%s) - start ))"\n`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8", timeout: 30000 });
    fs.rmSync(d, { recursive: true, force: true });
    const m = (r.stdout || "").match(/elapsed=(\d+)/);
    expect(m).toBeTruthy();
    // bounded: ~3s timeout + a little slack, nowhere near the 60s stall
    expect(Number(m[1])).toBeLessThan(15);
    expect(r.stdout).toMatch(/rc=0/); // tolerated via `|| true`, so the door proceeds
  });
});
