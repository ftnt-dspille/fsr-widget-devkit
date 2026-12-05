# FSR all-widgets -- project instructions

New here? `ONBOARDING.md` (repos, `make setup`, compat matrix), then
`CONTRIBUTING.md` (build/test/ship). Each widget under `widgets-src/<name>/` is
its **own git repo** (check its branch with `git -C widgets-src/<name> branch --show-current`):
commit inside that repo, not here.

## Verify before you trust

- Docs, trackers and memory go stale. Before acting on "release owed", "X is
  broken" or "pin is Y", check git and code: `info.json` version, the connector's
  `requirements.txt` pin, `git log`.
- `make doctor` (~15s, `LOCAL=1` for no box) is the preflight: box, version, env, hooks, and
  warnings when a lap step trends over budget or a doc names a missing target or path.
  Run it before believing a live result. `make session-health` triages failing chat tools.
- One box knob: `BOX=<alias>` (pyfsr registry; the connector's `scripts/box.sh --list` shows the
  targetable aliases). No default box.
- If grep finds nothing in a file you know exists, use `/usr/bin/grep`: the
  interactive `grep` is a ugrep wrapper that skips big files.
- Find a repo: `bash scripts/repo_paths.sh <conn|framework|root|agenticAssistant|agenticAssistantMonitor>`.

## The product and where work is tracked

`agenticAssistant` and `agenticAssistantMonitor` are the surfaces of the
**FortiSOAR Agentic Assistant**: "AI finds the pattern. A playbook runs it forever."
Four promises: **P1** investigate with cited verdicts · **P2** tier-gated,
analyst-approved actions · **P3** reach on-prem targets · **P4** bottle each
investigation into a playbook. The widget is the window; the connector is the engine.

- **Roadmap:** `ROADMAP.md` in `~/PycharmProjects/agentic-assistant-tracker` (private) is
  the source: edit it there, commit, and push it like any other repo (the user owns
  releases, not pushes). §1-2 is the fastest context load.
- **Board:** https://github.com/users/ftnt-dspille/projects/1. **Claim a card before
  working it** (several agents run in parallel) and close or update it in the same
  session. Card ops: the framework's `scripts/tracker.sh`, never raw `gh issue`.
- **Local-only detail:** `docs/plans/` is gitignored because it carries box details.
  Index: `docs/plans/INDEX.md`.

## The dev loop: three commands

Work in a worktree off origin/main (one repo) or an agent tree (`make agent-tree NAME=<n>
REPOS="connector=new:fix/x ..."`, then `eval "$(bash scripts/agent_tree.sh env <n>)"`), never in
the shared checkouts: they hold other people's WIP, so never `git stash`, `pop` or rebase there.
Speed first: each step is meant to take seconds to a few minutes, and none waits for another agent.

1. **`make check`**: the tests for what you changed, no box. Root: the jest files the diff touches
   or names. Connector and framework: the pytest files it touches or imports (plus the tool sweep
   and the type gate). Widget: its unit tests. Everything runs in a Linux container (no engine:
   `NOT RUN`, never a silent host run); it covers uncommitted and untracked files. A part with no
   mapped test prints `NOT RUN`: that is not a pass, so add the test. Slow, model-bound checks are
   their own commands: `make local-chat` (below) and `make test-e2e-spec SPEC=<file>`.
