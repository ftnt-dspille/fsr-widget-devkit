/* Pure utilities used by the harness page. Kept dependency-free so they can
   run in both the browser (loaded via <script>) and Node (jest tests). */

type StateContext = 'viewpanel' | 'drawer' | 'dashboard' | 'playbook';

interface SuggestedScriptTag {
  src: string;
  tag: string;
  target: string;
}

interface LintIssue {
  code: string;
  message: string;
  file?: string;
  fixable?: boolean;
  // controller-mismatch fields
  expected?: string;
  registered?: string[];
  // harness-only-stub fields
  masked?: string[];
  suggestedScriptTags?: SuggestedScriptTag[];
  // unknown-dependency fields
  unknown?: string[];
}

interface LintResult {
  errors: LintIssue[];
  warnings: LintIssue[];
}

interface LintOpts {
  info?: Record<string, unknown>;
  files?: Record<string, string | null>;
  requiredFiles?: string[];
  registeredServices?: string[];
  harnessStubbedServices?: string[];
  widgetLocalServices?: string[];
  widgetAssetServiceMap?: Record<string, string>;
  staleVersionRefs?: Array<{ file: string; staleVersions: string[] }>;
  viewControllers?: string[];
  editControllers?: string[];
  /** Widget-relative paths of every file in the widget dir (for asset-404 check). */
  existingAssetPaths?: string[];
}

/* Resolve a dotted path against an object: resolvePath(rec, "source.host") -> rec.source.host.
   Returns undefined if any segment is missing. Supports numeric segments for arrays. */
