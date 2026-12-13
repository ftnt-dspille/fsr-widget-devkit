# Writing tests that pass in this framework

Every widget change ships with tests: **controller logic → jest**, **DOM/template
→ Playwright e2e**. This guide captures the conventions that aren't obvious -- the
ones that otherwise cost an afternoon. Read it before writing your first spec.

## The two test types

| | jest (unit) | Playwright (e2e) |
|---|---|---|
| Tests | controller view-model logic | real DOM rendered in the harness |
| Runs in | jsdom (no browser) | headless Chromium |
| Needs SOAR assets? | **No** | **Yes** -- `make assets` first |
| Spec lives in | `widgets-src/<widget>/tests/*.test.js` | `widgets-src/<widget>/tests/e2e/*.spec.js` (widget repo); harness-owned specs in `fortisoar-widget-harness/tests/e2e/` |
| Run with | `make test-unit WIDGET=<widget>` | `make test-e2e-spec WIDGET=<widget>` |

Always run through the Makefile -- it owns the dev (14400) / test (14401) ports
and kills stale servers. Never hand-start a server or call `playwright` directly.

## Controller naming -- the harness lint will block you

The harness refuses to mount a widget whose controllers aren't named by
convention, and a blocked mount makes **every** e2e for that widget fail with
"element(s) not found" (the widget never renders). The rule:

| Controller | Name pattern | Example (widget `incidentSummary` v1.0.0) |
|------------|--------------|-------------------------------------------|
| view | `<name><numericVersion>DevCtrl` | `incidentSummary100DevCtrl` |
| edit | `edit<PascalName><numericVersion>DevCtrl` | `editIncidentSummary100DevCtrl` |

`<numericVersion>` = the `info.json` version with dots removed (1.0.0 → `100`).
`make new-widget` and `widget bump` generate/rewrite these for you -- don't
hand-edit the digits. If e2e fails to render, check the harness error panel: a
`[edit-controller-mismatch]` / `[stale-version-ref]` lint there is the cause.

> **Never hardcode the dotted version in the controller** (even in a comment) --
> the harness `stale-version-ref` lint blocks bootstrap on a stale literal after
> a bump, and a jest guard asserts `info.json.version` never appears verbatim in
> `view.controller.js`. Derive it from the served script URL instead.

## Unit tests (jest)

Pattern (see `widgets-src/_template/tests/view.controller.test.js`): boot a bare
`cybersponse` module, `require()` the controller IIFE (it self-registers), then
`$controller`-instantiate it with mocked injectables and assert the view-model.
angular + angular-mocks resolve from the harness `node_modules`.

```js
angular.module("cybersponse", []);
require("../widget/view.controller.js");
// then window.angular.mock.module / .inject to instantiate "<name>100DevCtrl"
```

Keep view logic pure and small so it's exercisable without a browser. Integration
assertions check **every** case (`expect(failures).toEqual([])`) -- don't stop at
the first success.

## Targets that reach a box

This table is the one authoritative list (CLAUDE.md points here). Everything not
listed runs offline: unit, the mock e2e gate, introspect (hermetic), `turn-hermetic`,
and `widget-inspect` against the local dev server.

Every box target here and in the connector repo takes ONE selector, `BOX=<alias>`:
an alias in the pyfsr registry (`~/.pyfsr/instances.toml`) on the connector's
`scripts/box.sh` list (`scripts/box.sh --list`). `box.sh` asks `pyfsr instances env`
for the env file and the ssh target (an `[instances.<alias>.appliance]` subtable;
no `~/.ssh/config` alias needed). There is no default box, and a box with no ssh
profile is refused by anything that needs ssh. `make doctor` lists registry problems
(alias missing, no answer, no ssh profile). Retired knobs (`ENV`, `FSR_ENV`,
`SHIP_ENV`, `SWEEP_ENV`, `MATRIX_ENV`, `LIVE_ENV`, `SSH_HOST`): for one release a human
gets a warning and a registered env file maps to its alias; agents are refused.

| Target | Reaches the box when |
|---|---|
| `make stable` | the box is a stable box (`role = "stable"`), over REST only: the promoted mains go through the Import Wizard, then live sanity. Refused unless the stable guard passes (below) |
| `make dev-ship` | an experimental box only: deploys the `integration` heads of all five repos over ssh/REST, then live sanity once. A stable box is refused |
| `make batch-ship` | an experimental box only: dev-ship, then the batch stamp and promote of integration to main |
| `make ship-verify` | an experimental box only: deploys over ssh, then live-sweeps the same box. A stable box is refused |
| `make test-live-sweep` | always: the live sweep |
| `make test-mcp-surface-live` | always |
| `make test-matrix-live` | always, headed (WAF blocks headless) |
| `make test-designer-stage-live` | always; pushes and deletes a scratch playbook |
| `make test-designer-apply-live` | always (docubot); pushes, saves and deletes a run-tagged scratch playbook |
| `make introspect-soar` | always: renders the deployed widget against the baseline |
| `make doctor` | reads the box (`LOCAL=1` skips it); `SANITY=1` adds the live sanity pass |
| `make session-health` | reads box sessions (`SOURCE=local` skips it) |
| `make test-e2e-spec` | only with `E2E_LIVE=1` (live wire, `&real=1`; no BOX) |