2. **`make integrate`, then `make dev-ship BOX=<experimental alias>`**. Each repo (root, framework,
   connector, the two widgets) has a shared branch `integration`: the union of finished, checked
   features. Commit on your branch, run `make check`, then `make integrate` merges the branch into
   `origin/integration` and pushes it (a lost race is fetched and retried; a conflict tells you to
   merge `origin/integration` into your branch). `make dev-ship` puts the `integration` heads on
   the box, recycles, and runs the live sanity once. It never deploys a feature branch or a working
   tree, and it is additive: the sha last deployed per repo is recorded
   (`~/.cache/fsr-dev-ship/<box>.json`) and a deploy whose integration head does not contain it is
   refused (merge integration first). A short lock, held only while it runs, stops two overlapping
   deploys; there are no leases and no queue. BOX is required; a stable box is refused. dev-ship does
   not stop for another agent's working-tree deploy (see below): it names whose work in progress it
   replaces, and goes on.
   **Working trees may go to an experimental box too** (connector `make dev-push`, `make ship-dev`),
   under one rule: every deploy contains what is already running. Those paths read the same record
   (`scripts/box_record.sh`: per repo the sha, who deployed it, branch, dirty flag, time); if the box
   runs work your tree lacks they merge it, and `origin/integration`, into a temporary detached copy of
   your tree (your uncommitted and untracked files included), deploy that, and record it. Your own tree,
   index and branch are never touched and nothing is stashed. A conflict stops the deploy before
   anything is copied, naming the files and the other agent's branch. `ACTION=status|restore` are
   unchanged.
3. **`make batch-ship BOX=<experimental alias>`**: dev-ship the integration heads, require live sanity
   VERIFIED and green CI on them, write ONE batch stamp, then promote integration to main in
   dependency order (framework, connector, widgets, root) with `make promote`, the only thing that
   moves main. `DRY_RUN=1` checks without deploying or merging. The full proof beyond that is
   `make release-check` (full connector suite in the container, the framework suites, green CI on
   every main); `make stable` refuses unless it passed on the exact mains it installs.

**The proof is live**: every change ends verified on an experimental box (integrate, dev-ship,
then read back its effect). Offline tests mock the box boundary and miss what breaks live, so they
are a fast filter, not the proof. `make local-chat` (default bundle; `BUNDLE=<name> ASK=...` to
steer) runs the real widget against the real connector with Frank or a fake model and saves a
screenshot, transcript and tool calls: a quick look before the box, never a substitute for it.

CI is never out of sight: `make doctor` prints each repo's latest main CI (root, connector,
framework, the two widgets) and flags a red main with its failing job.

Everything else (`promote`, `dev-push`, `ship-dev`, `doctor SANITY=1 STAMP=`, `framework-path`) is
internal: the three commands call it, so do not type it. Drill-downs while iterating:
`make test-unit WIDGET=<n>` or `TESTS=<file>`, `make test-e2e-spec SPEC=<file>`,
`make widget-inspect ARGS='--widget <n> ...'` for DOM facts. `make test-docker TESTS="<pattern>"`
runs the shell-heavy tooling suites in seconds in a Linux container (a local check, not proof). A
widget worktree goes at `<dir>/widgets-src/<name>` (the harness finds widgets through its real path;
check links the harness beside it). Version bumps for a stable box are automatic:
`make batch-ship` patch-bumps (step 0, `scripts/auto_bump.py`, through `scripts/bump.sh` and the widget CLI) every
package whose content changed under an already-used version, so nobody bumps by hand. `FORCE_BUMP=conn,agenticAssistant,agenticAssistantMonitor`
(any of them) forces one that no install record explains.

## Rules

- **The only thing off limits is publishing a release**: GitHub tags and release objects, and the PyPI
  publish they trigger (`make release`, `make release-ship`, `make deploy FW=...`). Never force-push or push
  an unpromoted `main`. Everything else on the lab boxes is the agent's to run without asking: `make dev-ship`, `make batch-ship`,
  box deploys, installs, `make stable`, staged faults, approving action cards in a test.
- **A stable-role box (the customer demo) takes code only through `make stable BOX=<alias>`**
  (Import Wizard over REST). Every ssh path refuses it, with no override; do not
  look for one. `make stable` refuses unless each repo is clean, on remote main, and VERIFIED on an
  experimental box.
- Main moves only through promote (inside `make batch-ship`, which needs the batch stamp); a hook
  refuses any other update of main. Never loop `make promote` in the shell: `batch-ship` does it.
