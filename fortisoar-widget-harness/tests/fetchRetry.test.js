"use strict";
// Two agents fetching one shared repo at once make git fail with "cannot lock ref ...: is at X but expected Y".
// integrate and batch-ship must retry that, like integrate already retries a lost push race.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const HELPER = path.join(ROOT, "scripts", "fetch_retry.sh");
const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

function world(failFirst, message) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fetchretry-")));
  const run = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  run(d, "init", "-q", "--bare", "-b", "main", "remote.git");
  run(d, "clone", "-q", "remote.git", "work");
  fs.writeFileSync(path.join(d, "work", "f"), "x"); run(path.join(d, "work"), "add", "f"); run(path.join(d, "work"), "commit", "-qm", "c"); run(path.join(d, "work"), "push", "-q", "origin", "HEAD:main");
  // a git shim that fails the first N fetches the way a concurrent fetch does
  fs.mkdirSync(path.join(d, "bin"));
  fs.writeFileSync(path.join(d, "bin", "git"), `#!/bin/sh
case " $* " in *" fetch "*)
  n=$(cat "${d}/count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${d}/count"
  if [ $n -le ${failFirst} ]; then echo "${message}" >&2; exit 1; fi;; esac
exec ${REAL_GIT} "$@"
`, { mode: 0o755 });
  return d;
}
const fetch = (d, tries = 5) => spawnSync("bash", ["-c", `. '${HELPER}'; fetch_retry '${d}/work' origin main`],
  { encoding: "utf8", env: { ...process.env, PATH: `${d}/bin:${process.env.PATH}`, FETCH_RETRY_SLEEP: "0", FETCH_TRIES: String(tries) } });

test("a fetch that loses a ref-lock race is retried and succeeds", () => {
  const d = world(2, "fatal: cannot lock ref 'refs/remotes/origin/main': is at aaa but expected bbb");
  try {
    const r = fetch(d);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(d, "count"), "utf8").trim()).toBe("3");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("a fetch that keeps losing gives up after FETCH_TRIES", () => {
  const d = world(99, "fatal: cannot lock ref 'refs/remotes/origin/main': is at aaa but expected bbb");
  try {
    expect(fetch(d, 3).status).not.toBe(0);
    expect(fs.readFileSync(path.join(d, "count"), "utf8").trim()).toBe("3");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("a failure that is not a lock race is not retried", () => {
  const d = world(99, "fatal: could not read from remote repository");
  try {
    expect(fetch(d).status).not.toBe(0);
    expect(fs.readFileSync(path.join(d, "count"), "utf8").trim()).toBe("1");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("integrate.sh and batch_ship.sh fetch through the retrying helper", () => {
  for (const f of ["integrate.sh", "batch_ship.sh"]) {
    const s = fs.readFileSync(path.join(ROOT, "scripts", f), "utf8");
    expect(s).toMatch(/fetch_retry/);
    expect(s).not.toMatch(/timeout 60 git -C "\$\w+" fetch -q "\$rem" main/);
  }
});
