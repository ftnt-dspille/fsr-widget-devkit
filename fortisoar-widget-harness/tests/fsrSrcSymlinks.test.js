"use strict";
// fsr_src/ holds platform extracts that each developer fetches (make assets) and that agent trees LINK to the shared
// checkout (scripts/agent_tree.sh create). Those links once got committed (`git add -A` in a tree), and the merged
// symlinks pointed at themselves in the shared checkout: its real fsr_src/app_min, widgets and *-extracted
// directories were replaced by loops, so the harness lost /_fsr/app.unmin.js. Two guards:
//   1. no symlink is tracked anywhere (a committed symlink is machine-specific by construction here);
//   2. the ignore rules ignore a SYMLINK of those names (a trailing-slash rule only matches directories).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const GITENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete GITENV[k];
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { env: GITENV, encoding: "utf8" });

test("no symlink is tracked in this repo, and none points at an absolute path or at itself", () => {
  const links = git(ROOT, "ls-files", "-s").split("\n").filter((l) => l.startsWith("120000 "));
  const bad = links.map((l) => {
    const [, sha] = l.split(/\s+/); const p = l.split("\t")[1];
    return `${p} -> ${git(ROOT, "cat-file", "-p", sha).trim()}`;
  });
  expect(bad).toEqual([]);
});

describe("the ignore rules cover links that agent trees create under fsr_src", () => {
  const NAMES = ["app.unmin.js", "app_min", "widgets", "widgets-extracted", "templates-extracted", "controllers-extracted"];
  test.each(NAMES)("a symlink named fsr_src/%s is ignored, so git add -A can never commit it", (name) => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fsrsrc-")));
    try {
      git(d, "init", "-q", "-b", "main");
      fs.copyFileSync(path.join(ROOT, ".gitignore"), path.join(d, ".gitignore"));
      fs.mkdirSync(path.join(d, "fsr_src")); fs.writeFileSync(path.join(d, "fsr_src", "index.js"), "// tracked\n");
      fs.symlinkSync(path.join(d, "fsr_src", name), path.join(d, "fsr_src", name));   // the self-referencing shape that slipped in
      git(d, "add", "-A");
      expect(git(d, "ls-files").split("\n").filter(Boolean)).toEqual([".gitignore", "fsr_src/index.js"]);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});
