#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-explicit-any -- acorn/acorn-walk AST nodes and visitor state are untyped; typing them is not worth it for a dev script */
'use strict';
// Catches the AngularJS + FortiSOAR widget footguns we keep hitting. Run
// scoped to one widget (recommended for CI) or across every widget.
//
//   node scripts/lint-angular.js agenticAssistant  # one widget (or several)
//   node scripts/lint-angular.js                          # every widget under widgets-src/
// Exits 1 when the selected set is empty (a missing name or no widgets-src).
//
// Rule sources:
//   - Direct experience building the FortiSOC Action Assistant widget
//   - ${HOME}/WebstormProjects/fsr_all_widgets/KNOWLEDGEBASE.md
//   - FortiSOAR-7.6.5-Widget_Development guide
//
// Severity: 'error' fails the script (exit 1). 'warning' is printed but exit 0.

import fs = require('fs');
import path = require('path');
import HarnessUtils = require('../lib/harnessUtils');

interface Violation {
  sev: 'error' | 'warning';
  file: string;
  line: number;
  rule: string;
  msg: string;
}

// Honour WIDGETS_SRC (the same override the parent Makefile passes) so the
// linter can be pointed at a fixture tree for tests; falls back to the sibling
// widgets-src checkout for normal CLI use.
const ROOT = process.env.WIDGETS_SRC
  ? path.resolve(process.env.WIDGETS_SRC)
  : path.resolve(__dirname, '..', '..', 'widgets-src');
const scopes = process.argv.slice(2);

const violations: Violation[] = [];

function record(sev: 'error' | 'warning', file: string, line: number, rule: string, msg: string): void {
  violations.push({ sev, file, line, rule, msg });
}

function relPath(p: string): string {
  return path.relative(process.cwd(), p);
}