**Stable boxes.** A registry entry with `role = "stable"` (the customer demo) takes
code only through `make stable BOX=<alias>`. That target builds the promoted mains and
uploads one solution-pack zip through the FortiSOAR Import Wizard's import API (pyfsr
`import_config`): the connector tarball (with the framework wheel built from the
framework's main checkout bundled inside, so the box's pip needs no PyPI for it), both
widget tarballs packed fresh by the harness packager, and the dashboard. It runs no
ssh, rsync or PyPI step against the box. Every ssh push target (`dev-ship`,
`ship-verify`, `dev-push`, `ship-dev`, the connector `deploy`/`deploy_chain`)
refuses a stable box, with no override; `scripts/box.sh` `_bx_check_push_role` is the
one check. `make stable` runs `scripts/stable_guard.py` first. It refuses unless the box
is stable, each source repo (monorepo, framework, connector, both widgets) is clean on
its package inputs, on `main`, and equal to its remote's `main`, and each HEAD has a
VERIFIED, clean live-sanity stamp whose box reads `role = "experimental"`. Then it
builds and imports (idempotent: a box that already carries the same heads and
versions is not re-uploaded; `ARGS=--force` reinstalls; `ARGS=--build-only` stops before
the box), and runs live sanity on the box, stamping the five heads.

Worktrees need no hand-set paths: `WIDGETS_SRC` defaults to the main checkout's
`widgets-src/` when the worktree's is empty, and the connector's `FSR_SRC` and venv
default to the main checkout's siblings.

**Connector python env.** One declared env, one resolver (connector
`scripts/dev_env.sh`; every make target, script and hook asks it). The env lives at
`$FSR_DEV_VENV`, default the connector main checkout's `.venv`, so every worktree
shares it. `make setup` (in the connector repo) builds it with `uv` from
`pyproject.toml` + `requirements.txt` and stamps their hash; `FRESH=1 make setup`
recreates it. A missing, unstamped or stale env stops the run with that fix command
instead of falling back to some other venv; `make doctor` reports it. `make test`
prints its shuffle seed (replay with `SEED=<n>`).

## Live sanity (every dev push)

A ~40-90s live pass that runs at the end of every push path: `make dev-ship`
here (and `make batch-ship`, which runs it), and the connector repo's `make deploy`
(release path) / `make ship-dev` (its `scripts/live_sanity_hook.sh`). To re-check a box without
pushing: `make doctor BOX=<name> SANITY=1` (there is no separate target).
`SKIP_LIVE_SANITY=1` opts out and prints a loud "live sanity NOT run" line.

One implementation: `scripts/live-sanity.sh` (box via the connector's `scripts/box.sh`, no
default box) runs `fortisoar-widget-harness/scripts/live-sanity/run.js`. Checks
are a registry in `checks.js` (one entry each; lanes run in parallel):

| Check | Proves |
|---|---|
| `box_login` | login works, the connector is installed, a config is marked default |
| `connector_health` | `health_check` on that config: LLM reachable, reference DB present |
| `workers` | every worker on the installed version (`verify_workers.py`) |
| `chat_turn` | ONE real turn on the default config: a tool reads the newest alert and the answer quotes its name (connector `sanity_record_lookup`) |
| `widget_versions` | each widget in scope is installed at its local `info.json` version |
| `assistant_mount` | headless: the assistant drawer mounts on an alert, no console error attributable to the widget |
| `monitor_loads` | headless: the Monitor renders on a throwaway dashboard (deleted after), no widget console error |
| `designer_stage` | no LLM: an edit stages into the real designer, nothing written (`designerStage.live.test.js`) |
| `designer_apply` | joins automatically once `test-designer-apply-live` is in the Makefile |

Verdict: `[[LIVE-SANITY-VERIFIED]]` all passed; `PARTIAL` no failure but a check
was skipped (listed under NOT RUN with the reason; exit 0); `FAIL` any failure,
or nothing passed (exit 1, which fails the push). Headless only: a WAF that
refuses headless makes the UI checks NOT RUN, never a headed window.