- Bumps: automatic in batch-ship; by hand only `bash scripts/bump.sh` (connector) or the widget CLI (needs no server). Never hand-edit `info.json` version or releaseNotes (a hand edit
  desyncs the controller name). Rename with the `widget rename` CLI.
- Commits: author as the user, no AI attribution lines. A global hook rejects en and em dashes;
  the connector is latin-1 on the box, so write hyphens. Never skip git hooks.
- Every repo's primary branch is `main`, never `master`. Scripts run bash through env
  (`#!/usr/bin/env bash`, `bash x.sh`: Homebrew bash 5); never `/bin/bash` (macOS 3.2).
- When a core tool (check, integrate, dev-ship, doctor, hooks) blocks you, fix the tool in its repo
  with a test; don't work around it with scratchpad worktrees or scripts. A new check goes inside
  an existing command, never as a new target or flag to remember; prune as much as you add.
- Content checks (lab IPs and hostnames, secrets, AI attribution) belong at commit (pre-commit,
  commit-msg), with pre-push only as a backstop. GitLab-only repos skip the lab-IP scan; keys and
  attribution stay blocked everywhere.
- Never hand-start a server, never run `pnpm exec playwright` or `pnpm jest` directly (refused
  under Claude Code; go through make). Specs build URLs from `baseURL`, never a literal port.
  Headed targets only when the user is at the machine.
- **A test for a fix must be shown red without the fix**: remove the fix in a scratch worktree, see
  it fail, restore. **A skip is not a pass**: report skipped tests as not run, with the reason.
- Every widget change ships with a test (controller logic: jest; DOM/CSS: e2e). Card tests assert
  content, not shape. Verify the write, not the card: check the effect on the box.
- Models: Frank (free gateway, at most 3 concurrent turns) first when reachable; otherwise paid
  Haiku without asking; live Sonnet for verification only. Routine verification is small: the fast
  tiers plus a deterministic sample, 2 runs. Full sims are for sprint gates.
- To verify a finished widget change, delegate to the `widget-change-verifier` agent.
- Briefs for subagents repeat these rules, point at the exact file section to read, give a time
  budget and sample size, say "run anything over ~2 min in the background and wait for its notice;
  never poll with sleep loops", and default to Sonnet. Default scope: one widget or the assistant
  solution pack, never every widget.
- Procedures live in skills: box-live-runs, worktree-test-env, session-diagnosis-regrade,
  connector-dev-deploy, fortisoar-platform-gotchas, agentic-eval-method.

## Chat widget (agenticAssistant)

- Connector identity has one source: the widget's `fsrPbAgent.service.js`. Test
  infra derives it through `fortisoar-widget-harness/tests/live/lib/connectorIdentity.js`.
  Never hardcode a copy.
- `widgetAssets/js/fsrPbRender.js` is compiled from `fsrPbRender.ts`. Edit both, or
  edit the `.ts` and regenerate. `tests/renderTsJsParity.test.js` enforces parity.
- Analyst-facing text never shows tool names, ids, enum values or JSON paths. It
  has no emoji and no em dashes. Icons are CSS-mask SVGs (`class="ic ic-*"`, since
  commit 15658c3). Cards are not restated in prose.
- The guard and approval rules live in the connector and framework, not here (see
  `fsr-playbook-framework/docs/GUARDS.md`).

## Harness and knowledge base

- `KNOWLEDGEBASE.md` is the first stop for any widget change. Platform gotchas you
  discover go into it in the same change (matching section, or
  `fortisoar-widget-harness/docs/kb/<topic>.md`). If the KB is wrong about something
  you touched, fix the KB text too.
- Dev server: `make dev` (port 14400); `make stop` kills dev and test servers. Harness
  details: `fortisoar-widget-harness/CLAUDE.md`.
- FortiSOAR schema and API questions: `soardocs <query>` first.

## Public-repo hygiene

No lab IPs, hostnames, box ports, credentials or capture dates in tracked files
(comments and test headers included). Use placeholders; box details go only in
gitignored `docs/plans/`, `scratch/`, `.env*` or memory.