function resolvePath(obj: unknown, path: string): unknown {
  if (obj == null || typeof path !== "string" || path === "") return undefined;
  const parts = path.split(".");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic property access
  let cur: any = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

/* Derive the dev controller name SOAR widgets register under. Mirrors the
   convention enforced by the packager: <name><digitsOfVersion>DevCtrl. */
function deriveControllerName(name: string, version: unknown): string {
  if (!name) throw new Error("deriveControllerName: missing name");
  const digits = String(version || "").split(".").join("");
  return `${name}${digits}DevCtrl`;
}

/* Edit controllers follow SOAR's `edit<CapitalizedName><digits>DevCtrl`
   convention -- see e.g. editJinjaEditorWidget113DevCtrl. */
function deriveEditControllerName(name: string, version: unknown): string {
  if (!name) throw new Error("deriveEditControllerName: missing name");
  const digits = String(version || "").split(".").join("");
  const cap = name.charAt(0).toUpperCase() + name.slice(1);
  return `edit${cap}${digits}DevCtrl`;
}

/* Merge a saved config over the widget's declared defaults. Saved values
   win; both inputs may be null/undefined. Always returns an object. */
function mergeConfig(defaults: Record<string, unknown> | null | undefined, saved: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return Object.assign({}, defaults || {}, saved || {});
}

/* localStorage key for a widget's saved config. Stable per widget id so
   bumping a widget's version starts fresh -- matches SOAR's "config attached
   to widget instance" semantics closely enough for dev. */
function configStorageKey(widgetId: string): string {
  return `harness:config:${widgetId}`;
}

/* Build the SOAR record-fetch path used by View Panel / Drawer contexts.
   `withRelationships` mirrors the `$relationships=true` query SOAR widgets
   typically rely on for nested-field rendering. */
function recordFetchPath(module: string, id: string, withRelationships?: boolean): string {
  if (!module || !id) throw new Error("recordFetchPath: module and id required");
  const qs = withRelationships ? "?$relationships=true" : "";
  return `/api/3/${module}/${encodeURIComponent(id)}${qs}`;
}

/* Resolve a `config.mapping`-style object against a record. Each value may be:
   - a plain string ("source.host")  -> resolved by path
   - a non-string (number, bool, etc) -> returned as-is
   The result is a plain object the widget can read without re-implementing
   the path walk. Unknown paths yield `undefined`, not an error. */
function resolveMapping(mapping: Record<string, unknown> | null | undefined, record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!mapping || typeof mapping !== "object") return out;
  for (const [key, val] of Object.entries(mapping)) {
    if (typeof val === "string") {
      const stripped = val.replace(/^record\./, "");
      out[key] = resolvePath(record, stripped);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/* Build the `$state` shape expected for a given context. Used by the harness
   to replace `__HARNESS_STATE` on context switch. */
function stateForContext(ctx: StateContext, params?: Record<string, unknown>): Record<string, unknown> {
  switch (ctx) {
    case "viewpanel":
      return { current: { name: "viewPanel.modulesDetail" }, params: Object.assign({ page: "viewPanel" }, params || {}) };
    case "drawer":
      return { current: { name: "viewPanel.modulesDetail" }, params: Object.assign({ page: "viewPanel", drawer: true }, params || {}) };
    case "playbook":
      // The real playbook designer (main.playbookDetail, /playbooks/:id,
      // KB §18.4) carries only `id` in $state.params -- NOT `module`, unlike
      // the generic module-detail states. Keep that shape here: including a
      // `module` param would make _entityFromState() (in widgets that use
      // that pattern) misidentify this as a generic record-detail mount.
      return { current: { name: "main.playbookDetail" }, params: { id: (params && params.id) || "" } };
    case "dashboard":
    default:
      return { current: { name: "main.dashboard" }, params: { page: "dashboard" } };
  }
}

/* Statically extract names registered with `.controller("name", ...)` from
   a controller source file. Used to detect version/controller-name drift
   before bootstrapping Angular. Dynamic names (concatenations, variables)
   are not resolved -- callers should treat an empty result as "unknown"
   rather than "missing". */
function extractRegisteredControllers(source: string): string[] {
  if (typeof source !== "string" || !source) return [];
  const out: string[] = [];
  const re = /\.controller\s*\(\s*["']([A-Za-z_$][\w$]*)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) out.push(m[1]);
  return out;
}

/* Statically extract injected service names from a controller source. Handles
   the three Angular DI forms widget code commonly uses:
     1. Ctrl.$inject = ["a", "b"];
     2. .controller("name", ["a", "b", function(a,b){}])
     3. function Ctrl(a, b) {}  + .controller("name", Ctrl)
   Returns a deduped list. Best-effort only -- dynamic constructions are skipped. */
function extractInjectedDependencies(source: string): string[] {
  if (typeof source !== "string" || !source) return [];
  const seen = new Set<string>();
  const injectRe = /\.\s*\$inject\s*=\s*\[([^\]]*)\]/g;
  let m: RegExpExecArray | null;
  while ((m = injectRe.exec(source)) !== null) {
    for (const s of m[1].matchAll(/["']([^"']+)["']/g)) seen.add(s[1]);
  }
  const inlineRe = /\.controller\s*\(\s*["'][^"']+["']\s*,\s*\[([^\]]*?function)/g;
  while ((m = inlineRe.exec(source)) !== null) {
    for (const s of m[1].matchAll(/["']([^"']+)["']/g)) seen.add(s[1]);
  }
  const refRe = /\.controller\s*\(\s*["'][^"']+["']\s*,\s*([A-Za-z_$][\w$]*)\s*\)/g;
  const refs = new Set<string>();
  while ((m = refRe.exec(source)) !== null) refs.add(m[1]);
  // A function with its own `Fn.$inject = [...]` is authoritatively annotated:
  // its parameter names are local aliases (e.g. `function Ctrl(svc, utility)` with
  // `Ctrl.$inject = ['realSvc', 'realUtility']`), NOT dependency names. Angular
  // resolves by the $inject strings, already captured by form 1 above, so reading
  // the params too would flag the aliases as unknown services. Skip those.
  const annotated = new Set<string>();
  const annotatedRe = /([A-Za-z_$][\w$]*)\s*\.\s*\$inject\s*=/g;
  while ((m = annotatedRe.exec(source)) !== null) annotated.add(m[1]);
  for (const ident of refs) {
    if (annotated.has(ident)) continue;
    const fnRe = new RegExp(
      "function\\s+" + ident.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&") + "\\s*\\(([^)]*)\\)",
      "g"
    );
    let fm: RegExpExecArray | null;
    while ((fm = fnRe.exec(source)) !== null) {
      for (const arg of fm[1].split(",")) {
        const a = arg.trim();
        if (a && /^[A-Za-z_$][\w$]*$/.test(a)) seen.add(a);
      }
    }
  }
  return Array.from(seen);
}

/* Parse the harness module to collect every service registered on cybersponse. */
function parseRegisteredServices(harnessSource: string): string[] {
  if (typeof harnessSource !== "string" || !harnessSource) return [];
  const out = new Set<string>();
  const re = /\.\s*(?:factory|service|value|constant|directive|provider)\s*\(\s*["']([A-Za-z_$][\w$]*)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(harnessSource)) !== null) out.add(m[1]);
  return Array.from(out);
}

/* Faithful-or-loud stub policy (NS2).

   A harness stub for a platform service is either *faithful* (behaves like the
   real thing -- e.g. toaster paints a real toast, localStorageService reads/writes
   window.localStorage) or *declared-inert* (a deliberate no-op because the
   harness drives that path another way -- e.g. $uibModalInstance.close/dismiss,
   since the harness toolbar's Save/Cancel drives persist+remount instead of the
   bootstrap modal). Declared-inert methods are wrapped with the in-page `inert()`
   helper in harness.module.js, which records each invocation into
   window.__HARNESS_INERT_INVOCATIONS.

   The scar: a no-op stub that a widget actually *depends on* (the original
   $uibModal modal "mounted" but did nothing) is invisible -- a green mount hides a
   dead feature. This helper turns a silent no-op into a loud, machine-readable
   introspection finding: if a deliberately-inert stub method was invoked during a
   widget's render, the agent is told so it can confirm the behavior wasn't
   silently dropped. */
function inertStubFinding(inert: Record<string, number> | null | undefined): string | null {
  if (!inert || typeof inert !== "object") return null;
  const entries = Object.keys(inert)
    .filter((k) => (inert[k] || 0) > 0)
    .sort((a, b) => (inert[b] || 0) - (inert[a] || 0));
  if (entries.length === 0) return null;
  const list = entries.map((k) => `${k} ×${inert[k]}`).join(", ");
  return `inert stub(s) invoked during render: ${list} -- confirm the widget's behavior isn't silently dropped (harness drives these paths another way)`;
}

/* ── NS4 contract helpers ────────────────────────────────────────────────────

   The platform's real rules -- which playbook-trigger endpoint to use, how csGrid
   reads its rows -- are folklore that bit earlier grid and action-renderer widgets (KB §19.3,
   csgrid_renders_from_list_keypairs). These pure helpers encode each rule ONCE so
   the generator (NS5) emits correct code and the linter rejects the wrong one.
   They are intentionally dependency-free and exposed on window.HarnessUtils, but
   note: HarnessUtils is a *harness-page* global -- it is NOT present on the SOAR
   box, so a shipped widget cannot inject it. The contract is enforced two ways:
   (1) the generator pastes the correct inline pattern, (2) lintWidget flags the
   wrong endpoint pattern. selectPlaybookTrigger/buildCsGridPaged are the canonical
   reference + the unit-tested source of truth those two paths mirror. */

interface PlaybookTriggerOpts {
  /** Trigger TYPE as chosen at pick time ('manual' ⇒ run-by-uuid). */
  triggerType?: string;
  /** The action trigger step's registered route (arguments.route). */
  route?: string | null;
  /** True for a no-record / data-provider playbook (runs by uuid). */
  noRecordExecution?: boolean;
  /** The playbook @id UUID. */
  uuid?: string;
  /** API constants ({ MANUAL_TRIGGER, ACTION_TRIGGER }); falls back to defaults. */
  API?: { MANUAL_TRIGGER?: string; ACTION_TRIGGER?: string } | null;
}

/* Select the correct trigger ENDPOINT by trigger TYPE (KB §19.3). The classic
   404 ("Resource Not Found In Request") is using the action endpoint by uuid:
   `ACTION_TRIGGER + uuid` is WRONG -- the action endpoint keys off the registered
   ROUTE. A manual / no-record / no-route playbook runs by uuid via the notrigger
   endpoint. This function is the one place that decision lives. */
function selectPlaybookTrigger(opts: PlaybookTriggerOpts): { url: string; isManual: boolean } {
  const o = opts || {};
  const MANUAL = (o.API && o.API.MANUAL_TRIGGER) || "api/triggers/1/notrigger/";
  const ACTION = (o.API && o.API.ACTION_TRIGGER) || "api/triggers/1/action/";
  const isManual = o.triggerType === "manual" || !o.route || o.noRecordExecution === true;
  if (isManual) {
    return { url: MANUAL + (o.uuid || ""), isManual: true };
  }
  return { url: ACTION + o.route, isManual: false };
}

/* Build the PagedCollection shape csGrid actually paints from
   (csgrid_renders_from_list_keypairs): csGrid renders rows from `list`/`keyPairs`,
   NOT from `hydra:member` -- leaving `list` undefined yields column headers but
   ZERO body rows. Each row gets a synthesized @id/uuid when missing (csGrid tracks
   selection by IRI). Returns the fields to assign onto the PagedCollection. */
function buildCsGridPaged(
  rows: Array<Record<string, unknown>> | null | undefined,
  opts?: { idBase?: string }
): { list: Array<Record<string, unknown>>; keyPairs: Array<Record<string, unknown>>; visited: boolean } {
  const idBase = (opts && opts.idBase) || "/api/3/dummy_module/";
  const list = Array.isArray(rows) ? rows.slice() : [];
  const keyPairs = list.map((row, i) => {
    if (row && typeof row === "object" && (row["@id"] || row.uuid)) return row;
    const uuid = (row && (row as Record<string, unknown>).uuid) || `row-${i}`;
    return Object.assign({ "@id": idBase + uuid, uuid }, row);
  });
  return { list, keyPairs, visited: true };
}

/* Detect the wrong playbook-trigger endpoint pattern in controller source:
   `API.ACTION_TRIGGER + <something containing uuid / getEndPathName>`. The action
   endpoint keys off the registered ROUTE -- concatenating a uuid 404s. Returns the
   offending fragment or null. (Correct code is `ACTION_TRIGGER + route`.) */
function triggerEndpointMisuse(source: string | null | undefined): string | null {
  if (typeof source !== "string" || !source) return null;
  // Strip line comments so a cautionary comment ("ACTION_TRIGGER + route for…")
  // can't trip the scan; we only want real concatenations.
  const code = source.replace(/\/\/[^\n]*/g, "");
  const re = /ACTION_TRIGGER\s*\+\s*([^;,)\n]*?(?:uuid|getEndPathName)[^;,)\n]*)/i;
  const m = re.exec(code);
  return m ? `API.ACTION_TRIGGER + ${m[1].trim()}` : null;
}

/* ── More statically-detectable footguns (no box needed) ─────────────────────

   Each of these is a silent-wrong-behavior trap that passes a naive eye but
   maps to a real bug we hit. Pure string scans, comment-stripped, returning the
   offending fragment(s) so lintWidget can quote them. */

/* Strip JS line + block comments so a cautionary comment can't trip a scan.
   The `[^:]` guard keeps `://` in a URL literal (https://…) from being read as
   a line comment. */
function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/* SOAR's `/api/3/...` query params are `$`-prefixed ($limit, $relationships,
   $triggerOnly, …). Passed inside a `params` object to $resource/$http, Angular's
   default param serializer SILENTLY DROPS every key beginning with `$` -- the
   request goes out without them and quietly does the wrong thing (this was the
   loadAllPlaybooks bug: `$limit`/`$relationships` dropped → unpaginated/under-
   hydrated results). They must be baked into the URL string instead. Detect a
   `$`-prefixed SOAR param used as an OBJECT KEY (form `$key:` / `"$key":`).
   The URL-string form (`?$limit=30`) has no `:` after the key, so it won't match.
   Returns the distinct offending keys. */
const SOAR_DOLLAR_PARAMS = "limit|relationships|triggerOnly|search|page|sort|by|skip|orderBy|recordValues|aggregates";
function dollarParamObjectKeys(source: string | null | undefined): string[] {
  if (typeof source !== "string" || !source) return [];
  const code = stripJsComments(source);
  const re = new RegExp("[{,]\\s*['\"]?\\$(" + SOAR_DOLLAR_PARAMS + ")['\"]?\\s*:", "g");
  const found = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) found.add("$" + m[1]);
  return Array.from(found);
}

/* A POST to `/api/query` whose body carries `filters:` but no sibling `logic:`
   has its filters SILENTLY DROPPED -- the query returns the unfiltered baseline
   (soar_query_filter_uuid). Heuristic association: for each `filters:` key, look
   at a window around it; if `/api/query` appears in that window and no `logic:`
   does, flag it. Returns true when at least one such site is found. */
function queryFilterMissingLogic(source: string | null | undefined): boolean {
  if (typeof source !== "string" || !source) return false;
  const code = stripJsComments(source);
  if (code.indexOf("/api/query") === -1) return false;
  const re = /\bfilters\s*:/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    const start = Math.max(0, m.index - 500);
    const win = code.slice(start, m.index + 500);
    if (win.indexOf("/api/query") !== -1 && !/\blogic\s*:/.test(win)) return true;
  }
  return false;
}

/* Local <script src> / <link href> references in a template. Returns the
   widget-relative paths only -- absolute (`/…`), protocol (`http(s)://`),
   protocol-relative (`//cdn…`), and Angular-interpolated (`{{…}}`) srcs are
   skipped (those are SOAR-served / CDN / dynamic, not files we can verify). */
function referencedLocalAssets(html: string | null | undefined): string[] {
  if (typeof html !== "string" || !html) return [];
  const stripped = html.replace(/<!--[\s\S]*?-->/g, "");
  const out = new Set<string>();
  const re = /<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped))) {
    let p = m[1].trim();
    if (!p || p.startsWith("/") || p.startsWith("//") || /^[a-z]+:/i.test(p) || p.includes("{{")) continue;
    p = p.replace(/^\.\//, "").replace(/[?#].*$/, "");
    out.add(p);
  }
  return Array.from(out);
}

