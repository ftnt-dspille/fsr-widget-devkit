"use strict";
// make integrate from a git worktree (FIX A, #7b). integrate.sh merges COMMITS of the checkout it runs in, so:
//   - another checkout of the same repo (the primary, with someone else's uncommitted work) never blocks a
//     worktree's integrate;
//   - a checkout with its OWN uncommitted tracked changes is still refused, and the refusal names the files
//     and the supported way to integrate (a worktree of the branch), not a bare "commit them".
// A small fixture: a bare remote with main and integration, a primary clone, and a feature worktree.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
let T, GITENV;
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: GITENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir, f, body) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); };
const integrate = (cwd) => {
  const r = spawnSync("bash", [path.join(ROOT, "scripts", "integrate.sh")], {
    cwd, env: { PATH: `/opt/homebrew/bin:${process.env.PATH}`, HOME: T, TMPDIR: T, ...GITENV, FSR_TOOL_HOME: ROOT }, encoding: "utf8", timeout: 120000,
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
};

let PRIMARY, FEAT, REMOTE;
beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "integrate-wt-")));
  fs.writeFileSync(path.join(T, "gitconfig"), "");
  GITENV = { GIT_CONFIG_GLOBAL: path.join(T, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_TERMINAL_PROMPT: "0" };
  REMOTE = path.join(T, "remote.git");
  const seed = path.join(T, "seed");
  execFileSync("git", ["init", "-q", "-b", "main", seed], { env: GITENV });
  put(seed, "README.md", "base\n"); git(seed, "add", "-A"); git(seed, "commit", "-qm", "base");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", REMOTE], { env: GITENV });
  git(seed, "push", "-q", REMOTE, "main:main", "main:integration");
  PRIMARY = path.join(T, "primary");
  execFileSync("git", ["clone", "-q", REMOTE, PRIMARY], { env: GITENV });
  // The primary sits on another session's branch with uncommitted tracked work.
  git(PRIMARY, "checkout", "-q", "-b", "other-session"); put(PRIMARY, "other.txt", "theirs\n"); git(PRIMARY, "add", "other.txt"); git(PRIMARY, "commit", "-qm", "other");
  put(PRIMARY, "other.txt", "theirs, uncommitted\n");
  // The agent's own worktree on its feature branch, one commit ahead of main.
  FEAT = path.join(T, "wt-feat");
  git(PRIMARY, "worktree", "add", "-q", "-b", "feat/a", FEAT, "origin/main");
  put(FEAT, "a.txt", "a\n"); git(FEAT, "add", "a.txt"); git(FEAT, "commit", "-qm", "a");
});
afterEach(() => { fs.rmSync(T, { recursive: true, force: true }); });

describe("make integrate from a worktree", () => {
  test("a dirty primary checkout (another session's uncommitted work) does not block the worktree's integrate", () => {
    const r = integrate(FEAT);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/merged feat\/a into origin\/integration|already in origin\/integration/);
    expect(git(REMOTE, "log", "-1", "--format=%s", "integration")).toMatch(/Merge branch 'feat\/a' into integration/);
  });

  test("a checkout with its OWN uncommitted tracked changes is still refused, and the refusal names the files and the worktree route", () => {
    const r = integrate(PRIMARY);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/uncommitted changes/);
    expect(r.out).toMatch(/other\.txt/);                 // the file that blocks, by name
    expect(r.out).toMatch(/worktree add <dir>/);         // the supported route, not a bare "commit them"
    expect(git(REMOTE, "log", "-1", "--format=%s", "integration")).toBe("base");   // nothing pushed
  });
});