**Stamps.** Each run started by a push writes, for every repo that push put on
the box, `~/.cache/fsr-live-sanity/<repo>/<sha>.json` (override the dir with
`FSR_LIVE_SANITY_DIR`; never tracked):

    { "repo", "path", "branch", "sha", "dirty", "box", "verdict",
      "checks": [{"name", "status", "detail"}], "timestamp" }

`repo` is the main checkout's directory name (worktrees stamp as their repo).
Every verdict is stamped; the latest run for a sha wins. `dirty: true` means the
box ran uncommitted code, so the stamp never proves the commit. A doctor
re-check writes no stamp (it pushed nothing). Reader for merge gates:
`node fortisoar-widget-harness/scripts/live-sanity/stamp.js status --repo <r> --sha <sha>`
exits 0 only for a clean VERIFIED stamp.

## Box call patience (one policy)

Every call that reaches a box (doctor, verify_workers, the stable install's worker check, the
live sanity) goes through one policy: `connector/scripts/box_policy.json`, applied by
`connector/scripts/box_patience.py`. A transient failure (client timeout, a 502/503/504 from the
gateway) is retried with backoff up to the deadline (several minutes). A box that answers only
after retries is a WARN ("slow but healthy"), never a FAIL. A synchronous `chat_turn` is never
used by a check: the turn is submitted detached and polled (`chat_poll`), because the gateway
cuts a held-open request with a 504. Do not add a fixed short timeout on a box call.

## Guardrails

Claude Code sets `CLAUDECODE=1` in every shell it spawns. Under it, the rules below
are enforced where the effect happens, after the shell has interpreted the command,
so quoting, wrappers and `eval` cannot get past them. A human shell (no `CLAUDECODE`)
is never refused. A human who means to deploy from an agent shell passes
`CONFIRM_DEPLOY=1` on the command line.

| Layer | Refuses | Where |
|---|---|---|
| Makefile `deploy-guard` | `make release` only (the GitHub publish path: tag + `gh release`) unless `CONFIRM_DEPLOY=1`. Box deploys (`ship-verify` on an experimental box, `dev-ship`, `batch-ship`, the stable install) are the agent's: only publishing a release is the user's | "Effect-level guards" block at the top of the `Makefile`. Every protected target depends on it, so it runs before any prerequisite (`harness-build` included). `make -n` prints it and runs nothing. |
| Runner refusal | a jest or Playwright run unless a make target set `VIA_MAKE=1` | `fortisoar-widget-harness/scripts/via-make-guard.js`, called by the jest `globalSetup` (`jest.config.js`, `jest.live.config.js`) and by `playwright.config.ts`. The Makefile sets `VIA_MAKE=1` only on the runner targets, in the same block. |
| Script headers | `release.sh` and `widget.js ship` unless `CONFIRM_DEPLOY=1` (`ship.sh`, `widget.js push`, `install.sh`, `soar-add-theme.sh` are box deploys and run for an agent) | The first statement of each script, or the subcommand handler in `widget.ts`. `make loop` exports `VIA_LOOP=1` so the connector's loop can still widget-push through `ship.sh`. |
| `make promote` + git hook | any update of `main` (commit, merge incl. fast-forward, reset, pull; not `git update-ref` plumbing, which skips the hook; a permission deny rule covers the usual spelling) under `CLAUDECODE`, except the one `make promote REPO= BRANCH=` makes after finding a VERIFIED, clean live-sanity stamp for the branch head (or a stamped commit with the identical tree). `ALLOW_UNVERIFIED=1` is human-only | `scripts/promote.sh`; `scripts/githooks/reference-transaction` (aborts in the `prepared` phase; promote hands it a one-shot `<old> <new>` allow file in the git common dir). `make setup` points this repo and every `widgets-src/*` repo at `scripts/githooks` (repo-local `core.hooksPath`; shims chain to the global hooks). For another repo: `bash scripts/install-git-hooks.sh <repo>`. |
| Connector/framework scripts | connector `deploy.sh`, `deploy_chain.sh`, `ship_dev.sh`, `dev_push.sh`, `dev_push_deps.sh`, `install_to_fsr.py` run directly under `CLAUDECODE` (no `MAKELEVEL`/`VIA_MAKE`); framework `release.sh` without `CONFIRM_DEPLOY=1` | `scripts/via_make_guard.sh` sourced first in each connector script; top of framework `scripts/release.sh`. |
| Stable box | every ssh push target (`dev-ship`, `ship-verify`, connector `dev-push`, `ship-dev`, `deploy`) on a `role = "stable"` alias, with no override; `make stable` on a non-stable alias, or without the stable guard passing | `scripts/box.sh` `_bx_check_push_role` (every `push` token); `scripts/stable.sh` runs `scripts/stable_guard.py` before the install. Tests: connector `tests/test_box.py` (stable role), `tests/test_stable_guard.py` (the guard). |
| Permission rules (advisory) | git `stash`, `rebase`, `push`, `merge`, `update-ref`, `commit --no-verify` / `-n`, `-c core.hooksPath`; bare jest/Playwright (direct, npx, pnpm); `scp`, `rsync`; direct deploy/install scripts and `widget.js push/ship`; the release make targets | `permissions.deny` in `.claude/settings.json`, matched by Claude Code itself. Per the Claude Code permissions docs a Bash deny pattern covers the usual spelling and is NOT a security boundary (`bash -c`, quoting, `git -C . push` get past it). It replaced a shell-parsing PreToolUse hook that kept drawing parser-bypass review findings; the docs say to use permission rules, not a hook, for hard allow/deny. The effect guards above are the enforcement. |