/* Absolute host URLs in controller JS. SOAR widgets must call the platform via
   proxy-RELATIVE paths (`api/3/…`); an absolute URL works in the harness but
   breaks (or CORS-fails) on the box. Flags any `http(s)://…` string literal, plus
   the test box IP wherever it appears. Comments are stripped first. Returns the
   distinct offending hosts/fragments. */
const TEST_BOX_IP = "192.0.2.205";
function absoluteHostUrls(source: string | null | undefined): string[] {
  if (typeof source !== "string" || !source) return [];
  const code = stripJsComments(source);
  const out = new Set<string>();
  const urlRe = /https?:\/\/[^\s"'`)]+/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(code))) out.add(m[0]);
  if (code.indexOf(TEST_BOX_IP) !== -1) out.add(TEST_BOX_IP);
  return Array.from(out);
}

/* Platform services a widget may legitimately inject that are NOT in the scraped
   widgetServiceAPI catalog (lib/soar-services.generated.json) and are NOT angular
   builtins -- taken from the FortiSOAR 8.0 Widget Dev Guide "Widget Dependencies"
   page. Note `Config` (capital, the app-config service) is distinct from `config`
   (lowercase, the widget-instance $controller local already in ANGULAR_BUILTINS).
   Used together with the generated catalog as the platform-service floor so the
   unknown-dependency rule stays accurate even when app.unmin.js isn't on disk. */
const SOAR_DEV_GUIDE_INJECTABLES = [
  "WizardHandler", "LocalStorageService", "Constants", "Config", "_",
];

/* Services the platform's own certified widgets inject -- observed in shipped
   widget source, not the dev guide. c3Charts 1.1.0 (the widget FortiSOAR
   ships) and its 1.2.x lineage inject `API` and build query calls off
   `API.QUERY` (the `/api/query/` base) with $resource/$http, and inject
   `SORT_ORDER` (the sort-direction radio options its edit dialog repeats
   over). The app.unmin.js scrape misses them, so without this floor the lint
   rejected the exact dependency patterns the certified widget itself uses. */
const CERTIFIED_WIDGET_INJECTABLES = [
  "API",
  "SORT_ORDER",
];

/* Extract the injectable service names from the generated catalog model
   (lib/soar-services.generated.json -- produced by scripts/gen-soar-types.ts).
   Pure + defensive: returns [] for any non-conforming input. */
function generatedServiceNames(model: unknown): string[] {
  const services = (model as { services?: unknown })?.services;
  if (!Array.isArray(services)) return [];
  return services
    .map((s) => (s && typeof s === "object" ? (s as { inject?: unknown }).inject : undefined))
    .filter((n): n is string => typeof n === "string" && n.length > 0);
}

const ANGULAR_BUILTINS = new Set<string>([
  "$scope", "$rootScope", "$element", "$attrs", "$transclude",
  "$http", "$q", "$timeout", "$interval", "$window", "$document", "$location",
  "$compile", "$injector", "$log", "$filter", "$parse", "$sce", "$controller",
  "$exceptionHandler", "$animate", "$cacheFactory", "$templateCache",
  "$templateRequest", "$rootElement", "$anchorScroll", "$interpolate", "$stateParams",
  // Vendor-provided but always present in SOAR's bundle (ui.router, ui.bootstrap):
  "$state", "$uibModal", "$uibModalStack",
  // SOAR injects these as $controller `locals` (not as registered services)
  // when it instantiates a widget controller / opens an edit modal. The
  // harness also registers them as factories so its own bootstrap works,
  // which makes them look harness-only -- they're not, they're real locals.
  "config", "$uibModalInstance",
  // Third-party vendor modules that ship with SOAR but live outside
  // app.unmin.js (loaded via separate <script> tags on the SOAR page).
  "toaster",
]);

/* Detect data-ng-controller / ng-controller on the view.html root element.
   See soar_widget_text_interpolation_stripped.md -- SOAR's publish step strips
   `Dev` from the attribute value and we end up with two parallel scopes. */
function rootNgControllerError(viewHtmlSource: string): string | null {
  if (typeof viewHtmlSource !== "string" || !viewHtmlSource) return null;
  const stripped = viewHtmlSource.replace(/<!--[\s\S]*?-->/g, "");
  const m = stripped.match(/<\s*([a-zA-Z][\w-]*)\b([^>]*)>/);
  if (!m) return null;
  if (/\b(data-)?ng-controller\b/.test(m[2] || "")) {
    return `view.html root <${m[1]}> has ng-controller -- collides with the controller injected by the harness/SOAR`;
  }
  return null;
}

/* Balanced-container check for AngularJS templates. A stray or missing closing
   tag (e.g. an extra </div>) doesn't error anywhere -- the browser silently
   reparents the following markup, so a wizard's Back/Next nav can float over
   other controls and it only shows on certain viewport heights. Catch it the
   same way a compiler would: count opens vs closes for the container elements
   that are ALWAYS explicitly closed in these templates. We deliberately skip
   HTML "optional end tag" elements (li/option/tr/td/p/…) and void elements,
   which are legitimately left unclosed, to avoid false positives. Returns one
   entry per imbalanced tag. */
const BALANCED_CONTAINER_TAGS = [
  "div", "form", "ng-form", "table", "thead", "tbody", "tfoot",
  "select", "ui-select", "ui-select-match", "ui-select-choices",
];
function htmlTagBalanceErrors(source: string): Array<{ tag: string; opens: number; closes: number }> {
  if (typeof source !== "string" || !source) return [];
  const stripped = source.replace(/<!--[\s\S]*?-->/g, "");
  const out: Array<{ tag: string; opens: number; closes: number }> = [];
  for (const tag of BALANCED_CONTAINER_TAGS) {
    // Opening tags must be followed by whitespace, > or / so `<select` doesn't
    // count `<ui-select` and `<ui-select` doesn't count `<ui-select-match`.
    const openRe = new RegExp("<" + tag + "(?=[\\s>/])", "gi");
    const selfRe = new RegExp("<" + tag + "\\b[^>]*/>", "gi");
    const closeRe = new RegExp("</" + tag + "\\s*>", "gi");
    const opens = (stripped.match(openRe) || []).length - (stripped.match(selfRe) || []).length;
    const closes = (stripped.match(closeRe) || []).length;
    if (opens !== closes) out.push({ tag, opens, closes });
  }
  return out;
}

/* Pure lint pass over a widget's in-memory state. Inputs: parsed info.json,
   a map of filename->source, and pre-computed metadata. Returns
   { errors, warnings } where each issue is { code, message, file?, fixable? }. */
/* The shell opens the edit modal with a COPY of the widget's saved config and then REPLACES the
   saved config with whatever the modal closes with. That copy carries the platform's own keys
   (`wid` ties the save to the right widget on the dashboard, `visibility`, ...). A result built
   from scratch drops them, the dashboard save then matches no widget, and the config silently
   never persists -- while the harness (which saves $scope.config directly), lint and unit tests
   all stay green. Returns the 1-based line of the offending close, or 0 when the controller does
   not close the modal, opts out with `// lint-allow: edit-config-keys`, or builds its result
   from the injected `config`: edited in place (`$scope.config = config`), or copied / extended /
   assigned / spread into the result. `config` after a dot (`$scope.config`) is not the injected local. */
function editCloseDropsConfigLine(src: string): number {
  const lines = src.split("\n");
  const closeIdx = lines.findIndex((l) => /\$uibModalInstance\s*\.\s*close\s*\(/.test(l));
  if (closeIdx < 0 || /lint-allow:\s*edit-config-keys/.test(src)) return 0;
  const injected = "(?<![.\\w$])config\\b";
  const carries = [
    new RegExp("\\$scope\\.config\\s*=\\s*" + injected),
    new RegExp("\\bvm\\.config\\s*=\\s*" + injected),
    new RegExp("(?:angular\\.(?:copy|extend|merge)|Object\\.assign)\\s*\\([^;]*?" + injected),
    /\.\.\.\s*config\b/, // spread: `...config` (`...$scope.config` has $scope between)
    new RegExp("\\$uibModalInstance\\s*\\.\\s*close\\(\\s*" + injected + "\\s*\\)"),
  ].some((re) => re.test(src));
  return carries ? 0 : closeIdx + 1;
}

const EDIT_CLOSE_DROPS_CONFIG_MESSAGE =
  "edit.controller.js closes the modal with a result that is not built from the injected `config`. " +
  "The platform replaces the saved config with that result, so its own keys (wid, visibility) are lost " +
  "and the save matches no widget: the settings never persist. Start from the injected config: " +
  "`$scope.config = config` and edit it in place, or " +
  "`$uibModalInstance.close(angular.extend(angular.copy(config), mine))`. " +
  "Add `// lint-allow: edit-config-keys` only if the result is deliberately not the config.";

function lintWidget(opts?: LintOpts): LintResult {
  const {
    info,
    files = {},
    requiredFiles = ["info.json", "view.html", "edit.html", "view.controller.js", "edit.controller.js"],
    registeredServices = [],
    harnessStubbedServices = [],
    widgetLocalServices = [],
    widgetAssetServiceMap = {},
    staleVersionRefs = [],
    viewControllers = [],
    editControllers = [],
    existingAssetPaths = [],
  } = opts || {};

  const errors: LintIssue[] = [];
  const warnings: LintIssue[] = [];

  if (!info || typeof info !== "object") {
    errors.push({ code: "info-missing", message: "info.json missing or unparseable" });
    return { errors, warnings };
  }
  if (!info.name) errors.push({ code: "info-name", message: "info.json missing 'name'" });
  if (!info.version) errors.push({ code: "info-version", message: "info.json missing 'version'" });
  else if (!/^\d+(\.\d+){0,2}$/.test(String(info.version)))
    errors.push({ code: "info-version-format", message: `info.json version '${info.version}' is not numeric` });
  if (!info.title) warnings.push({ code: "info-title", message: "info.json missing 'title'" });

  for (const f of requiredFiles) {
    if (f === "info.json") continue;
    if (!(f in files) || files[f] == null) {
      errors.push({ code: "file-missing", message: `required file missing: ${f}`, file: f });
    }
  }

  if (info.name && info.version) {
    const expectedView = deriveControllerName(String(info.name), info.version);
    const expectedEdit = deriveEditControllerName(String(info.name), info.version);
    if (viewControllers.length > 0 && !viewControllers.includes(expectedView)) {
      errors.push({
        code: "controller-mismatch",
        file: "view.controller.js",
        message: `view.controller.js registers ${viewControllers.join(", ")}, expected ${expectedView}`,
        expected: expectedView, registered: viewControllers, fixable: true,
      });
    }
    if (editControllers.length > 0 && !editControllers.includes(expectedEdit)) {
      errors.push({
        code: "edit-controller-mismatch",
        file: "edit.controller.js",
        message: `edit.controller.js registers ${editControllers.join(", ")}, expected ${expectedEdit}`,
        expected: expectedEdit, registered: editControllers, fixable: true,
      });
    }
  }

  for (const r of staleVersionRefs) {
    errors.push({
      code: "stale-version-ref",
      file: r.file,
      message: `${r.file} references stale version(s): ${r.staleVersions.join(", ")} (info.json is ${info.version})`,
      fixable: true,
    });
  }

  if (files["view.html"]) {
    const rootErr = rootNgControllerError(files["view.html"] || "");
    if (rootErr) errors.push({ code: "root-ng-controller", file: "view.html", message: rootErr });
  }

  for (const f of ["view.html", "edit.html"]) {
    if (!files[f]) continue;
    for (const im of htmlTagBalanceErrors(files[f] || "")) {
      errors.push({
        code: "html-tag-imbalance",
        file: f,
        message:
          `${f} has unbalanced <${im.tag}> tags: ${im.opens} opening vs ${im.closes} closing. ` +
          `A stray or missing </${im.tag}> makes the browser reparent the following markup ` +
          `(e.g. a wizard's Back/Next nav ends up outside .modal-body and floats over other ` +
          `controls). Balance the tags.`,
      });
    }
  }

  const realProviders = new Set<string>([
    ...ANGULAR_BUILTINS,
    ...registeredServices,
    ...widgetLocalServices,
  ]);
  const harnessOnly = new Set(
    harnessStubbedServices.filter((n) => !realProviders.has(n))
  );
  const checkDeps = (file: string) => {
    const src = files[file];
    if (!src) return;
    const deps = extractInjectedDependencies(src);
    const masked = deps.filter((d) => harnessOnly.has(d));
    const unknown = deps.filter(
      (d) => !realProviders.has(d) && !harnessOnly.has(d)
    );
    if (masked.length > 0) {
      const targetTpl = file === "edit.controller.js" ? "edit.html" : "view.html";
      const tags: Array<{ dep: string; src: string; tag: string }> = [];
      const noFix: string[] = [];
      const seenSrc = new Set<string>();
      for (const dep of masked) {
        const depSrc = widgetAssetServiceMap[dep];
        if (depSrc) {
          const tag = `<script src="${depSrc}"></script>`;
          if (!seenSrc.has(depSrc)) { seenSrc.add(depSrc); tags.push({ dep, src: depSrc, tag }); }
        } else {
          noFix.push(dep);
        }
      }
      let message =
        `${file} injects ${masked.join(", ")}, which only exists as a stub in harness.module.js. ` +
        `In SOAR these resolve to nothing -- the controller will fail with "Unknown provider" and the modal/widget will not render.`;
      if (tags.length > 0) {
        message +=
          `\n\nFix: paste the following into ${targetTpl} ` +
          `(near the bottom of the file, before EOF) so SOAR loads the factory before the controller boots:\n` +
          tags.map((t) => "  " + t.tag).join("\n");
      }
      if (noFix.length > 0) {
        message +=
          `\n\nNo widgetAssets file registers ${noFix.join(", ")} -- ship the real implementation ` +
          `as a <script>-tagged widgetAssets/*.js file, or remove the dependency.`;
      }
      errors.push({
        code: "harness-only-stub",
        file,
        message,
        masked,
        suggestedScriptTags: tags.map((t) => ({ src: t.src, tag: t.tag, target: targetTpl })),
      });
    }
    if (unknown.length > 0) {
      errors.push({
        code: "unknown-dependency",
        file,
        message: `${file} injects services not registered anywhere: ${unknown.join(", ")}. Add a stub to harness.module.js, or ship a widgetAssets file that registers it (the harness auto-loads everything under widgetAssets/).`,
        unknown,
      });
    }
  };
  checkDeps("view.controller.js");
  checkDeps("edit.controller.js");

  // NS4: the wrong playbook-trigger endpoint is a silent 404 in production
  // (passes lint-free, fails only against the box). Flag it loudly. See KB §19.3.
  for (const f of ["view.controller.js", "edit.controller.js"]) {
    const frag = triggerEndpointMisuse(files[f]);
    if (frag) {
      errors.push({
        code: "trigger-endpoint-misuse",
        file: f,
        message:
          `${f} builds a trigger URL as \`${frag}\` -- the action endpoint keys off the ` +
          `registered ROUTE, not the playbook uuid, so this 404s ("Resource Not Found In Request"). ` +
          `Use \`ACTION_TRIGGER + route\` for record-context action triggers, or the manual/notrigger ` +
          `endpoint by uuid for no-record/data-provider playbooks (see HarnessUtils.selectPlaybookTrigger / KB §19.3).`,
      });
    }
  }

  // $-prefixed SOAR params in an object literal. NOTE: this is ADVISORY, not a
  // hard error -- empirically (verified against the shipped app's
  // $httpParamSerializer / $httpParamSerializerJQLike) single-`$` keys are NOT
  // dropped: `{$relationships:true,$export:true}` serializes to
  // `$relationships=true&$export=true`. Only DOUBLE-`$$` keys are stripped (by
  // angular.toJson, for request bodies). So this no longer blocks bootstrap; it
  // flags the pattern as worth a glance (prefer baking SOAR query params into
  // the URL string for clarity), but known-good widgets must still render.
  for (const f of ["view.controller.js", "edit.controller.js"]) {
    const keys = dollarParamObjectKeys(files[f]);
    if (keys.length > 0) {
      warnings.push({
        code: "dollar-param-drop",
        file: f,
        message:
          `${f} passes ${keys.join(", ")} as object key(s) to $resource/$http. ` +
          `Single-\`$\` query params DO serialize correctly in this Angular build (only ` +
          `\`$$\`-prefixed keys are stripped), so this is advisory only. For clarity you ` +
          `may bake SOAR query params into the URL string (e.g. \`'/api/3/x?$limit=30&$relationships=true'\`).`,
      });
    }
  }

  // /api/query body with filters but no logic → filters silently dropped, query
  // returns the unfiltered baseline (soar_query_filter_uuid).
  for (const f of ["view.controller.js", "edit.controller.js"]) {
    if (queryFilterMissingLogic(files[f])) {
      warnings.push({
        code: "query-filter-no-logic",
        file: f,
        message:
          `${f} POSTs to /api/query with a \`filters:\` body but no sibling \`logic:\` key. ` +
          `Without \`logic: "AND"\` (or "OR") SOAR SILENTLY DROPS the filters and returns the ` +
          `unfiltered baseline. Add \`logic\` next to \`filters\`.`,
      });
    }
  }

  // <script src>/<link href> pointing at a widget-local file that doesn't exist
  // → silent 404, dead/unstyled widget. Only check when we were given the listing.
  if (existingAssetPaths.length > 0) {
    const have = new Set(existingAssetPaths);
    // On the box, widget assets serve from a `<name>-<version>/` mount prefix,
    // so view/edit.html legitimately reference e.g.
    // `c3Charts-1.3.0/widgetAssets/js/x.js`. The on-disk listing has no such
    // prefix, so strip the widget's own mount prefix before the existence
    // check -- otherwise the canonical convention false-positives.
    const mountPrefix = info && info.name && info.version
      ? `${info.name}-${info.version}/`
      : null;
    for (const f of ["view.html", "edit.html"]) {
      for (const ref of referencedLocalAssets(files[f])) {
        const local = mountPrefix && ref.startsWith(mountPrefix)
          ? ref.slice(mountPrefix.length)
          : ref;
        if (!have.has(local)) {
          errors.push({
            code: "broken-asset-path",
            file: f,
            message:
              `${f} references \`${ref}\`, which does not exist in the widget dir -- ` +
              `it 404s silently on the box, leaving the widget unstyled or dead. ` +
              `Fix the path or ship the missing file.`,
          });
        }
      }
    }
  }

  // Config round-trip footgun: the edit modal receives the SAVED widget config
  // as an INJECTED `config` dependency, NOT via $scope inheritance. An
  // edit.controller that binds config (edit.html has ng-model="config.X") but
  // does not inject `config` shows stale defaults every time it reopens and
  // closes the modal with a fresh object -- the user's saved choices never
  // persist. This is silent: it lints clean otherwise, unit tests pass, and it
  // only surfaces on the box as "my setting didn't save". Require the inject.
  if (files["edit.controller.js"] && files["edit.html"]) {
    const bindsConfig = /ng-model\s*=\s*["'][^"']*\bconfig\./.test(files["edit.html"] || "");
    const editSrc = files["edit.controller.js"] || "";
    const editDeps = extractInjectedDependencies(editSrc);
    // `$injector.get('config')` does NOT count: $uibModal passes `config` as a
    // controller LOCAL, not an injector service, so it throws in the real
    // modal and the editor silently loads defaults (the harness masks this by
    // registering a global `config` factory). lint-angular errors on that form
    // as `edit-modal-locals-via-injector`.
    if (bindsConfig && !editDeps.includes("config")) {
      errors.push({
        code: "edit-config-inject",
        file: "edit.controller.js",
        message:
          `edit.html binds widget config (ng-model="config.…") but edit.controller.js does not inject ` +
          `\`config\` in its $inject array. The host passes the SAVED config in as a $uibModal local -- not on ` +
          `$scope, and not reachable via $injector.get() -- so without it the editor shows stale defaults every time it reopens and closes the ` +
          `modal with a fresh object, silently discarding the user's saved choices. Inject \`config\` and ` +
          `bind it: \`$scope.config = angular.extend({<defaults>}, config || {})\`.`,
      });
    }
  }

  if (files["edit.controller.js"]) {
    const closeLine = editCloseDropsConfigLine(files["edit.controller.js"]);
    if (closeLine) {
      errors.push({
        code: "edit-close-drops-platform-config",
        file: "edit.controller.js",
        message: `line ${closeLine}: ` + EDIT_CLOSE_DROPS_CONFIG_MESSAGE,
      });
    }
  }

  // Modal shell footgun: SOAR opens edit.html as a $uibModal, not as a plain
  // page -- a template with no .modal-header/.modal-body/.modal-footer still
  // COMPILES and RENDERS (this is what let an earlier widget's first edit.html
  // ship: lint-clean, unit-tests-green, and the box showed an unstyled floating
  // list of fields with no way to Save or Cancel). Angular never complains
  // because there's nothing to complain about -- a bare <div> is a perfectly
  // valid template, just not one the SOAR modal chrome knows how to dress or
  // close. Require the three modal regions, and something that can actually
  // save. Only applies to a real $uibModal editor (dual-mode ng-include
  // overlays don't get platform modal chrome, and legitimately skip this).
  if (files["edit.controller.js"] && files["edit.html"]) {
    const editSrc = files["edit.controller.js"] || "";
    const editHtml = files["edit.html"] || "";
    const isUibModal = extractInjectedDependencies(editSrc).includes("$uibModalInstance");
    if (isUibModal) {
      const hasClass = (name: string) =>
        new RegExp(`\\bclass\\s*=\\s*["'][^"']*\\b${name}\\b`).test(editHtml);
      const missing = ["modal-header", "modal-body", "modal-footer"].filter((c) => !hasClass(c));
      if (missing.length > 0) {
        errors.push({
          code: "edit-modal-shell",
          file: "edit.html",
          message:
            `edit.controller.js injects $uibModalInstance (a real SOAR modal editor), but edit.html is ` +
            `missing ${missing.join(", ")}. Without the modal shell the template still compiles and ` +
            `renders -- Angular has nothing to complain about -- but on the box it draws as an unstyled ` +
            `floating list of fields with no Save/Cancel and no way to close. Wrap the form in ` +
            `<div class="modal-header">/<div class="modal-body">/<div class="modal-footer">, matching ` +
            `an existing widget's edit.html (e.g. ztpRunReport).`,
        });
      }
      const hasSaveAction = /\b(?:ng-click|ng-submit)\s*=\s*["'][^"']*\bsave\s*\(/.test(editHtml);
      if (!hasSaveAction) {
        errors.push({
          code: "edit-modal-no-save",
          file: "edit.html",
          message:
            `edit.html has no ng-click="save()" or ng-submit="save()" -- a $uibModal editor with no way ` +
            `to invoke save() can never close with the edited config, so nothing entered in it ever persists.`,
        });
      }
    }
  }

  // Absolute host URLs in controllers → work in the harness, break / CORS-fail
  // on the box. Calls must be proxy-relative.
  for (const f of ["view.controller.js", "edit.controller.js"]) {
    const urls = absoluteHostUrls(files[f]);
    if (urls.length > 0) {
      warnings.push({
        code: "absolute-host-url",
        file: f,
        message:
          `${f} contains absolute host URL(s): ${urls.join(", ")}. SOAR widgets must call the ` +
          `platform via proxy-RELATIVE paths (\`api/3/…\`) -- an absolute URL works in the harness ` +
          `but breaks (or CORS-fails) on the box. Make the path relative.`,
      });
    }
  }

  return { errors, warnings };
}

const api = {
  resolvePath,
  deriveControllerName,
  deriveEditControllerName,
  extractRegisteredControllers,
  extractInjectedDependencies,
  editCloseDropsConfigLine,
  EDIT_CLOSE_DROPS_CONFIG_MESSAGE,
  parseRegisteredServices,
  inertStubFinding,
  selectPlaybookTrigger,
  buildCsGridPaged,
  triggerEndpointMisuse,
  generatedServiceNames,
  SOAR_DEV_GUIDE_INJECTABLES,
  CERTIFIED_WIDGET_INJECTABLES,
  dollarParamObjectKeys,
  queryFilterMissingLogic,
  referencedLocalAssets,
  absoluteHostUrls,
  rootNgControllerError,
  htmlTagBalanceErrors,
  lintWidget,
  ANGULAR_BUILTINS,
  mergeConfig,
  configStorageKey,
  recordFetchPath,
  resolveMapping,
  stateForContext,
};

if (typeof window !== "undefined") {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- window augmentation for browser-safe script
  (window as any).HarnessUtils = api;
}

export = api;
