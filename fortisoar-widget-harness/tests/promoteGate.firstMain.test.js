"use strict";
// A repo's FIRST main (batch-ship WIDGETS=): when the repo has no local main, make promote creates it at the
// integration head the batch stamp names, publishes it to origin (only when origin has no main yet) and tracks
// it. The reference-transaction hook allows that creation only for the promote that announced it.
const fs = require("fs");
const path = require("path");
const { S, git, sha, stamp, promote, beforeEachFixture, afterEachFixture } = require("./promoteGate.helpers");

beforeEach(beforeEachFixture);
afterEach(afterEachFixture);

// Drop the local main (the repo has only its feature branch, as a widget repo does before its first promote).
function noLocalMain() {
  expect(git(["checkout", "-q", "feat/x"]).code).toBe(0);
  expect(git(["branch", "-D", "main"]).code).toBe(0);
  expect(git(["rev-parse", "-q", "--verify", "refs/heads/main"]).code).not.toBe(0);
}
function originWithoutMain() {
  const remote = path.join(S.tmp, "first-origin.git");
  require("child_process").execFileSync("git", ["init", "-q", "--bare", remote]);
  expect(git(["remote", "add", "origin", remote]).code).toBe(0);
  return remote;
}
const remoteRef = (remote, ref) => {
  const r = require("child_process").spawnSync("git", ["--git-dir", remote, "rev-parse", "-q", "--verify", ref], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
};

describe("first main from promote", () => {
  test("creates main at the stamped integration head, publishes it to origin and tracks it", () => {
    noLocalMain();
    const remote = originWithoutMain();
    stamp(sha("feat/x"), {});
    const r = promote({ CLAUDECODE: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/has no main yet: this promote creates it/);
    expect(r.out).toMatch(/merged feat\/x .* into local main as creation/);
    expect(sha("main")).toBe(sha("feat/x"));
    expect(remoteRef(remote, "refs/heads/main")).toBe(sha("feat/x"));
    expect(git(["rev-parse", "--abbrev-ref", "main@{upstream}"]).out.trim()).toBe("origin/main");
  });

  test("refused without a batch stamp naming the head; no main is created", () => {
    noLocalMain();
    const remote = originWithoutMain();
    stamp("0".repeat(40), {});
    const r = promote({ CLAUDECODE: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/does not name/);
    expect(git(["rev-parse", "-q", "--verify", "refs/heads/main"]).code).not.toBe(0);
    expect(remoteRef(remote, "refs/heads/main")).toBe("");
  });

  test("refused when origin already has main but this repo has no local main (fetch it first)", () => {
    noLocalMain();
    const remote = originWithoutMain();
    git(["push", "-q", remote, "feat/x:refs/heads/main"]);
    stamp(sha("feat/x"), {});
    const r = promote({ CLAUDECODE: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/origin already has main/);
    expect(git(["rev-parse", "-q", "--verify", "refs/heads/main"]).code).not.toBe(0);
  });

  test("with no remote at all the first main is created locally and nothing is pushed", () => {
    noLocalMain();
    stamp(sha("feat/x"), {});
    const r = promote({ CLAUDECODE: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/no upstream, not pushed/);
    expect(sha("main")).toBe(sha("feat/x"));
  });

  test("a failed first publish rolls the new main back, so no half-created main is left", () => {
    noLocalMain();
    const remote = originWithoutMain();
    fs.writeFileSync(path.join(remote, "hooks", "pre-receive"), "#!/bin/sh\necho refused by test >&2\nexit 1\n", { mode: 0o755 });
    stamp(sha("feat/x"), {});
    const r = promote({ CLAUDECODE: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/rolled back|removed the main/);
    expect(git(["rev-parse", "-q", "--verify", "refs/heads/main"]).code).not.toBe(0);
    expect(remoteRef(remote, "refs/heads/main")).toBe("");
  });
});

describe("reference-transaction hook and first main", () => {
  test("refuses a direct creation of main under CLAUDECODE (no promote announced it)", () => {
    noLocalMain();
    const r = git(["branch", "main", "feat/x"], { CLAUDECODE: "1" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/only through 'make promote'/);
    expect(git(["rev-parse", "-q", "--verify", "refs/heads/main"]).code).not.toBe(0);
  });

  test("a human shell (no CLAUDECODE) may still create main directly", () => {
    noLocalMain();
    const r = git(["branch", "main", "feat/x"]);
    expect(r.code).toBe(0);
    expect(sha("main")).toBe(sha("feat/x"));
  });
});