Not guarded at effect level, on purpose:
- `doctor`, `session-health` and the other test targets: dev iteration and reads. CLAUDE.md governs them.
- Live tests (`test-live-sweep`, `test-matrix-live`, `test-designer-stage-live` and the rest): they read or write a box, but they are tests, not deploys.
- Scripts that drive Chromium in-process (`widget-inspect`, `introspect`, `introspect-soar`, `widget.js verify-remote`). They do not load the Playwright config, so the runner refusal does not reach them. Their make targets carry `VIA_MAKE=1` as a marker only.

Known limits:
- `CONFIRM_DEPLOY` and `VIA_LOOP` are ordinary environment variables, so an agent can set them itself. The guards stop reflexive and accidental runs. They do not stop a deliberate bypass; keeping that variable out of agent sessions is a policy.
- The promote gate refuses a fast-forward `git merge` into main AFTER git has updated the index and working tree, so a refused agent merge leaves the branch's changes staged in that checkout (`git reset --hard` is refused too; a human cleans it up). The `git merge` permission deny rule is what usually prevents the attempt. Repos with their own hooks (connector, framework) get the same block through `scripts/install-git-hooks.sh --chain <repo>`: it writes `<git-common-dir>/fsr-guard-hooks/` (the guard plus shims that still run the global hooks / `.git/hooks` / the old repo-local hooks dir, recorded in `fsr.guardOriginalHooksPath`) and points `core.hooksPath` at it. Re-run it after `make hooks` in the connector (which resets `core.hooksPath`) or after editing `scripts/githooks/reference-transaction`. docubot is not set up yet.
- The permission deny rules match the usual spelling only, so `bash -c "git stash"` gets past them. They catch honest slips; the effect guards above are what hold.

Checking it:
- `make test-full` (alias `make test`) runs `viaMakeGuard.test.js`, `makeDeployGuard.test.js` and `deployScriptGuards.test.js` (harness tests). They pass under `CLAUDECODE=1` only through the make targets.
- **Ships run only the shipped thing's tests.** `make test-unit` (what `ship-verify` calls) skips the repo's own tooling suites, the push/promote/guard/box-role tests that spawn make and git hundreds of times (`TOOLING_SUITES` in `fortisoar-widget-harness/jest.config.js`, the one list). They run in the repo's own gate: `make test-full` (= `make test`, `test-unit FULL=1 WIDGET=all`); run it before `make promote`. The connector does the same: `deploy.sh` and `loop.sh` pass `SKIP_TOOLING_TESTS=1` (`FULL_GATE=1` opts in), `make test` and pre-push run everything.
- `promoteGate.test.js` (harness): promote refuses with no stamp, PARTIAL, FAIL, dirty, or another commit's stamp; fast-forwards and merges with a VERIFIED clean stamp (keeping unrelated WIP); the git hook refuses ff/merge/reset/update-ref/commit on main under `CLAUDECODE`.
- `guardOtherReposInstall.test.js` (harness): the `--chain` install on a framework-style repo (global hooks + `.git/hooks`) and a connector-style bare repo (relative `scripts/hooks`, main in a worktree): main updates refused (ff, update-ref without an old value, `branch -f`), branch commits and integ merges allowed, every pre-existing hook still runs, `make promote` still lands.

## E2e tests (Playwright)

**Widget specs live in the widget repo, at `widgets-src/<w>/tests/e2e/*.spec.js`.**
The harness's `playwright.config` has two projects: `chromium` walks the harness's
own `tests/e2e/`, and `widgets` walks `widgets-src/*/tests/e2e/` (the real path, so
a `WIDGETS_SRC` worktree runs its own specs). A spec in a widget's `tests/e2e/` is
discovered. The `widgets` project exists only when `widgets-src` resolves, so
`make setup` / `make widgets` must have cloned the widget first. `make new-widget`
scaffolds the right place.

The harness mounts widgets by `info.json` **name**, and selects which to render
from `localStorage`. Seed it before page scripts run:

```js
// resolve the mounted id (survives version bumps) via the harness API
const { widgets } = await (await request.get(`${HARNESS}/_fsr/widgets`)).json();
const id = widgets.find((w) => w.name === 'incidentSummary').id;   // "incidentSummary-1.0.0"

await page.addInitScript((wid) => {
  localStorage.setItem('harness.widget', wid);
  localStorage.setItem('harness.ctx', 'dashboard');
  localStorage.setItem('harness:config:' + wid, JSON.stringify({ title: 'Alice' }));
}, id);
await page.goto('/', { waitUntil: 'domcontentloaded' });
await expect(page.getByTestId('incident-summary-greeting')).toHaveText('Hello, Alice');
```

Conventions that matter:
- **`data-testid` on every element you assert/drive** -- kebab-case, prefixed by
  the widget (`incident-summary-…`). `getByTestId` is selector-stable across
  template churn; CSS classes are not.
- **Don't put `data-ng-controller` on the view root** -- the harness (and SOAR
  after publish) wraps the widget with its own; a second one creates a dead
  parallel scope and nothing renders. (KNOWLEDGEBASE.md §18.)
- Let Playwright auto-retry: `await expect(locator).toHaveText(...)` waits for the
  async Angular mount; no manual sleeps.

### Concurrent e2e runs get their own ports

Several sessions (and the IDE) run e2e on this machine at once. Each run now
claims a free server pair from 14401 upward (`tests/e2e/_port.js`, a pid lock
under the OS tmpdir), writes its artifacts to `test-results/e2e-<port>/`, and
never adopts a server it did not boot. The make targets reap only *orphaned*
harness servers (`scripts/reap-e2e-orphans.sh`: `server.js` with ppid 1) instead
of `kill -9`-ing whatever held 14401 -- which is what used to kill a run
mid-flight (exit 137, or a wall of `net::ERR_CONNECTION_REFUSED`).
`E2E_BASE_PORT=<n>` pins a pair; `E2E_REUSE=1` restores the fixed 14401 +
server reuse for a watch session. A spec builds URLs from `baseURL` or
`process.env.E2E_BASE_PORT`, never a literal port.

### Fresh worktrees need setup

A new `git worktree` has no `fortisoar-widget-harness/node_modules` (gitignored, so git never copies it).
Run **`make worktree-setup`** in it once: it links the primary checkout's install (an absolute symlink, used
only when the two `pnpm-lock.yaml` files are identical; otherwise it runs `pnpm install --frozen-lockfile`).
The link is ignored by the harness `.gitignore`, so `git status` stays clean. `make doctor` (and
`make worktree-setup CHECK=1`) says NOT RUNNABLE until it is done. In the primary checkout it is a no-op.

Two things are still per-checkout: `make test-unit` finds widgets through `fortisoar-widget-harness/widgets-src`,
a symlink to the repo-root `widgets-src/`, so a widget's tests need `ln -s ../widgets-src fortisoar-widget-harness/widgets-src`
in the worktree (without it jest reports "no test project" for the widget). The app shell
(`fsr_src/app_min`, `fsr_src/templates.min.*.js`) is gitignored too: copy those artifacts from a checkout that
has them to skip `make assets`, which needs a box login. Copy only those artifacts, never the harness `.env`.

### E2e needs the SOAR app shell

The harness renders widgets inside the real FortiSOAR app bundle, served from
`fsr_src/`. Those are Fortinet platform assets we don't redistribute -- run
**`make assets`** once (after setting `fortisoar-widget-harness/.env`) to fetch
them from your own licensed box. Without it, e2e fails with a
`/_fsr/templates.min.js` 500 / "harness boot failed". Unit tests don't need this.

## The dev loop -- the default while building the agent

Three commands (project CLAUDE.md): `make check` (tests for what you changed, no box), `make integrate` then
`make dev-ship BOX=<alias>` (the integration heads on a box, live sanity once), and `make batch-ship BOX=<alias>`
(dev-ship, CI, one batch stamp, promote). `make local-chat` is the box-free live test of your own code. `promote`
and `dev-push` / `ship-dev` are what they compose; they stay as internals. One live UI row while iterating: `make test-live-sweep ROWS=2` (~1 min,
`[[SWEEP-PARTIAL]]`).

**What's actually failing in real chats?** `make session-health` reads the box's
stored sessions (`LIMIT=30`, or `SOURCE=local`). It lists every failing tool call
with its input and output, and classes each one:
- `model_input`: the tool refused the arguments.
- `remote_input`: a remote system rejected the input and a rewrite worked.
- `guard`: a gate refused on purpose.
- `env`: box or config.
- `tool_bug`: the tool broke.

It marks whether the model fixed the call later in the same turn. For fixed
calls, it shows the exact argument paths it changed, which is usually the
sentence missing from the tool description. Start there before tuning prompts
or tools. `OUT=report.md` writes it to a file.