function readLines(file: string): string[] | null {
  try {
    return fs.readFileSync(file, 'utf8').split('\n');
  } catch (e) {
    return null;
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// ─── Rules ────────────────────────────────────────────────────────────────

// R1: ng-model="<bareword>"  → primitive on a possibly-child scope. The
// ng-include / ng-if / ng-repeat scope-shadowing trap. The single most common
// time-sink in this codebase.
function checkNgModelDotRule(file: string, lines: string[]): void {
  const re = /ng-model\s*=\s*"([^"]+)"/g;
  lines.forEach((line, i) => {
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const expr = m[1].trim();
      // Allowed: any expression containing `.`, `[`, or `()`. Bare words
      // (identifiers) are the trap. Empty string skips.
      if (!expr) continue;
      if (/[.\[(]/.test(expr)) continue;
      // Numeric/string literals don't make sense here but technically
      // wouldn't be a scope-shadow issue either; skip.
      if (/^['"\d]/.test(expr)) continue;
      record('warning', file, i + 1, 'ng-model-dot-rule',
        'ng-model="' + expr + '" binds to a primitive. ng-include / ng-if / ng-repeat ' +
        'creates a child scope and writes shadow the parent. Wrap in an object, ' +
        'e.g. ng-model="form.' + expr + '" or ng-model="cfg.' + expr + '".');
    }
  });
}

// R2: $scope.config.X read in controller before defaults are applied. Causes
// "Cannot read properties of undefined" when widget mounts with no config.
//
// Ordering ('config-access-before-defaults') is a SYNCHRONOUS-construction
// hazard: it only bites when the read runs during controller construction,
// before the guard line executes. A read inside a later-invoked function (an
// event handler, a $scope method, a $watch/promise callback) runs long after
// construction - the guard has already applied - so flagging it by raw line
// order is a false positive. We judge ordering with a real JS AST: an access is
// "before defaults" only when it lives in the SAME function scope as the guard
// and precedes it. The missing-guard hazard ('config-defaults-missing') is
// nesting-independent (an unguarded read crashes whenever it runs) and stays a
// whole-file check. If the source can't be parsed we fall back to the original
// line-based heuristic so the linter never goes dark.
function checkConfigDefaultsBeforeAccess(file: string, lines: string[]): void {
  const src = lines.join('\n');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  let acorn: any, walk: any;
  try {
    acorn = require('acorn');
    walk = require('acorn-walk');
  } catch {
    return checkConfigDefaultsRegex(file, lines);
  }

  let ast: any;
  try {
    ast = acorn.parse(src, {
      ecmaVersion: 'latest',
      locations: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    });
  } catch {
    // Unparseable (exotic syntax, a partial file) - degrade, don't go dark.
    return checkConfigDefaultsRegex(file, lines);
  }

  // `$scope.config` as a MemberExpression (non-computed .config on .$scope).
  const isScopeConfig = (n: any): boolean =>
    n && n.type === 'MemberExpression' && !n.computed &&
    n.property && n.property.name === 'config' &&
    n.object && n.object.type === 'Identifier' && n.object.name === '$scope';

  // A read/write of `$scope.config.X` - a 3-level member whose object is
  // `$scope.config`. This naturally excludes the guard's own bare LHS and any
  // `$scope.config || {}` (both 2-level).
  const isScopeConfigDotX = (n: any): boolean =>
    n && n.type === 'MemberExpression' && isScopeConfig(n.object);

  // Guard: first assignment whose LHS is `$scope.config` (covers `= {}`,
  // `= $scope.config || {}`, `= angular.extend(...)`, and the if-guard's body).
  let guard: { start: number; line: number; fn: any } | null = null;
  const accesses: Array<{ start: number; line: number; fn: any }> = [];

  walk.ancestor(ast, {
    AssignmentExpression(node: any, _st: any, ancestors: any[]) {
      if (!guard && isScopeConfig(node.left)) {
        guard = { start: node.start, line: node.loc.start.line, fn: nearestFn(ancestors) };
      }
    },
    MemberExpression(node: any, _st: any, ancestors: any[]) {
      if (!isScopeConfigDotX(node)) return;
      // De-dupe nested matches (`$scope.config.a.b` visits `.a` and `.a.b`):
      // keep only the innermost `$scope.config.X`, i.e. when the direct object
      // is exactly `$scope.config`.
      if (!isScopeConfig(node.object)) return;
      accesses.push({ start: node.start, line: node.loc.start.line, fn: nearestFn(ancestors) });
    },
  });

  if (!guard && accesses.length > 0) {
    // Report the earliest read, matching the pre-AST behaviour.
    const first = accesses.reduce((a, b) => (a.start <= b.start ? a : b));
    record('warning', file, first.line, 'config-defaults-missing',
      'controller reads $scope.config.X but never guards $scope.config = $scope.config || {}. ' +
      'Cold-mount in a drawer crashes here.');
    return;
  }
  if (guard) {
    const g: { start: number; line: number; fn: any } = guard;
    const reported = new Set<number>();
    accesses.forEach((a) => {
      // Only a synchronous, same-scope read that precedes the guard is unsafe.
      // A read nested in a later-invoked function runs after construction.
      if (a.fn === g.fn && a.start < g.start && !reported.has(a.line)) {
        reported.add(a.line);
        record('warning', file, a.line, 'config-access-before-defaults',
          'reads $scope.config before the defaults guard on line ' + g.line + '.');
      }
    });
  }
}

// Nearest enclosing Function node for an acorn-walk ancestor chain (ancestors
// includes the node itself as the last element; its own function scope is the
// last Function among the preceding ancestors). Returns null at module top
// level (two top-level reads share the `null` scope, which is correct - they
// run in the same synchronous construction pass).
function nearestFn(ancestors: any[]): any {
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const t = ancestors[i].type;
    if (t === 'FunctionDeclaration' || t === 'FunctionExpression' || t === 'ArrowFunctionExpression') {
      return ancestors[i];
    }
  }
  return null;
}

// Fallback for unparseable sources: the original line-order heuristic.
function checkConfigDefaultsRegex(file: string, lines: string[]): void {
  let guardLine = -1;
  const accessLines: number[] = [];
  lines.forEach((line, i) => {
    if (/if\s*\(\s*!?\s*\$scope\.config\s*[)|=]/.test(line)
      || /\$scope\.config\s*=\s*(\$scope\.config\s*\|\|\s*\{\}|\{\})/.test(line)
      || /\$scope\.config\s*\|\|\s*\(\s*\$scope\.config\s*=\s*\{\}/.test(line)
      // angular.extend({}, defaults, config || {}) is a valid defaults guard.
      || /\$scope\.config\s*=\s*angular\.extend\(/.test(line)) {
      if (guardLine === -1) guardLine = i;
    }
    if (/\$scope\.config\.\w+/.test(line) && !/^\s*(?:\/\/|\*)/.test(line)) {
      accessLines.push(i);
    }
  });
  if (guardLine === -1 && accessLines.length > 0) {
    record('warning', file, accessLines[0] + 1, 'config-defaults-missing',
      'controller reads $scope.config.X but never guards $scope.config = $scope.config || {}. ' +
      'Cold-mount in a drawer crashes here.');
  } else if (guardLine !== -1) {
    accessLines.forEach((i) => {
      if (i < guardLine) {
        record('warning', file, i + 1, 'config-access-before-defaults',
          'reads $scope.config before the defaults guard on line ' + (guardLine + 1) + '.');
      }
    });
  }
}

// R3: $uibModal used inside view.controller.js. Harness stubs $uibModal to a
// no-op factory; the modal silently never opens. Wasted ~30 min on this.
function checkUibModalInView(file: string, lines: string[]): void {
  lines.forEach((line, i) => {
    if (/\$uibModal\.open\s*\(/.test(line)) {
      record('warning', file, i + 1, 'uibModal-in-view-controller',
        '$uibModal.open in the view controller is stubbed to a no-op in the harness. ' +
        'For in-widget modals, render an overlay with ng-if instead.');
    }
  });
}

// R4: ng-controller="<name>" in a template where <name> is not the widget's
// own view controller. The harness only loads view.controller.js at boot; any
// other controller name fails [$controller:ctrlreg].
function checkNgControllerRegistered(file: string, lines: string[], widgetDir: string): void {
  const registeredControllers = _scanControllersInDir(widgetDir);
  const re = /ng-controller\s*=\s*"([\w]+)/g;
  lines.forEach((line, i) => {
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const name = m[1];
      if (registeredControllers.indexOf(name) < 0) {
        record('error', file, i + 1, 'ng-controller-unregistered',
          'ng-controller="' + name + '" but no .controller("' + name + '") found in ' +
          'this widget. The harness only auto-loads view.controller.js; edit.controller.js ' +
          'only loads when the host opens Edit Config. Inline the logic into the view ' +
          'controller, or register the controller manually.');
      }
    }
  });
}

function _scanControllersInDir(dir: string): string[] {
  const out: string[] = [];
  function walk(d: string): void {
    if (!fs.existsSync(d)) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(d);
    } catch (e) {
      return;
    }
    if (!st.isDirectory()) return;
    const names = fs.readdirSync(d);
    for (const n of names) {
      const p = path.join(d, n);
      let s: fs.Stats;
      try {
        s = fs.statSync(p);
      } catch (e) {
        continue;
      }
      if (s.isDirectory()) {
        walk(p);
      } else if (p.endsWith('.controller.js') || /\.service\.js$/.test(p) || /\.js$/.test(p)) {
        const src = fs.readFileSync(p, 'utf8');
        const re = /\.controller\s*\(\s*['"]([\w]+)['"]/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(src)) !== null) {
          out.push(m[1]);
        }
      }
    }
  }
  walk(dir);
  return out;
}

// R5: Missing $inject array. AngularJS minification breaks without it. Most
// other widgets in this codebase follow the convention rigorously.
function checkInjectArray(file: string, lines: string[]): void {
  const src = lines.join('\n');
  const hasController = /\.controller\s*\(\s*['"][\w]+['"]/.test(src);
  if (!hasController) return;
  if (!/\.\$inject\s*=\s*\[/.test(src) && !/\.factory\s*\(\s*['"][\w]+['"]\s*,\s*\[/.test(src)) {
    record('warning', file, 1, 'missing-inject',
      'controller/factory in this file has no $inject array. Minified builds will fail.');
  }
}

// R6: edit.controller.js missing $uibModalInstance + close/dismiss. Even
// though our overlay path doesn't need it, the same controller is opened as a
// modal by the SOAR shell - must wire both paths.
function checkEditModalContract(file: string, lines: string[]): void {
  if (!file.endsWith('edit.controller.js')) return;
  const src = lines.join('\n');
  if (!/\$uibModalInstance/.test(src)) {
    record('warning', file, 1, 'edit-modal-instance-missing',
      'edit.controller.js does not reference $uibModalInstance. When opened by SOAR shell ' +
      'as a $uibModal, save/cancel will not close the modal.');
  }
  // $uibModal hands `config` and `$uibModalInstance` to the controller as
  // LOCALS, not injector services, so $injector.get() throws for both in the
  // real dashboard modal and Save silently does nothing. The harness registers
  // global factories for both, so only this rule catches it before a box does.
  lines.forEach((line, i) => {
    if (/\$injector\.get\(\s*['"](?:config|\$uibModalInstance)['"]/.test(line)) {
      record('error', file, i + 1, 'edit-modal-locals-via-injector',
        "$injector.get('config' / '$uibModalInstance') throws inside SOAR's $uibModal (they are " +
        'controller locals). List them in $inject instead. KB 5.2.');
    }
  });
  // The platform replaces the saved config with what the modal closes with; a result not built
  // from the injected `config` drops its own keys (wid) and the save matches no widget.
  const closeLine = HarnessUtils.editCloseDropsConfigLine(src);
  if (closeLine) {
    record('error', file, closeLine, 'edit-close-drops-platform-config', HarnessUtils.EDIT_CLOSE_DROPS_CONFIG_MESSAGE);
  }
  if (!/save\s*=\s*function|\$scope\.save\s*=/.test(src)) {
    record('warning', file, 1, 'edit-save-missing',
      'edit.controller.js does not define a save() handler.');
  }
  if (!/cancel\s*=\s*function|\$scope\.cancel\s*=/.test(src)) {
    record('warning', file, 1, 'edit-cancel-missing',
      'edit.controller.js does not define a cancel() handler.');
  }
}

// R7: websocketService.subscribe without $destroy unsubscribe → leaks
// connection + handlers across widget re-mounts.
function checkWebsocketCleanup(file: string, lines: string[]): void {
  const src = lines.join('\n');
  if (!/websocketService\.subscribe/.test(src)) return;
  if (!/\$scope\.\$on\s*\(\s*['"]\$destroy['"]/.test(src)) {
    record('warning', file, 1, 'websocket-no-destroy-cleanup',
      'websocketService.subscribe() called but no $scope.$on("$destroy", ...) cleanup. ' +
      'KB §15: websocket subscriptions leak across re-mounts.');
  }
}

// R8: Raw `cs-*` directive without `data-` prefix. Breaks under strict HTML5.
function checkDataPrefixOnCsDirectives(file: string, lines: string[]): void {
  const re = /\s(cs-(?:field|conditional|grid|chart|messages|view-field|action-bar))=/g;
  lines.forEach((line, i) => {
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      // Allow if the leading char IS 'data-' - check the preceding bytes
      // before the matched space. The space-prefix in our regex already
      // excludes `data-cs-`. Confirm.
      const before = line.slice(0, m.index);
      if (/data-$/.test(before)) continue;
      record('warning', file, i + 1, 'cs-directive-needs-data-prefix',
        'use data-' + m[1] + '= instead of bare ' + m[1] + '=. KB §28.4.');
    }
  });
}

// R9: info.json sanity. subTitle capitalization, published_date numeric,
// version triple, drawer requires standalone:true.
function checkInfoJson(file: string, json: unknown): void {
  // Narrow to object for property access
  const obj = json && typeof json === 'object' ? json as Record<string, unknown> : {};
  if ('subtitle' in obj && !('subTitle' in obj)) {
    record('error', file, 1, 'subtitle-capitalization',
      '"subtitle" should be "subTitle" (capital T). KB §28.9.');
  }
  if ('version' in obj && !/^\d+\.\d+\.\d+$/.test(String(obj.version))) {
    record('warning', file, 1, 'version-not-semver',
      'version "' + obj.version + '" is not x.y.z. KB §3.0.');
  }
  if ('published_date' in obj) {
    const pd = obj.published_date;
    if (typeof pd === 'string' && /[-:T]/.test(pd)) {
      record('warning', file, 1, 'published-date-iso',
        'published_date "' + pd + '" looks like ISO8601. Should be a Unix-seconds integer. KB §28.8.');
    }
  }
  const meta = obj.metadata && typeof obj.metadata === 'object' ? obj.metadata as Record<string, unknown> : {};
  const contexts = Array.isArray(meta.contexts) ? meta.contexts : [];
  if (contexts.indexOf('drawer') >= 0 && meta.standalone !== true) {
    record('error', file, 1, 'drawer-needs-standalone',
      'metadata.contexts includes "drawer" but metadata.standalone is not true. KB §18.0.');
  }
  const metaView = meta.view && typeof meta.view === 'object' ? meta.view as Record<string, unknown> : null;
  if (metaView && metaView.views) {
    record('error', file, 1, 'view-views-typo',
      'metadata.view.views is not a real field. Did you mean metadata.view.enableFor? KB §18.1.');
  }
  // enableFor entries are UI-Router state names (`main.playbookDetail`,
  // `viewPanel.modulesDetail`) matched against `$state.current.name` by
  // csDrawerWidgetGroup (KB §18.4). Missing/empty enableFor is legitimate -
  // it means "always visible" - so we DON'T flag that. We only flag entries
  // that can never match any state, i.e. the widget silently appears nowhere:
  //   - a marketplace *page label* ("Dashboard", "View Panel") - those scope
  //     the dashboard picker, not the router; state names have no spaces.
  //   - a bare segment with no dot ("dashboard" vs "main.dashboard").
  //   - a non-string entry.
  const PAGE_LABELS = ['View Panel', 'Dashboard', 'Reports', 'Listing', 'Add Form'];
  if (metaView && Array.isArray(metaView.enableFor)) {
    (metaView.enableFor as unknown[]).forEach((entry) => {
      if (typeof entry !== 'string') {
        record('error', file, 1, 'enablefor-entry-not-string',
          'metadata.view.enableFor contains a non-string entry (' + JSON.stringify(entry) +
          '). Each entry must be a UI-Router state name. KB §18.4.');
        return;
      }
      if (PAGE_LABELS.indexOf(entry) >= 0 || /\s/.test(entry)) {
        record('error', file, 1, 'enablefor-page-label',
          'metadata.view.enableFor entry "' + entry + '" looks like a marketplace page ' +
          'label, not a UI-Router state - it will never match $state.current.name so the ' +
          'drawer icon appears nowhere. Use a state name like "main.dashboard". KB §18.4.');
        return;
      }
      if (entry.indexOf('.') < 0) {
        record('warning', file, 1, 'enablefor-bare-state',
          'metadata.view.enableFor entry "' + entry + '" has no dot; UI-Router state ' +
          'names are namespaced (e.g. "main.' + entry + '" / "viewPanel.modulesDetail"). ' +
          'A bare segment matches no state, so the widget stays hidden. KB §18.4.');
      }
    });
  }
  // metadata.pages is required for dashboard / view-panel widgets but
  // legitimately empty for drawer widgets (their `enableFor` array drives
  // where the action button appears instead). Only flag empty pages when
  // the widget is NOT a drawer.
  const isDrawer = (Array.isArray(meta.contexts) ? meta.contexts : []).indexOf('drawer') >= 0;
  if (!isDrawer && (!Array.isArray(meta.pages) || meta.pages.length === 0)) {
    record('warning', file, 1, 'metadata-pages-empty',
      'metadata.pages is empty and this widget is not a drawer. SOAR may block install. ' +
      'Add the contexts the widget supports, e.g. ["Dashboard", "View Panel"].');
  }
}

// R10: connector call with explicit null configId (not from a real picker).
// Often masks a missing edit-config step.
function checkConnectorConfigId(file: string, lines: string[]): void {
  lines.forEach((line, i) => {
    // Match executeConnectorAction(name, version, action, null, ...)
    if (/executeConnectorAction\s*\([^)]*,\s*null\s*,/.test(line)) {
      record('warning', file, i + 1, 'connector-null-configid',
        'executeConnectorAction called with configId=null. The connector will run against ' +
        'an arbitrary fallback configuration. Pipe config.configId from edit.html. KB §28.20.');
    }
  });
}

// R11: Generic CSS class selector with no widget-root prefix. SOAR doesn't
// scope per-widget CSS - `.card { height: 70px }` from one widget leaks
// into every other widget that uses the same class. Caught us when
// `fortiguardIocSearch`'s `.card { width: 100px; height: 70px }` clamped
// our choice cards. Flag any rule in <style> blocks or asset CSS whose
// leftmost selector is a bare generic class.
function checkUnscopedGenericSelectors(file: string, lines: string[]): void {
  // Class names that have global meaning across SOAR / Bootstrap / other
  // widgets - restyling these without a widget-root prefix leaks out.
  const GENERIC = ['card', 'chip', 'step', 'role', 'message', 'messages',
    'content', 'title', 'subtitle', 'actions', 'body', 'header',
    'footer', 'panel', 'btn', 'button', 'modal', 'tag', 'badge',
    'icon', 'item', 'row', 'col', 'container', 'wrapper'];
  let inStyle = file.endsWith('.css');
  lines.forEach((line, i) => {
    if (file.endsWith('.html')) {
      if (/<style/i.test(line)) inStyle = true;
      if (/<\/style/i.test(line)) {
        inStyle = false;
        return;
      }
      if (!inStyle) return;
    }
    // Only the selector portion before `{`.
    const brace = line.indexOf('{');
    if (brace < 0) return;
    const sel = line.slice(0, brace);
    // Split on `,` for grouped selectors so we flag the offender exactly.
    sel.split(',').forEach((one) => {
      const trimmed = one.trim();
      if (!trimmed) return;
      // Leftmost token of the selector chain.
      const leftmost = trimmed.split(/\s+|>|~|\+/)[0];
      // Pattern: `.classname` or `.classname:pseudo`, no element prefix.
      const m = leftmost.match(/^\.([A-Za-z0-9_-]+)(?::[^.\s]*)?$/);
      if (!m) return;
      if (GENERIC.indexOf(m[1]) < 0) return;
      record('warning', file, i + 1, 'unscoped-generic-css',
        'CSS selector "' + trimmed + '" is a generic class with no widget-root prefix. ' +
        "SOAR doesn't scope widget CSS - this rule will leak into other widgets and theirs " +
        'into yours. Prefix with your widget root (e.g. ".fsr-pb-widget .' + m[1] + '").');
    });
  });
}

// R12: widget root must use viewport-based height AND composer must be
// sticky. `height: 100%` collapses in SOAR's drawer; raw `height: 100vh`
// overflows when there's chrome above the widget - the composer falls
// below the visible viewport. The proven pattern (agenticAssistant):
// `height: calc(100vh - <px>)` on the root + `position: sticky; bottom:0`
// on the bottom input row.
function checkWidgetHeightStickyComposer(file: string, lines: string[]): void {
  if (!file.endsWith('view.html')) return;
  const src = lines.join('\n');
  const hasCalcVh = /height\s*:\s*calc\s*\(\s*100vh/.test(src);
  const hasBareVh = /height\s*:\s*100vh\s*;/.test(src);
  const hasBare100 = /height\s*:\s*100%\s*;/.test(src) && !/min-height|max-height/.test(src);
  if (hasBareVh && !hasCalcVh) {
    const ln = lines.findIndex((l) => /height\s*:\s*100vh\s*;/.test(l));
    record('warning', file, ln + 1, 'widget-root-height-100vh',
      '`height: 100vh` on the widget root overflows the visible area when the host has ' +
      'chrome above the widget (drawer drag bar, dashboard grid header). The composer ends ' +
      'up below the viewport bottom. Use `height: calc(100vh - 32px)` like agenticAssistant ' +
      'and make the composer `position: sticky; bottom: 0`.');
  }
  if (hasBare100 && !hasCalcVh && !hasBareVh) {
    record('warning', file, 1, 'widget-root-height-100pct',
      '`height: 100%` on the widget root collapses to content-height in the SOAR drawer ' +
      "(parent doesn't propagate a height). Use `height: calc(100vh - 32px)` instead.");
  }
  // Composer-style class is by convention `.composer` or `chat-input-row`.
  // Find any rule that styles it and verify it includes sticky positioning.
  const composerBlock = src.match(/\.(?:composer|chat-input-row|input-row)\s*\{[^}]*\}/);
  if (composerBlock && !/position\s*:\s*sticky/.test(composerBlock[0])) {
    const ln2 = lines.findIndex((l) => /\.(?:composer|chat-input-row|input-row)\s*\{/.test(l));
    record('warning', file, ln2 + 1, 'composer-not-sticky',
      'composer/input row has no `position: sticky; bottom: 0`. Without it, the input falls ' +
      'below the viewport whenever the host adds chrome that pushes the widget past 100vh.');
  }
}

// Every shippable `.js`/`.css`/`.html` must carry the MIT copyright block
// (KB §25.8 / §28.3). The Content Hub submission linter rejects any file that
// lacks it, so a widget that mounts fine in the harness still fails
// certification. Recognised by the `Copyright start` … `Copyright end` markers
// in the file head (the KB block, and every certified widget, opens with them).
// Warning, not error: it blocks Content Hub submission, not runtime, and dev
// widgets (agenticAssistant et al.) legitimately ship without it.
function checkCopyrightHeader(file: string, lines: string[]): void {
  // Header lives at the top; scan the first 15 lines so a stray "Copyright"
  // deeper in the file (e.g. a vendored snippet) can't mask a missing header.
  const head = lines.slice(0, 15).join('\n');
  if (/Copyright start/i.test(head) && /Copyright end/i.test(head)) return;
  record('warning', file, 1, 'copyright-header-missing',
    'File has no MIT copyright header. Content Hub rejects submissions whose ' +
    '.js/.css/.html files lack the block. Add at the top (KB §25.8):\n' +
    '    /* Copyright start\n' +
    '       MIT License\n' +
    '       Copyright (c) YYYY Fortinet Inc\n' +
    '       Copyright end */\n' +
    '(HTML uses `<!-- Copyright start … Copyright end -->`.)');
}

// ─── Driver ───────────────────────────────────────────────────────────────

// A `$scope.<name>` function that no template and no non-test JS in the widget
// references is dead UI. The suite calls such functions directly, so they stay
// "covered" and nothing fails: that is how $scope.respondApproval,
// $scope.historyNoMatches and the monitor's $scope.isFilterActive survived
// refactors. Conservative on purpose: any other occurrence of the name as a
// whole word (in a template, another file, or a comment) counts as a reference,
// so the rule can miss dead code but never flags a name it cannot see used.
const SCOPE_FN_DEF = /\$scope\.(\w+)\s*=\s*(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/;

function _isTestFile(p: string): boolean {
  return /(^|[\\/])(tests?|e2e|__tests__)[\\/]/.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);
}

function _isVendorFile(p: string): boolean {
  return /\.min\.js$/.test(p) || /[\\/]widgetAssets[\\/]js[\\/]lib[\\/]/.test(p)
    || /[\\/]node_modules[\\/]/.test(p);
}

function _walkFiles(root: string, exts: string[]): string[] {
  const out: string[] = [];
  if (!fs.existsSync(root)) return out;
  const stack: string[] = [root];
  while (stack.length) {
    const d = stack.pop()!;
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch (e) {
        continue;
      }
      if (st.isDirectory()) stack.push(p);
      else if (exts.some((x) => p.endsWith(x))) out.push(p);
    }
  }
  return out;
}

function checkDeadScopeFunctions(widgetDir: string): void {
  const sources = _walkFiles(widgetDir, ['.js', '.html']).filter((f) => !_isVendorFile(f));
  const prod = sources.filter((f) => !_isTestFile(f));
  const tests = sources.filter((f) => _isTestFile(f) && f.endsWith('.js'));
  const lines = new Map<string, string[]>();
  sources.forEach((f) => lines.set(f, readLines(f) || []));

  prod.filter((f) => f.endsWith('.js')).forEach((file) => {
    (lines.get(file) || []).forEach((text, i) => {
      const def = SCOPE_FN_DEF.exec(text);
      if (!def) return;
      const word = new RegExp(`\\b${def[1]}\\b`);
      // Any whole-word hit outside the definition line itself is a reference.
      const referenced = (files: string[]): boolean => files.some((f) =>
        (lines.get(f) || []).some((t, j) => word.test(t) && !(f === file && j === i)));
      if (referenced(prod)) return;
      const onlyTests = referenced(tests);
      record('warning', file, i + 1, 'dead-scope-fn',
        `$scope.${def[1]} is defined but no template or non-test JS references it` +
        (onlyTests ? ' (only tests call it: the suite keeps it alive, nothing else does)' : '') +
        ' -- delete it or wire it up');
    });
  });
}

function lintWidget(widgetDir: string): void {
  let widgetRoot = path.join(widgetDir, 'widget');
  if (!fs.existsSync(widgetRoot)) widgetRoot = widgetDir;
  checkDeadScopeFunctions(widgetDir);

  const info = path.join(widgetRoot, 'info.json');
  if (fs.existsSync(info)) {
    const json = readJson(info);
    if (json) {
      checkInfoJson(info, json);
      checkControllerForm(widgetRoot, json as Record<string, unknown>);
    }
  }
  checkUmdAnonymousDefine(widgetRoot);

  const htmlFiles = ['view.html', 'edit.html'].map((n) => path.join(widgetRoot, n))
    .filter((p) => fs.existsSync(p));
  const ctlFiles = ['view.controller.js', 'edit.controller.js'].map((n) => path.join(widgetRoot, n))
    .filter((p) => fs.existsSync(p));
  const assetJs = _walkJs(path.join(widgetRoot, 'widgetAssets'));

  htmlFiles.forEach((f) => {
    const lines = readLines(f) || [];
    checkNgModelDotRule(f, lines);
    checkNgControllerRegistered(f, lines, widgetRoot);
    checkDataPrefixOnCsDirectives(f, lines);
    checkUnscopedGenericSelectors(f, lines);
    checkWidgetHeightStickyComposer(f, lines);
    checkCopyrightHeader(f, lines);
  });
  // Standalone widgetAssets/css/*.css files also need the unscoped-class check.
  const cssFiles = ((): string[] => {
    const dir = path.join(widgetRoot, 'widgetAssets', 'css');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((n) => n.endsWith('.css'))
      .map((n) => path.join(dir, n));
  })();
  cssFiles.forEach((f) => {
    const lines = readLines(f) || [];
    checkUnscopedGenericSelectors(f, lines);
    checkCopyrightHeader(f, lines);
  });
  ctlFiles.concat(assetJs).forEach((f) => {
    const lines = readLines(f) || [];
    checkInjectArray(f, lines);
    checkWebsocketCleanup(f, lines);
    checkConnectorConfigId(f, lines);
    checkCopyrightHeader(f, lines);
    if (f.endsWith('view.controller.js')) {
      checkConfigDefaultsBeforeAccess(f, lines);
      checkUibModalInView(f, lines);
    }
    if (f.endsWith('edit.controller.js')) {
      checkEditModalContract(f, lines);
    }
  });
}

// R-ctrl-form: the view/edit controller must register the DevCtrl SOURCE form the
// harness dev-preview and the packager both expect (`<name><digits>DevCtrl` /
// `edit<Name><digits>DevCtrl`). A source in any other form -- notably the shipped
// `<name><digits>Ctrl` -- is lint-blocked at bootstrap by the dev-preview, and when
// shipped to a box WITHOUT SOAR's publish step (e.g. a raw REST import) leaves the
// widget registered under the wrong name: the dashboard then renders the template
// uncompiled (literal `{{ }}`). The packaged tgz keeps DevCtrl; SOAR's publish
// strips `Dev` to the final `Ctrl`. This runs here so `make lint` / widget-push /
// ship-verify fail BEFORE a wrong-form source is ever packaged or shipped.
function checkControllerForm(widgetRoot: string, info: Record<string, unknown>): void {
  if (!info || !info.name || !info.version) return;
  const one = (file: string, expected: string, rule: string): void => {
    if (!fs.existsSync(file)) return;
    const lines = readLines(file) || [];
    const names: string[] = [];
    let firstLine = 1;
    lines.forEach((t, i) => {
      const m = /\.controller\(\s*['"]([^'"]+)['"]/.exec(t);
      if (m) { if (names.length === 0) firstLine = i + 1; names.push(m[1]); }
    });
    if (names.length > 0 && !names.includes(expected)) {
      record('error', file, firstLine, rule,
        `registers ${names.join(', ')}, expected ${expected} -- the source must use the DevCtrl form `
        + `(the harness rejects any other, and the packager + SOAR publish derive the shipped `
        + `<name><version>Ctrl from it). A hand-stripped Ctrl source silently fails to bootstrap.`);
    }
  };
  try {
    one(path.join(widgetRoot, 'view.controller.js'),
      HarnessUtils.deriveControllerName(String(info.name), info.version), 'controller-form');
    one(path.join(widgetRoot, 'edit.controller.js'),
      HarnessUtils.deriveEditControllerName(String(info.name), info.version), 'edit-controller-form');
  } catch (e) {
    // derive throws only on a missing name/version, already guarded above.
  }
}

// R-umd-define: a bundled widget-asset library whose UMD preamble still CALLS
// define() on its AMD branch collides with the platform's own AMD loader
// (monaco-editor's vs/loader) as soon as a second such script loads, throwing
// "Can only have one anonymous define call per script file" and aborting widget
// bootstrap -- so the whole widget template renders uncompiled. Vendored libs are
// skipped by every other rule (_isVendorFile), so this rule walks them on purpose.
// A neutralized preamble (`false?define(...)`, or the AMD branch removed so only
// the global assignment remains) does NOT match and passes.
const UMD_AMD_ACTIVE = /(?:["']function["']\s*===?\s*typeof\s+define|typeof\s+define\s*===?\s*["']function["'])\s*&&\s*[\w.$]*define\.amd\s*\?\s*[\w.$]*define\(/;
function checkUmdAnonymousDefine(widgetRoot: string): void {
  const assetsRoot = path.join(widgetRoot, 'widgetAssets');
  _walkFiles(assetsRoot, ['.js']).forEach((f) => {
    let src: string;
    try { src = fs.readFileSync(f, 'utf8'); } catch (e) { return; }
    if (!UMD_AMD_ACTIVE.test(src)) return;
    const srcLines = src.split('\n');
    const idx = srcLines.findIndex((l) => UMD_AMD_ACTIVE.test(l));
    record('error', f, idx >= 0 ? idx + 1 : 1, 'umd-anonymous-define',
      'bundled library calls define() on its UMD AMD branch; on a real dashboard this '
      + 'collides with the platform AMD loader (monaco) and aborts widget bootstrap, leaving '
      + 'the template uncompiled. Neutralize the AMD branch so define() is never called '
      + '(force the global assignment, e.g. replace the `typeof define&&define.amd?define(...)` test).');
  });
}

function _walkJs(root: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(root)) return out;
  const stack: string[] = [root];
  while (stack.length) {
    const d = stack.pop()!;
    let st: fs.Stats;
    try {
      st = fs.statSync(d);
    } catch (e) {
      continue;
    }
    if (!st.isDirectory()) continue;
    const ns = fs.readdirSync(d);
    for (const n of ns) {
      const p = path.join(d, n);
      let s: fs.Stats;
      try {
        s = fs.statSync(p);
      } catch (e) {
        continue;
      }
      if (s.isDirectory()) {
        stack.push(p);
      } else if (p.endsWith('.js')) {
        out.push(p);
      }
    }
  }
  return out;
}

function isWidgetDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    return false;
  }
}

// An empty set is a FAILURE, never a pass: a missing or misspelled widget name,
// an absent widgets-src checkout, or a tree with no widgets must not print "ok".
const missingScopes = scopes.filter((s) => !isWidgetDir(path.join(ROOT, s)));
const widgetDirs = scopes.length
  ? scopes.map((s) => path.join(ROOT, s))
  : (fs.existsSync(ROOT) ? fs.readdirSync(ROOT)
    .map((n) => path.join(ROOT, n))
    .filter(isWidgetDir) : []);
if (missingScopes.length || widgetDirs.length === 0) {
  console.error('lint-angular: no widget to lint under ' + ROOT +
    (missingScopes.length ? ' (missing: ' + missingScopes.join(', ') + ')' : '') +
    ' -- is widgets-src checked out? run make setup');
  process.exit(1);
}

widgetDirs.forEach(lintWidget);

if (violations.length === 0) {
  console.log('lint-angular: ok (' + widgetDirs.length + ' widget' + (widgetDirs.length === 1 ? '' : 's') + ' scanned)');
  process.exit(0);
}

const errors = violations.filter((v) => v.sev === 'error');
const warns = violations.filter((v) => v.sev === 'warning');

violations.forEach((v) => {
  console.log('[' + v.sev + '] ' + relPath(v.file) + ':' + v.line + '  ' + v.rule);
  console.log('         ' + v.msg);
});
console.log('\nlint-angular: ' + errors.length + ' error(s), ' + warns.length + ' warning(s).');
process.exit(errors.length > 0 ? 1 : 0);
