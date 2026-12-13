"use strict";
// make worktree-setup (FIX A, #7a): a fresh git worktree gets the primary checkout's harness node_modules
// (a symlink when the lockfiles match, pnpm install otherwise), stays clean in git status, and CHECK=1 reports
// NOT RUNNABLE until it is set up. The primary checkout is a no-op. Fixture only: a tiny repo, never the real one.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "worktree_setup.sh");
let T, GITENV, PRIMARY, WT;
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: GITENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir, f, body) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); };
const setup = (cwd, extraEnv = {}) => {
  const r = spawnSync("bash", [SCRIPT], { cwd, env: { PATH: `${path.join(T, "bin")}:${process.env.PATH}`, HOME: T, ...GITENV, ...extraEnv }, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
};

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-setup-")));
  fs.writeFileSync(path.join(T, "gitconfig"), "");
  GITENV = { GIT_CONFIG_GLOBAL: path.join(T, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_TERMINAL_PROMPT: "0" };
  // a pnpm stub that records its call instead of installing anything
  fs.mkdirSync(path.join(T, "bin"), { recursive: true });
  fs.writeFileSync(path.join(T, "bin", "pnpm"), `#!/bin/sh\necho "pnpm $*" >> "${path.join(T, "pnpm.calls")}"\nmkdir -p node_modules/fake && touch node_modules/fake/index.js\n`, { mode: 0o755 });
  PRIMARY = path.join(T, "primary");
  fs.mkdirSync(PRIMARY);
  git(PRIMARY, "init", "-q", "-b", "main");
  // the real harness .gitignore: the link must be ignored by the rules the repo ships, not by a machine-local exclude
  put(PRIMARY, "fortisoar-widget-harness/.gitignore", fs.readFileSync(path.join(ROOT, "fortisoar-widget-harness", ".gitignore"), "utf8"));
  put(PRIMARY, "fortisoar-widget-harness/pnpm-lock.yaml", "lockfileVersion: 1\n");
  put(PRIMARY, "README.md", "x\n");
  // fsr_src/ is partly tracked; its app shell is ignored by the repo's root .gitignore (the real one has the rule too)
  put(PRIMARY, ".gitignore", "fsr_src/app.unmin.js\n");
  put(PRIMARY, "fsr_src/index.js", "// tracked\n");
  git(PRIMARY, "add", "-A"); git(PRIMARY, "commit", "-qm", "base");
  put(PRIMARY, "fortisoar-widget-harness/node_modules/jest/index.js", "module.exports = {};\n");   // the primary's install (ignored)
  put(PRIMARY, "fsr_src/app.unmin.js", "/* app shell */\n");                                       // the primary's ignored app shell
  WT = path.join(T, "wt");
  git(PRIMARY, "worktree", "add", "-q", "-b", "feat/w", WT, "main");
});
afterEach(() => { fs.rmSync(T, { recursive: true, force: true }); });

describe("make worktree-setup", () => {
  test("a fresh worktree is NOT RUNNABLE until setup, and CHECK=1 says so with the fix", () => {
    const r = setup(WT, { CHECK: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/NOT RUNNABLE/);
    expect(r.out).toMatch(/make worktree-setup/);
    expect(fs.existsSync(path.join(WT, "fortisoar-widget-harness", "node_modules"))).toBe(false);
  });

  test("with the lockfiles identical it links the primary's node_modules: runnable, git status stays clean, nothing reinstalled", () => {
    const r = setup(WT);
    expect(r.code).toBe(0);
    const link = path.join(WT, "fortisoar-widget-harness", "node_modules");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe(path.join(PRIMARY, "fortisoar-widget-harness", "node_modules"));
    expect(fs.existsSync(path.join(link, "jest", "index.js"))).toBe(true);
    expect(git(WT, "status", "--porcelain")).toBe("");                 // the link is gitignored
    expect(fs.existsSync(path.join(T, "pnpm.calls"))).toBe(false);
    expect(setup(WT, { CHECK: "1" }).code).toBe(0);
    expect(setup(WT).out).toMatch(/already|ok:/);                        // idempotent
  });

  test("a worktree whose lockfile differs from the primary's gets pnpm install --frozen-lockfile, not a link to a mismatched install", () => {
    put(WT, "fortisoar-widget-harness/pnpm-lock.yaml", "lockfileVersion: 2\n");
    const r = setup(WT);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(T, "pnpm.calls"), "utf8")).toMatch(/pnpm install --frozen-lockfile/);
    expect(fs.lstatSync(path.join(WT, "fortisoar-widget-harness", "node_modules")).isSymbolicLink()).toBe(false);
  });

  test("the primary's ignored fsr_src entries are linked into the worktree, so the fsr_src doctor check passes", () => {
    expect(fs.existsSync(path.join(WT, "fsr_src", "app.unmin.js"))).toBe(false);
    expect(setup(WT).code).toBe(0);
    const shell = path.join(WT, "fsr_src", "app.unmin.js");
    expect(fs.lstatSync(shell).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(shell)).toBe(fs.realpathSync(path.join(PRIMARY, "fsr_src", "app.unmin.js")));
    expect(fs.existsSync(path.join(WT, "fsr_src", "index.js"))).toBe(true);     // tracked file stays the worktree's own
    expect(git(WT, "status", "--porcelain")).toBe("");
    const doctor = spawnSync("python3", [path.join(ROOT, "scripts", "fsr_src_check.py"), "--root", WT], { encoding: "utf8" });
    expect(doctor.status).toBe(0);
  });

  test("the primary checkout is a no-op (nothing to link); CHECK=1 passes when its install is there", () => {
    const r = setup(PRIMARY, { CHECK: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/nothing to link/);
  });
});