**Designer staging, proven live:** `make test-designer-stage-live`. It needs no
LLM and takes ~45s. It pushes a scratch playbook, applies an edit into the real
designer, and checks the canvas shows it without a reload and that the server
copy is unchanged.

**Apply, Save, Apply again, proven live:** `make test-designer-apply-live BOX=<name>`
(docubot drives it: `tests/docubot/designerApply.spec.ts`, ~1 min, no LLM;
`DOCUBOT=<kit>` points at a docubot checkout or worktree). It applies an edit,
clicks the designer's Save, then accepts an enhancement offer over the saved
canvas and saves again, reading the server copy after each step. The agent is
stood in for (YAML set where the agent sets it; the offer's chat_resume reply is
served with the widget's own staged playbook). It is the regression for Apply
refused with "Save or discard" after a designer Save.

Only a release or a proof needs the flow below: `make release-ship`, the full
sweep ×2, and `make doctor RELEASE=1`. That last one FAILs on a dev-pushed box.
Sweep logs are kept under `test-results/live-sweep/<timestamp>/`.

## Canonical build → test → deploy flow (use this, don't improvise)

One pipeline, one command. This is the consolidated path -- every step is a
Makefile target so the build/test/deploy story can't drift between sessions.

```
make ship-verify WIDGET=agenticAssistant [BUMP=patch]
```

runs, in order, failing fast:

1. **lint + typecheck** -- four gates, because there are **two different linters**:
   `widget.js lint` (the harness-server `HU.lintWidget`: controller naming /
   stale-version / required-files) **and** the standalone `lint-angular.js`
   (config-defaults, drawer-standalone, copyright-header, enableFor state-match…)
   **and** `lint-testids.js`, then `typecheck-widgets.js` (checkJs). The two
   standalone linters used to be reachable *only* via `pnpm lint` (no make target,
   no CI, no git-hook ran them) -- they're now wired here so their rules actually
   enforce on every ship. Don't "simplify" by dropping back to just `widget.js lint`.
2. **unit** -- `make test-unit` (jest; must exit 0 -- see "trustworthy green" below)
3. **e2e (mock)** -- `make test-e2e-spec` (all non-live specs; `[Ll]ive` excluded)
4. **introspect-gate** -- hermetic DOM/payload/console regression vs baseline,
   **scoped to the shipped widget** (`GATE_WIDGET=<w>`) so an unrelated widget's
   stale baseline can't block your ship. It still *renders* the whole fleet
   (~2.8 min); set `SKIP_INTROSPECT=1` to bypass when box-time is tight. Re-baseline
   an intended DOM/payload change with `make introspect`.
5. **deploy** -- `scripts/ship.sh` (bulletproof fresh-server start + push), pointed
   at the `BOX=<alias>` box
6. **live-sweep** -- the live sweep (real UI vs the real connector), on the **same**
   box step 5 deployed to

> **Which box does `ship-verify` deploy to, and grade?** One box, always: `BOX=<alias>`
> (required). The deploy and the live sweep both resolve that alias, so the sweep
> cannot grade a different box. The harness `.env` is not consulted by ship-verify.
> `ship.sh`'s target-mismatch guard still aborts if a stale `.harness-active-env`
> disagrees with the file it was handed.
>
> **Hermetic-tier specs must self-skip in the mock gate.** `make test-e2e-spec`
> globs *all* of a widget's e2e specs, but specs that need the **Seam C hermetic
> sidecar** (e.g. `*.seamHermetic.spec.js`) only work under `make turn-hermetic`
> (which starts the sidecar and sets `FSRPB_SEAMC_URL`). Guard them with
> `test.skip(!process.env.FSRPB_SEAMC_URL, …)` so they run under `turn-hermetic` and
> skip in ship-verify -- otherwise they red every ship with `seamc_sidecar_unreachable`.

Sub-commands you'll also use directly:

| Command | What |
|---|---|
| `make test-unit WIDGET=<w>` | jest only |
| `make test-e2e-spec WIDGET=<w>` | mock e2e only |
| `make test-live-sweep [RUNS=n]` | the live UI bug-hunt sweep, repeated `n`× |
| `make ship-verify WIDGET=<w> BUMP=<p>` | the whole pipeline above |

### The tiers, and what only each one can prove

Pick by the question you are asking. Nothing above a tier re-proves what it
already covers, and nothing below it can substitute.

| Tier | Command | Widget | Connector | Model | Data | Proves |
|---|---|---|---|---|---|---|
| mock e2e | `make test-e2e-spec` | real | client-side mock | -- | stubs | render / DOM behaviour |
| Seam C | `make turn-hermetic` | real | **real**, in-process | fake | cassette | the widget↔connector contract, deterministically, box-free |
| local matrix | `make test-matrix-local` | real | **real**, sidecar | **real** | box (proxy) | **agent behaviour on your working tree, graded** -- no ship |
| live matrix | `make test-matrix-live` | deployed | deployed | real | box | the **shipped** path |

The local matrix is the iteration loop: same grader, same rows, same verdict
ladder as the live matrix, but driven against the harness + connector sidecar
(`LOCAL_DEV.md`). It exists because the grader used to run **only** on the
shipped path, so every bug it could see cost a widget ship + a connector ship
before you could see it.

What it deliberately does **not** prove: the deployment seam -- the
`fsr-playbooks` pin, the on-box install, the worker recycle. Every outage in
that seam has been an ordering mistake, and only `release-ship` / `ship-verify`
covers it. Iterate locally, certify live.

Two guards keep a local run honest, both because their failure mode is a silent
green rather than an error:

- the driver reads `/_fsr/info` and **refuses to run** unless the harness was
  started with `FSR_LOCAL_CONNECTOR=1` -- otherwise `/api/integration/execute/`
  proxies to the *deployed* connector and the row would grade shipped code;
- it asserts `__agenticAssistant__.mockActive === false` after boot. The
  widget is mock-by-default on localhost; without `?mode=real` every row would
  pass against canned fixtures.

Both are covered by `tests/localUiDriver.test.js`, and both have been
mutation-proved (break the check, watch the test go red).

### Two tiers: hermetic mock gate vs live sweep

The mock e2e tier is **hermetic** -- it must never touch the FortiSOAR box, so a
box outage can't red a mock test. The harness enforces this with `FSR_HERMETIC=1`
(set by default for non-live e2e in `playwright.config.ts`):

- **Proxy fallthrough is disabled.** Anything not served from a local
  snapshot/stub returns a loud `599 HERMETIC-MISS: <path>` instead of silently
  proxying to forticloud. A miss is a *bug to fix* (snapshot or stub the path),
  not a flake to retry -- `GET /_fsr/hermetic-misses` dumps the worklist.
- **Platform chrome is served locally**: Monaco from `node_modules/monaco-editor`
  (pinned to the box's version), templates from `fsr_src/templates-extracted/`,
  and the boot reads (`/api/3/actors/current`, `/api/system/fixtures`) from
  harness stubs. `/_fsr/stylesheets` returns `[]` under hermetic (platform CSS is
  cosmetic; theme fidelity is a live-sweep concern). **Corollary: never assert
  on computed `backgroundColor` or `color` in hermetic e2e tests** -- SOAR's
  theme CSS is absent so ui-grid cells show CDN defaults (near-white `#fdfdfd`/
  `#f3f3f3`) regardless of the harness dark/light setting. Colour correctness is
  confirmed by the live harness browser (port 4401) with "Load FortiSOAR CSS"
  enabled, not by hermetic Playwright.
- Run with `retries: 0` and one dev server **per worker** (no boot contention),
  so a single failure is a real failure -- never masked as flaky-green.
- **The hermetic guarantee is enforced after the suite**, not just per-test: a
  Playwright `globalTeardown` (`tests/e2e/_hermeticTeardown.js`) queries every
  per-worker server's `/_fsr/hermetic-misses` and **fails the run** if any path
  leaked to the proxy -- even one no test happened to assert on. So `ship-verify`
  / CI go red on a new silent box dependency.
- Hot-reload (the SSE soft-remount on file change) is **off under hermetic** --
  under concurrent workers a stray FS event would otherwise re-mount a widget
  mid-test and wipe its in-flight state. Tests never edit source mid-run.

#### Default fixture layer -- record-context widgets mount with zero per-spec stubbing

A viewpanel/record-context widget fetches `GET /api/3/<module>/<id>?$relationships=true`
(and often `/api/integration/connectors/`) **before it mounts**. Under hermetic
mode the harness serves both by default, so a spec stubs only what's *unique* to
its scenario instead of re-stubbing the platform surface (and 599-ing the whole
suite when it forgets one):

- **Record:** `/api/3/<module>/<id>` returns a believable record. If the active
  widget ships `widgetAssets/fixtures/api3/record.json`, that's served verbatim;
  otherwise a minimal scaffold is synthesised from the URL (`@id`/`@type`/`uuid`/
  `name`/`recordTags`) -- enough to set `window.__HARNESS_RECORD` and mount.
- **Connectors:** `/api/integration/connectors/` returns the active widget's
  `widgetAssets/fixtures/api3/connectors.json`, else an empty-but-valid
  `{status,totalItems,…,data:[]}` envelope (real SOAR shape -- **not** hydra).
- **Per-widget resolution:** the harness page POSTs the mounting widget's id to
  `/_fsr/active-widget`, so the handlers know whose fixtures to read (one widget
  per per-worker server → race-free).
- **Reserved platform heads** (`model_metadatas`, `widgets`, `picklists`, …) are
  *not* treated as records -- they still surface as a loud `HERMETIC-MISS` so a
  genuinely-novel platform call can't hide behind a scaffold.
- **Fixtures are OPTIONAL and version with the widget.** Seed them (faithfully --
  snapshot a real response from the box) only when a scenario needs richer fields
  than the scaffold. Keep them lean (trim giant blobs like `sourcedata`).

The **live sweep** (`E2E_LIVE=1`, serial, `FSR_HERMETIC=0`) is the tier that grades
the real box. It is not the only target that reaches one: see "Targets that reach a
box" above. Refresh the local platform snapshot with `make assets` when
the box's FortiSOAR version bumps.

### The live sweep (`agenticAssistant.liveSweep.spec.js`)

Drives the widget **through the UI only** against the real
`connector-fsr-agentic-assistant` on the box in `.env`, across the four scenario
classes (entity-context triage, hunt chain, direct containment, build→create→
verify→delete). Gated on `E2E_LIVE=1 FSRPB_LIVE_UI=1` (the make target sets both).
Each scenario captures console errors, uncaught JS, 4xx/5xx `/api` calls, and the
error banner, and prints a `[[SWEEP]] {json}` line for triage. The build scenario
self-cleans (creates, verifies, then deletes a real workflow), so it's safe to
run repeatedly / on a schedule.

### Single source of truth for the connector identity

The widget hardcodes its connector name in `fsrPbAgent.service.js` (it must ship
self-contained). **Test infra never hardcodes a second copy** -- it reads
`tests/live/lib/connectorIdentity.js`, which *derives* the name/search/config
from that widget file. (The stale `fsr-playbook-builder` name that once aborted
the live build test was a second copy drifting after the rename -- this kills that
class.)

### Env transients vs real failures (gateway preflight)

The forticloud→OpenAI gateway is intermittently flaky (502 / `ERR_EMPTY_RESPONSE`).
Two layers keep that from reading as a widget bug:

- **Per-request blips** are *survived* by the widget's `chat_poll` retry -- the
  sweep is meant to exercise that resilience, so blips are not skipped.
- **A hard backend outage** (box down, `health_check` not ok, no LLM key) is
  caught by the sweep's preflight and turns the run into an **ENV-SKIP**
  (`[[SWEEP-ENV-SKIP]]`), not a wall of FAILs.
- **A capability this box lacks** is the third class, and it is *per row*
  rather than whole-suite: the box is up and the widget is fine, but a scenario
  needs an integration that is not configured there. The containment row prompts
  "Block the IP … on FortiGate"; with no `fortigate` connector configured the
  agent correctly asks for the missing `ip_block_policy` / `ip_group_name`
  instead of inventing an action card, and there is no card for the row to find.
  That row **ENV-SKIPs** (`soar.connectorConfigured()`), and because a skipped
  row grades nothing, **any** ENV-SKIP demotes the whole run out of
  `[[SWEEP-VERIFIED]]` -- otherwise the run would claim "live-verified" while
  covering less than it says (the #96 bug class, partial rather than total).
  The probe is deliberately three-valued: *indeterminate* proceeds, only a
  definite *absent* skips, so a hiccuping probe can never disarm a live gate.

So: live-sweep FAIL ⇒ look at the widget. ENV-SKIP ⇒ look at the backend --
either it is down, or it is missing the integration the row needs.

### Trustworthy green

`make test-unit` must exit 0. If a guard can't run because an *external artifact*
is missing (e.g. the contract markdown lost in the backend reorg), it **skips with
a `console.warn`** and auto-re-arms when the artifact returns -- it never sits
perma-red, because a permanent red trains everyone to ignore the suite and hides
real regressions.

## Quick visual checks

For a one-off "did the color/layout change" check, use the blessed path:
`make widget-inspect ARGS='--widget <name> [--config <json>] [--click <sel>] ...'`
(`--help` lists the flags). It mounts the widget in the running dev harness and
measures it as JSON. Don't hand-roll Playwright for this. A tiny screenshot script is
the only exception, and only when `widget-inspect` cannot express the check. Don't
spin up the page-tester agent for a single assertion; it's far slower.

## Known issues

- The harness's own `soarEnv` keychain tests can report 2 failures under a
  multi-project run (`make test-unit WIDGET=<x>`) on a fresh install -- a jest
  cross-project isolation quirk, not your widget. The default gate `make test`
  (harness only) is clean. Validate your widget with `make test-unit WIDGET=<x>`
  and read the `PASS <widget>` line for your suite specifically.
