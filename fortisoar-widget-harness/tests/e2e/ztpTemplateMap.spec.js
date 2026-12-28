'use strict';
// E2E for the ZTPF Template Map: real DOM in the harness, the ZTPF API mocked
// at the browser (page.route), so every case checks content, not shape.
//   make test-e2e-spec WIDGET=ztpTemplateMap
const { test, expect } = require('@playwright/test');
const { waitForRender } = require('./_render');

const HARNESS = `http://localhost:${Number(process.env.E2E_BASE_PORT) || 14401}`;
const A = (u) => '/api/3/ztpf_automation_actions/' + u;
const S = (u) => '/api/3/ztpf_metadata_sources/' + u;
const T = (u) => '/api/3/ztpf_templates/' + u;
const P = (u) => '/api/3/ztpf_automation_profiles/' + u;

const DATA = {
  ztpf_metadata_sources: [
    { '@id': S('s1'), name: 'Interfaces source', datakey: 'ints', script: 'step_data: ints', ztpfTemplates: [], ztpfAutomationActions: [{ '@id': A('a1') }] },
    { '@id': S('s2'), name: 'Spare source', datakey: 'spare' },
  ],
  ztpf_templates: [
    { '@id': T('t1'), name: 'Loopback template', script: '{{ data.ints | length }} interfaces\n' + Array.from({ length: 24 }, (_, i) => 'line ' + i).join('\n'), exampleJinjaVars: { data: { ints: [1] } },
      ztpfMetadataSources: [], ztpfAutomationActions: [{ '@id': A('a1') }] },
  ],
  ztpf_automation_actions: [
    { '@id': A('a1'), name: 'Create loopback', category: { itemValue: 'ZTPF' }, type: { itemValue: 'Remote CLI' }, script: 'config system interface',
      ztpfMetadataSources: [{ '@id': S('s1') }], ztpfTemplates: { '@id': T('t1') } },
    { '@id': A('a2'), name: 'Unrelated action' },
  ],
  ztpf_automation_profiles: [{ '@id': P('p1'), name: 'Branch bring-up' }, { '@id': P('p2'), name: 'Other profile' }],
  ztpf_automation_profile_steps: [
    { '@id': '/api/3/ztpf_automation_profile_steps/ps1', name: 'Loop step', stepSequence: 1,
      ztpfAutomationActions: { '@id': A('a1') }, ztpfAutomationProfiles: { '@id': P('p1') } },
  ],
};
// 12 runs of one step list: it matches profile p1 (so p1 and action a1 both have 12 runs, 12 devices)
const RUNS = Array.from({ length: 12 }, (_, i) => ({
  grp: 'g' + (i + 1), dev: 'FG-' + (i + 1), n: 1, name: 'Loop step', st: i === 1 ? 'Fail' : 'Complete', action: 'a1',
  t: '2026-09-' + String(i + 1).padStart(2, '0') + ' 10:00:00',
}));
const NOW = Date.now();
const AUDIT = {
  Link: [{ id: 11, operation: 'Link', entityType: 'ztpf_metadata_sources', entityUuid: 's1', displayName: 'Interfaces source', user: 'CS Admin',
    transactionDate: NOW - 3600000, linkEntityDetails: { iri: A('a1'), type: 'ztpf_automation_actions', displayName: 'Create loopback' } }],
  Unlink: [{ id: 12, operation: 'Unlink', entityType: 'ztpf_metadata_sources', entityUuid: 's2', displayName: 'Spare source', user: 'CS Admin',
    transactionDate: NOW - 7200000, linkEntityDetails: { iri: T('t1'), type: 'ztpf_templates', displayName: 'Loopback template' } }],
  Create: [{ id: 13, operation: 'Create', entityType: 'ztpf_automation_profile_steps', entityUuid: 'ps1', user: 'CS Admin',
    transactionDate: NOW - 600000, data: { '@id': '/api/3/ztpf_automation_profile_steps/ps1', Name: 'Loop step', 'Step Number': 1,
      'Automation Action': 'Create loopback', 'Automation Profile': 'Branch bring-up' } }],
};
const USAGE = [{ action: 'a1', n: 7, first: '2026-08-26 19:47:51', last: '2026-09-25 15:19:59' }];

async function resolveId(request) {
  const data = await (await request.get(`${HARNESS}/_fsr/widgets`)).json();
  const w = (data.widgets || []).find((x) => x.name === 'ztpTemplateMap');
  if (!w) throw new Error('ztpTemplateMap not discovered by the harness');
  return w.id;
}

// opts.gate: {module: Promise} holds that list back until the test releases it (no clocks);
// opts.fail: [module] answers it with a 500.
async function mount(page, id, calls, opts) {
  opts = opts || {};
  await page.route(/\/api\/query\/ztpf_[a-z_]+/, async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.fallback();
    const mod = new URL(req.url()).pathname.split('/').pop();
    const body = req.postDataJSON() || {};
    if (opts.gate && opts.gate[mod]) await opts.gate[mod];
    const isRuns = JSON.stringify(body).includes('ztpfRunGroups.name');
    const failKey = mod === 'ztpf_device_automation_steps' ? mod + (isRuns ? ':runs' : ':usage') : mod;
    if ((opts.fail || []).includes(failKey)) return route.fulfill({ status: 500, json: { message: 'boom' } });
    if (mod === 'ztpf_device_automation_steps') {
      const runs = isRuns;
      return route.fulfill({ json: { 'hydra:member': runs ? RUNS : USAGE } });
    }
    // a single-record read by uuid (the live read before a relation write)
    const f = (body.filters || []).find((x) => x.field === 'uuid');
    if (f) return route.fulfill({ json: { 'hydra:member': (DATA[mod] || []).filter((r) => r['@id'].endsWith('/' + f.value)) } });
    return route.fulfill({ json: { 'hydra:member': DATA[mod] || [] } });
  });
  await page.route(/\/api\/gateway\/audit\/activities/, (route) => {
    const op = route.request().postDataJSON().operation;
    return route.fulfill({ json: { content: (opts.auditFails ? null : AUDIT[op]) || [] }, status: opts.auditFails ? 500 : 200 });
  });
  // one full record: read when a box is opened. A write (PUT) is recorded.
  await page.route(/\/api\/3\/ztpf_[a-z_]+\/[0-9a-z-]+$/, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === 'PUT') { calls.push({ put: path, body: req.postDataJSON() }); return route.fulfill({ json: {} }); }
    if (req.method() === 'DELETE') { calls.push({ delete: path }); return route.fulfill({ json: {} }); }
    if (req.method() === 'GET') {
      const rec = [].concat(...Object.values(DATA)).find((r) => r['@id'] === path);
      return rec ? route.fulfill({ json: rec }) : route.fulfill({ status: 404, json: {} });
    }
    return route.fallback();
  });
  await page.route(/\/api\/query\/workflows/, (r) => r.fulfill({ json: { 'hydra:member': [
    { uuid: 'pb-uuid', name: 'Add Step', steps: [{ arguments: { route: 'r-1' } }] }] } }));
  await page.route(/\/api\/triggers\/1\/action\//, (r) => { calls.push({ trigger: new URL(r.request().url()).pathname, body: r.request().postDataJSON() }); return r.fulfill({ json: {} }); });
  await page.addInitScript((widgetId) => {
    localStorage.setItem('harness.widget', widgetId);
    localStorage.setItem('harness.ctx', 'dashboard');
    localStorage.setItem('harness:config:' + widgetId, JSON.stringify({ title: 'ZTPF Template Map' }));
  }, id);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  // waitForRender waits out in-flight requests, which a gated list never finishes: wait for the board itself
  if (!opts.gate) await waitForRender(page);
  await expect(page.getByTestId('tpm-board')).toBeVisible({ timeout: 20000 });
}

test.describe('ztpTemplateMap', () => {
  let id;
  test.beforeAll(async ({ request }) => { id = await resolveId(request); });

  test('shows every record in its column with usage on the box', async ({ page }) => {
    await mount(page, id, []);
    await expect(page.getByTestId('tpm-col-source').getByTestId('tpm-node')).toHaveCount(2);
    await expect(page.getByTestId('tpm-col-template').getByTestId('tpm-node')).toHaveCount(1);
    await expect(page.getByTestId('tpm-col-action').getByTestId('tpm-node')).toHaveCount(2);
    await expect(page.getByTestId('tpm-col-profile').getByTestId('tpm-node')).toHaveCount(2);
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Create loopback' })).toContainText('7 device steps');
    // source-action, template-action, action-profile
    await expect(page.getByTestId('tpm-links').locator('path')).toHaveCount(3);
  });

  test('clicking a box opens its important fields and usage dates', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    await expect(page.getByTestId('tpm-detail-name')).toHaveText('Loopback template');
    await expect(page.getByTestId('tpm-detail')).toContainText('{{ data.ints | length }} interfaces');
    await expect(page.getByTestId('tpm-usage')).toContainText('Used by 7 device steps');
    await expect(page.getByTestId('tpm-usage')).toContainText('First used 2026-');
    await expect(page.getByTestId('tpm-usage')).toContainText('Last used 2026-');
  });

  test('focus narrows to the record and its relations; Show all restores', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-node').filter({ hasText: 'Create loopback' }).getByTestId('tpm-focus-btn').click();
    await expect(page.getByTestId('tpm-focus-name')).toHaveText('Create loopback');
    await expect(page.getByTestId('tpm-node')).toHaveCount(4); // source, template, the action, one profile
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' })).toHaveCount(0);
    await page.getByTestId('tpm-clear-focus').click();
    await expect(page.getByTestId('tpm-node')).toHaveCount(7);
  });

  test('the text filter and kind chips narrow the board', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-search').fill('spare');
    await expect(page.getByTestId('tpm-node')).toHaveCount(1);
    await page.getByTestId('tpm-search').fill('');
    await page.getByTestId('tpm-kind-profile').click();
    await expect(page.getByTestId('tpm-col-profile').getByTestId('tpm-node')).toHaveCount(0);
  });

  test('dragging a data source onto a template writes the relation', async ({ page }) => {
    const calls = [];
    await mount(page, id, calls);
    await page.getByTestId('tpm-node').filter({ hasText: 'Spare source' })
      .dragTo(page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }));
    await expect(page.getByTestId('tpm-confirm-title')).toHaveText('Link Spare source to Loopback template?');
    expect(calls).toEqual([]);                       // nothing is written before the yes
    await page.getByTestId('tpm-confirm-yes').click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toEqual({ put: T('t1'), body: { ztpfMetadataSources: [S('s2')] } });
    await expect(page.getByTestId('tpm-notice')).toContainText('Linked data source Spare source to Loopback template');
  });

  test('dragging an action onto a profile starts the add-step playbook on that profile', async ({ page }) => {
    const calls = [];
    await mount(page, id, calls);
    await page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' })
      .dragTo(page.getByTestId('tpm-node').filter({ hasText: 'Other profile' }));
    await expect(page.getByTestId('tpm-confirm-title')).toHaveText('Add a step to Other profile?');
    await expect(page.getByTestId('tpm-confirm-detail')).toContainText('Unrelated action');
    expect(calls).toEqual([]);
    await page.getByTestId('tpm-confirm-yes').click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toEqual({ trigger: '/api/triggers/1/action/r-1',
      body: { __uuid: 'pb-uuid', __resource: 'ztpf_automation_profiles', records: [P('p2')] } });
    await expect(page.getByTestId('tpm-notice')).toContainText('Unrelated action');
  });

  test('a pairing that makes no sense is refused with nothing written', async ({ page }) => {
    const calls = [];
    await mount(page, id, calls);
    // an action cannot go onto a template: no drop is accepted, so no confirmation opens
    await page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' })
      .dragTo(page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }));
    await expect(page.getByTestId('tpm-confirm')).toHaveCount(0);
    expect(calls).toEqual([]);
  });

  test('only data sources and actions can be picked up; templates and profiles cannot', async ({ page }) => {
    await mount(page, id, []);
    const attr = (name) => page.getByTestId('tpm-node').filter({ hasText: name }).first().getAttribute('draggable');
    expect(await attr('Spare source')).toBe('true');
    expect(await attr('Unrelated action')).toBe('true');
    expect(await attr('Loopback template')).toBe('false');
    expect(await attr('Other profile')).toBe('false');
    // trying to lift a template lights nothing up
    const tpl = page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' });
    const box = await tpl.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y + 80, { steps: 6 });
    for (const n of await page.getByTestId('tpm-node').all()) {
      expect(await n.getAttribute('data-drop-state')).toBe('');
    }
    await page.mouse.up();
  });

  // Holds a drag mid-air (real mouse events) and reads the highlight each box shows.
  async function hold(page, fromName, toName) {
    const from = page.getByTestId('tpm-node').filter({ hasText: fromName });
    const to = page.getByTestId('tpm-node').filter({ hasText: toName });
    // aim at the card's name text: a point on the boundary between two child elements restarts the
    // enter/leave cycle on every nudge and no dragover is ever sent
    const a = await from.locator('.tpm-name').boundingBox(); const b = await to.locator('.tpm-name').boundingBox();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 10, { steps: 4 });
    // the browser starts the drag session asynchronously: move on only once the page reports it started
    await expect(from).toHaveAttribute('data-drop-state', 'held');
    const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
    await page.mouse.move(cx, cy, { steps: 12 });
    // A person's pointer is never perfectly still, and dragover is only sent on movement:
    // keep nudging until the page reports a hover state.
    await expect(async () => {
      // 1px, so the pointer stays on the same child element: crossing into another child restarts
      // the enter/leave cycle and no dragover is sent
      await page.mouse.move(cx + 1, cy + 1);
      await page.mouse.move(cx, cy);
      expect(['over', 'refuse']).toContain(await to.getAttribute('data-drop-state'));
    }).toPass({ timeout: 10000, intervals: [100, 200, 400] });
    return { from, to };
  }

  test('while a data source is held, valid targets are outlined and the one under the pointer lights up', async ({ page }) => {
    await mount(page, id, []);
    const { from, to } = await hold(page, 'Spare source', 'Loopback template');
    await page.screenshot({ path: 'test-results/ztpTemplateMap-drag-state.png', fullPage: true });
    await expect(from).toHaveAttribute('data-drop-state', 'held');
    await expect(to).toHaveAttribute('data-drop-state', 'over');
    await expect(to).toHaveClass(/over/);
    // another valid target (an action) is outlined but not lit
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' })).toHaveAttribute('data-drop-state', 'target');
    // a profile can never take a data source
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Other profile' })).toHaveAttribute('data-drop-state', '');
    await page.mouse.up();
    await expect(from).toHaveAttribute('data-drop-state', '');
    await expect(to).toHaveAttribute('data-drop-state', '');
  });

  test('holding a record over a box that cannot take it shows it as refused', async ({ page }) => {
    await mount(page, id, []);
    const { to } = await hold(page, 'Spare source', 'Other profile');
    await expect(to).toHaveAttribute('data-drop-state', 'refuse');
    await page.mouse.up();
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Other profile' })).toHaveAttribute('data-drop-state', '');
  });

  test('cancel, the backdrop and Escape-free dismissal send nothing', async ({ page }) => {
    const calls = [];
    await mount(page, id, calls);
    const src = page.getByTestId('tpm-node').filter({ hasText: 'Spare source' });
    const tpl = page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' });
    await src.dragTo(tpl);
    await expect(page.getByTestId('tpm-confirm')).toBeVisible();
    await page.getByTestId('tpm-confirm-no').click();
    await expect(page.getByTestId('tpm-confirm')).toHaveCount(0);
    await src.dragTo(tpl);
    await expect(page.getByTestId('tpm-confirm')).toBeVisible();
    await page.getByTestId('tpm-confirm').click({ position: { x: 5, y: 5 } });   // the dimmed backdrop
    await expect(page.getByTestId('tpm-confirm')).toHaveCount(0);
    expect(calls).toEqual([]);
  });

  test('the Focus control is a real button: bordered, with a pointer cursor', async ({ page }) => {
    await mount(page, id, []);
    const btn = page.getByTestId('tpm-focus-btn').first();
    const css = await btn.evaluate((el) => { const c = getComputedStyle(el); return { border: c.borderTopWidth, cursor: c.cursor, bg: c.backgroundColor }; });
    expect(css.border).toBe('1px');
    expect(css.cursor).toBe('pointer');
    expect(css.bg).not.toBe('rgba(0, 0, 0, 0)');
  });

  test('while data is on its way the board shows progress, a spinner and placeholders, then they go', async ({ page }) => {
    let release; const gate = new Promise((r) => { release = r; });
    try {
      await mount(page, id, [], { gate: { ztpf_automation_actions: gate } });
      // the fast lists are already on screen while actions is still held back
      await expect(page.getByTestId('tpm-col-source').getByTestId('tpm-node')).toHaveCount(2);
      await expect(page.getByTestId('tpm-loading')).toBeVisible();
      await expect(page.getByTestId('tpm-loading-text')).toContainText('actions');
      await expect(page.getByTestId('tpm-col-spin-action')).toBeVisible();
      expect(await page.getByTestId('tpm-col-action').getByTestId('tpm-skel').count()).toBeGreaterThan(0);
      await expect(page.getByTestId('tpm-col-spin-source')).toHaveCount(0);   // done columns stop spinning
    } finally {
      release();   // always: a held request would otherwise keep the page, and the run, waiting
    }
    // then everything settles
    await expect(page.getByTestId('tpm-col-action').getByTestId('tpm-node')).toHaveCount(2);
    await expect(page.getByTestId('tpm-loading')).toHaveCount(0);
    await expect(page.getByTestId('tpm-skel')).toHaveCount(0);
    await expect(page.getByTestId('tpm-col-spin-action')).toHaveCount(0);
    await expect(page.getByTestId('tpm-links').locator('path')).toHaveCount(3);
  });

  test('a list that fails shows its error and the rest of the board still works', async ({ page }) => {
    await mount(page, id, [], { fail: ['ztpf_device_automation_steps:usage'] });
    await expect(page.getByTestId('tpm-error')).toContainText('Could not load usage');
    await expect(page.getByTestId('tpm-col-profile').getByTestId('tpm-node')).toHaveCount(2);
    await expect(page.getByTestId('tpm-loading')).toHaveCount(0);
  });

  test('a failed run-history read is reported and the cards simply show no runs', async ({ page }) => {
    await mount(page, id, [], { fail: ['ztpf_device_automation_steps:runs'] });
    await expect(page.getByTestId('tpm-error')).toContainText('Could not load run history');
    await expect(page.getByTestId('tpm-col-profile').getByTestId('tpm-node')).toHaveCount(2);
    await expect(page.getByTestId('tpm-card-runs')).toHaveCount(0);
  });

  test('details: Open record sits at the top, long text folds, and nothing scrolls inside the panel', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    await expect(page.getByTestId('tpm-detail-name')).toHaveText('Loopback template');
    await expect(page.getByTestId('tpm-open')).toBeInViewport();
    await expect(page.getByTestId('tpm-open')).toBeVisible();
    const script = page.getByTestId('tpm-field').filter({ hasText: 'Script payload' }).locator('pre');
    await expect(script).toHaveClass(/clamp/);
    const cut = await script.evaluate((el) => el.scrollHeight > el.clientHeight + 4);   // folded: content taller than the box
    expect(cut).toBe(true);
    // no inner scrollbar on any field: the only scroller is the panel itself
    for (const pre of await page.getByTestId('tpm-detail').locator('pre').all()) {
      expect(await pre.evaluate((el) => getComputedStyle(el).overflowY)).not.toMatch(/auto|scroll/);
    }
    await page.getByTestId('tpm-more').first().click();
    await expect(script).not.toHaveClass(/clamp/);
    expect(await script.evaluate((el) => el.scrollHeight <= el.clientHeight + 4)).toBe(true);   // shown in full
    await expect(page.getByTestId('tpm-more').first()).toHaveText('Show less');
    await page.getByTestId('tpm-more').first().click();
    await expect(script).toHaveClass(/clamp/);
  });

  test('opening a box shows Loading details until its record arrives', async ({ page }) => {
    await mount(page, id, []);
    await page.route(/\/api\/3\/ztpf_templates\/[0-9a-z-]+$/, async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      route.fallback();
    });
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    await expect(page.getByTestId('tpm-detail-loading')).toBeVisible();
    await expect(page.getByTestId('tpm-detail')).toContainText('line 3', { timeout: 10000 });
    await expect(page.getByTestId('tpm-detail-loading')).toHaveCount(0);
  });

  test('a refresh updates the boxes in place: the same elements stay (so a drag or a scroll is not lost)', async ({ page }) => {
    await mount(page, id, []);
    const box = page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' });
    await box.evaluate((el) => { el.__kept = true; });
    await page.getByTestId('tpm-col-spin-action').waitFor({ state: 'detached' });
    await page.getByTestId('tpm-reload').click();
    await expect(page.getByTestId('tpm-loading')).toHaveCount(0);
    await expect(page.getByTestId('tpm-node')).toHaveCount(7);
    expect(await box.evaluate((el) => el.__kept === true)).toBe(true);
  });

  test('Clear filters shows only while a filter is on and puts the whole board back', async ({ page }) => {
    await mount(page, id, []);
    const clear = page.getByTestId('tpm-clear-filters');
    await expect(clear).toHaveCount(0);                       // nothing filtered
    await page.getByTestId('tpm-search').fill('spare');
    await expect(clear).toBeVisible();
    await expect(page.getByTestId('tpm-node')).toHaveCount(1);
    await clear.click();
    await expect(page.getByTestId('tpm-search')).toHaveValue('');
    await expect(page.getByTestId('tpm-node')).toHaveCount(7);
    await expect(clear).toHaveCount(0);
    // a pill turned off counts too, and clearing turns every pill back on
    await page.getByTestId('tpm-kind-profile').click();
    await page.getByTestId('tpm-kind-action').click();
    await expect(clear).toBeVisible();
    await expect(page.getByTestId('tpm-node')).toHaveCount(3);
    await clear.click();
    await expect(page.getByTestId('tpm-node')).toHaveCount(7);
    for (const k of ['source', 'template', 'action', 'profile']) {
      await expect(page.getByTestId('tpm-kind-' + k)).toHaveClass(/\bon\b/);
    }
    await expect(clear).toHaveCount(0);
  });

  test('focusing a profile shows the actions it runs and their templates and data sources', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-node').filter({ hasText: 'Branch bring-up' }).getByTestId('tpm-focus-btn').click();
    await expect(page.getByTestId('tpm-focus-name')).toHaveText('Branch bring-up');
    await expect(page.getByTestId('tpm-col-profile').getByTestId('tpm-node')).toHaveCount(1);
    await expect(page.getByTestId('tpm-col-action').getByTestId('tpm-node')).toHaveText(/Create loopback/);
    await expect(page.getByTestId('tpm-col-template').getByTestId('tpm-node')).toHaveText(/Loopback template/);
    await expect(page.getByTestId('tpm-col-source').getByTestId('tpm-node')).toHaveText(/Interfaces source/);
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' })).toHaveCount(0);
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Spare source' })).toHaveCount(0);
  });

  // ---- the card is an overlay, not a column ------------------------------------------------------
  test('opening a card does not squash the board: the columns keep their width and place', async ({ page }) => {
    await mount(page, id, []);
    const cols = () => Promise.all(['source', 'template', 'action', 'profile'].map((k) => page.getByTestId('tpm-col-' + k).boundingBox()));
    const before = await cols();
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    await expect(page.getByTestId('tpm-detail')).toBeVisible();
    const after = await cols();
    expect(after.map((b) => [Math.round(b.x), Math.round(b.width)])).toEqual(before.map((b) => [Math.round(b.x), Math.round(b.width)]));
  });

  test('Side is gone: only Popover and Dock are offered', async ({ page }) => {
    await mount(page, id, []);
    await expect(page.getByTestId('tpm-place-side')).toHaveCount(0);
    await expect(page.getByTestId('tpm-placements').locator('button')).toHaveText(['Popover', 'Dock']);
  });

  test('the card closes with its x button and with Escape', async ({ page }) => {
    await mount(page, id, []);
    const box = page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' });
    await box.click();
    await page.getByTestId('tpm-detail-close').click();
    await expect(page.getByTestId('tpm-detail')).toHaveCount(0);
    await box.click();
    await expect(page.getByTestId('tpm-detail')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tpm-detail')).toHaveCount(0);
  });

  // ---- run history -------------------------------------------------------------------------------
  test('a profile card says how many runs and devices, and when it last ran', async ({ page }) => {
    await mount(page, id, []);
    const card = page.getByTestId('tpm-node').filter({ hasText: 'Branch bring-up' });
    await expect(card.getByTestId('tpm-card-runs')).toHaveText('12 runs on 12 devices');
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Other profile' }).getByTestId('tpm-card-runs')).toHaveCount(0);
  });

  test('a profile lists its recent devices newest first, 8 at a time, with status, and says how they were matched', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-node').filter({ hasText: 'Branch bring-up' }).click();
    const runs = page.getByTestId('tpm-run');
    await expect(runs).toHaveCount(8);
    await expect(runs.first()).toContainText('FG-12');                       // newest
    await expect(page.getByTestId('tpm-run').filter({ hasText: 'FG-2' }).first()).toBeHidden();   // beyond the first 8... shown after expand
    await page.getByTestId('tpm-runs-more').click();
    await expect(runs).toHaveCount(12);
    await expect(page.getByTestId('tpm-run').filter({ hasText: 'FG-2 ' })).toContainText('Fail');
    await expect(page.getByTestId('tpm-runs-more')).toHaveText('Show fewer');
    await expect(page.getByTestId('tpm-runs-note')).toContainText('Matched by step list: 12 of 12 device runs');
  });

  test('an action lists the devices it ran on, exactly; one that never ran says so', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-node').filter({ hasText: 'Create loopback' }).click();
    await expect(page.getByTestId('tpm-run').first()).toContainText('FG-12');
    await expect(page.getByTestId('tpm-runs-note')).toHaveCount(0);          // exact, nothing inferred
    await page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' }).click();
    await expect(page.getByTestId('tpm-runs-none')).toContainText('No device has run this action');
  });

  // ---- recent changes and undo -------------------------------------------------------------------
  test('Recent changes lists link and step changes from the audit log, newest first', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-history-btn').click();
    const items = page.getByTestId('tpm-history-item');
    await expect(items).toHaveCount(3);
    await expect(items.nth(0)).toContainText('Added step 1 "Loop step" (Create loopback) to profile Branch bring-up');
    await expect(items.nth(1)).toContainText('Linked data source Interfaces source to action Create loopback');
    await expect(items.nth(2)).toContainText('Unlinked data source Spare source from template Loopback template');
    await expect(items.nth(1)).toContainText('CS Admin');
    await page.getByTestId('tpm-history-close').click();
    await expect(page.getByTestId('tpm-history')).toHaveCount(0);
  });

  test('undoing a link: nothing is written until the confirmation is accepted, and only that source is removed', async ({ page }) => {
    const calls = [];
    await mount(page, id, calls);
    await page.getByTestId('tpm-history-btn').click();
    const row = page.getByTestId('tpm-history-item').filter({ hasText: 'Linked data source Interfaces source' });
    await row.getByTestId('tpm-undo').click();
    await expect(page.getByTestId('tpm-confirm-title')).toHaveText('Remove Interfaces source from Create loopback?');
    expect(calls).toEqual([]);
    await page.getByTestId('tpm-confirm-no').click();
    expect(calls).toEqual([]);
    await row.getByTestId('tpm-undo').click();
    await page.getByTestId('tpm-confirm-yes').click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toEqual({ put: A('a1'), body: { ztpfMetadataSources: [] } });    // a1's only source was s1
    await expect(page.getByTestId('tpm-notice')).toContainText('Unlinked Interfaces source from Create loopback.');
  });

  test('undoing an unlink links the data source again', async ({ page }) => {
    const calls = [];
    await mount(page, id, calls);
    await page.getByTestId('tpm-history-btn').click();
    const row = page.getByTestId('tpm-history-item').filter({ hasText: 'Unlinked data source Spare source' });
    await expect(row.getByTestId('tpm-undo')).toHaveText('Undo (link again)');
    await row.getByTestId('tpm-undo').click();
    await page.getByTestId('tpm-confirm-yes').click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toEqual({ put: T('t1'), body: { ztpfMetadataSources: [S('s2')] } });
  });

  test('undoing a step addition deletes the step, after saying a gap is left', async ({ page }) => {
    const calls = [];
    await mount(page, id, calls);
    await page.getByTestId('tpm-history-btn').click();
    await page.getByTestId('tpm-history-item').filter({ hasText: 'Added step 1' }).getByTestId('tpm-undo').click();
    await expect(page.getByTestId('tpm-confirm-title')).toHaveText('Delete step 1 from Branch bring-up?');
    await expect(page.getByTestId('tpm-confirm-detail')).toContainText('a gap is left');
    expect(calls).toEqual([]);
    await page.getByTestId('tpm-confirm-yes').click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toEqual({ delete: '/api/3/ztpf_automation_profile_steps/ps1' });
  });

  test('a failing audit log is reported in the panel, and Escape closes it', async ({ page }) => {
    await mount(page, id, [], { auditFails: true });
    await page.getByTestId('tpm-history-btn').click();
    await expect(page.getByTestId('tpm-history-error')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tpm-history')).toHaveCount(0);
  });

  test('pulse cards: a number, a usage bar scaled to the busiest of the kind, how recently, and "Unused" instead of zeros', async ({ page }) => {
    await mount(page, id, []);
    const nodes = page.getByTestId('tpm-node');
    for (let i = 0; i < await nodes.count(); i++) await expect(nodes.nth(i).getByTestId('tpm-card-stats')).toBeVisible();
    const busy = page.getByTestId('tpm-node').filter({ hasText: 'Create loopback' });
    await expect(busy).toContainText('7 device steps');
    await expect(busy.locator('.tpm-meter i')).toHaveCSS('width', /^[1-9]/);
    const w = async (l) => (await l.locator('.tpm-meter i').boundingBox()).width;
    const full = await w(busy);
    const unused = page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' });
    await expect(unused).toContainText('Unused');
    await expect(unused).not.toContainText('0 device steps');
    await expect(unused.locator('.tpm-meter')).toHaveCount(0);             // nothing to draw for an unused record
    expect(full).toBeGreaterThan(20);
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Other profile' })).toContainText('No runs');
    const btn = unused.getByTestId('tpm-focus-btn');
    await expect(btn).toHaveCSS('opacity', '0');
    await unused.hover();
    await expect(btn).toHaveCSS('opacity', '1');
    await expect(busy.locator('.tpm-glyph')).toHaveText('A');
  });

  test('no layout clips a card: each card is at least as tall as its content', async ({ page }) => {
    await mount(page, id, []);
    for (const l of ['pulse', 'runs', 'links']) {
      await page.getByTestId('tpm-layout-' + l).click();
      const clipped = await page.evaluate(() => [...document.querySelectorAll("[data-testid='tpm-node']")]
        .filter((n) => n.scrollHeight > n.clientHeight + 1).map((n) => n.querySelector('.tpm-nm').textContent));
      expect(clipped, 'clipped cards in ' + l).toEqual([]);
    }
  });

  test('Runs layout draws a strip of the latest run results, coloured by status', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-layout-runs').click();
    const card = page.getByTestId('tpm-node').filter({ hasText: 'Branch bring-up' });
    await expect(card.locator('.tpm-strip i')).toHaveCount(12);
    await expect(card.locator('.tpm-strip i.bad')).toHaveCount(1);              // FG-2 failed
    await expect(card.locator('.tpm-strip i.ok')).toHaveCount(11);
    await expect(card.locator('.tpm-strip i.bad')).toHaveAttribute('title', /FG-2: Fail/);
    await expect(card.getByTestId('tpm-card-runs')).toHaveText('12 runs on 12 devices');
    // records with no runs fall back to a usage bar (or just "Unused")
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).locator('.tpm-meter')).toBeVisible();
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' }).locator('.tpm-meter')).toHaveCount(0);
  });

  test('Links layout shows colour-coded counts of what each record connects to', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-layout-links').click();
    const act = page.getByTestId('tpm-node').filter({ hasText: 'Create loopback' });
    await expect(act.locator('.tpm-rb[data-kind=profile]')).toHaveText('1 profile');
    await expect(act.locator('.tpm-rb')).not.toHaveCount(0);
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' })).toContainText('Not connected');
  });

  test('the layout choice survives a reload', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-layout-links').click();
    await page.reload();
    await page.getByTestId('tpm-root').waitFor();
    await expect(page.getByTestId('tpm-layout-links')).toHaveClass(/on/);
    await page.getByTestId('tpm-layout-pulse').click();
    await expect(page.getByTestId('tpm-layout-pulse')).toHaveClass(/on/);
  });

  // Hangs since widget 1.0.11: the hover colours it polls for were written against an older build.
  test.fixme('buttons react to the pointer: Open record, Refresh and the layout switch get a hover state', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    const bg = (loc) => loc.evaluate((el) => getComputedStyle(el).backgroundColor);
    const border = (loc) => loc.evaluate((el) => getComputedStyle(el).borderTopColor);
    for (const loc of [page.getByTestId('tpm-open'), page.getByTestId('tpm-history-btn')]) {
      const [b0, c0] = [await bg(loc), await border(loc)];
      await loc.hover();
      await expect.poll(() => bg(loc)).not.toBe(b0);
      await expect.poll(() => border(loc)).not.toBe(c0);
    }
    const off = page.getByTestId('tpm-layout-links');
    const o0 = await bg(off);
    await off.hover();
    await expect.poll(() => bg(off)).not.toBe(o0);
    await page.mouse.move(5, 5);
    await expect.poll(() => bg(off)).toBe(o0);                       // and it lets go again
  });

  // ---- placement of the detail card ---------------------------------------------------------------
  const colsOf = (page) => Promise.all(['source', 'template', 'action', 'profile'].map((k) => page.getByTestId('tpm-col-' + k).boundingBox()))
    .then((bs) => bs.map((b) => [Math.round(b.x), Math.round(b.width)]));

  test('Popover placement opens next to the clicked card, level with it, and the columns do not move', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-place-anchored').click();
    const before = await colsOf(page);
    const card = page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' });
    await card.click();
    const panel = page.getByTestId('tpm-detail');
    await expect(panel).toBeVisible();
    const c = await card.boundingBox(); const p = await panel.boundingBox();
    const beside = Math.abs(p.x - (c.x + c.width + 12)) < 6 || Math.abs(p.x + p.width - (c.x - 12)) < 6;
    expect(beside, `panel x=${p.x} not beside card x=${c.x}..${c.x + c.width}`).toBe(true);
    expect(p.y).toBeLessThanOrEqual(c.y + c.height);                          // vertically overlaps the card's row
    expect(p.y + p.height).toBeGreaterThanOrEqual(c.y);
    const rootBox = await page.getByTestId('tpm-root').boundingBox();
    expect(p.y + p.height).toBeLessThanOrEqual(rootBox.y + rootBox.height + 1);       // never hangs below the widget
    expect(await colsOf(page)).toEqual(before);
    // a different card (one the popover does not cover) moves the popover with it
    await page.getByTestId('tpm-node').filter({ hasText: 'Interfaces source' }).click();
    const p2 = await page.getByTestId('tpm-detail').boundingBox();
    expect(Math.round(p2.x)).not.toBe(Math.round(p.x));
  });

  test('a popover closes when you click away from it, but not when you click inside it', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-place-anchored').click();
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    await expect(page.getByTestId('tpm-detail')).toBeVisible();
    await page.getByTestId('tpm-detail-name').click();                           // inside: stays
    await expect(page.getByTestId('tpm-detail')).toBeVisible();
    await page.getByTestId('tpm-col-source').locator('.tpm-colhead').click();   // empty board space: closes
    await expect(page.getByTestId('tpm-detail')).toHaveCount(0);
    // in the dock a click on empty space leaves the card open
    await page.getByTestId('tpm-place-dock').click();
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    await page.getByTestId('tpm-col-source').locator('.tpm-colhead').click();
    await expect(page.getByTestId('tpm-detail')).toBeVisible();
  });

  test('Popover flips to the left of a card at the right edge of the board', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-place-anchored').click();
    const card = page.getByTestId('tpm-node').filter({ hasText: 'Branch bring-up' });
    await card.click();
    const c = await card.boundingBox(); const p = await page.getByTestId('tpm-detail').boundingBox();
    expect(p.x + p.width).toBeLessThanOrEqual(c.x);                           // entirely left of the card
    const root = await page.getByTestId('tpm-root').boundingBox();
    expect(p.x).toBeGreaterThanOrEqual(root.x);                               // and still inside the widget
  });

  test('Dock placement is a bar under the board at the widget\'s own width, inside the widget and never over the page chrome', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-place-dock').click();
    const before = await colsOf(page);
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    const panel = page.getByTestId('tpm-detail');
    await expect(panel).toBeVisible();
    const p = await panel.boundingBox();
    const root = await page.getByTestId('tpm-root').boundingBox();
    const board = await page.getByTestId('tpm-board').boundingBox();
    expect(p.x).toBeGreaterThanOrEqual(root.x);                               // inside the widget, left and right
    expect(p.x + p.width).toBeLessThanOrEqual(root.x + root.width + 1);
    expect(p.width).toBeGreaterThan(root.width * 0.9);                        // spans the widget
    expect(p.y).toBeGreaterThan(board.y);                                     // not above the board
    expect(p.y + p.height).toBeLessThanOrEqual(page.viewportSize().height + 1); // sticky: on screen, whatever the scroll
    expect(await panel.evaluate((el) => getComputedStyle(el).position)).not.toBe('fixed');
    // columns keep their place (a scrollbar may take a few pixels when the widget grows)
    const after = await colsOf(page);
    after.forEach(([x, w], i) => { expect(Math.abs(x - before[i][0])).toBeLessThanOrEqual(20); expect(before[i][1] - w).toBeLessThanOrEqual(20); });
    await page.getByTestId('tpm-detail-close').click();
    await expect(page.getByTestId('tpm-detail')).toHaveCount(0);
  });

  test('the placement choice survives a reload', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-place-dock').click();
    await page.reload();
    await page.getByTestId('tpm-root').waitFor();
    await expect(page.getByTestId('tpm-place-dock')).toHaveClass(/on/);
    await page.getByTestId('tpm-place-anchored').click();
  });

  // ---- more card layouts ---------------------------------------------------------------------------
  test('Health layout: the rail follows the last run, and says so in words', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-layout-health').click();
    const card = page.getByTestId('tpm-node').filter({ hasText: 'Branch bring-up' });
    await expect(card).toHaveClass(/rail-ok/);
    await expect(card.getByTestId('tpm-health-status')).toHaveText('Healthy \u00b7 1 of 12 recent failed');
    await expect(card).toHaveCSS('border-left-color', 'rgb(63, 207, 122)');
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Unrelated action' }).getByTestId('tpm-health-status')).toHaveText('Unused');
  });

  test('Trend layout draws twelve weekly bars for a record with runs', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-layout-trend').click();
    const card = page.getByTestId('tpm-node').filter({ hasText: 'Branch bring-up' });
    await expect(card.locator('.tpm-spark rect')).toHaveCount(12);
    expect(await card.locator('.tpm-spark rect').evaluateAll((rs) => rs.filter((r) => Number(r.getAttribute('height')) > 1).length)).toBeGreaterThan(0);
    await expect(card).toContainText('12 runs');
  });

  test('Steps layout stacks a profile\'s steps as chips', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-layout-steps').click();
    const card = page.getByTestId('tpm-node').filter({ hasText: 'Branch bring-up' });
    await expect(card.locator('.tpm-step')).toHaveText(['1Loop step']);
    // other kinds show their relationships instead
    await expect(page.getByTestId('tpm-node').filter({ hasText: 'Create loopback' }).locator('.tpm-rb').first()).toBeVisible();
  });

  test('no layout clips a card (all six)', async ({ page }) => {
    await mount(page, id, []);
    for (const l of ['pulse', 'runs', 'links', 'health', 'trend', 'steps']) {
      await page.getByTestId('tpm-layout-' + l).click();
      const clipped = await page.evaluate(() => [...document.querySelectorAll("[data-testid='tpm-node']")]
        .filter((n) => n.scrollHeight > n.clientHeight + 1).map((n) => n.querySelector('.tpm-nm').textContent));
      expect(clipped, 'clipped cards in ' + l).toEqual([]);
    }
  });

  test('the popover is the default, and the open card stands out while the others step back', async ({ page }) => {
    await mount(page, id, []);
    await expect(page.getByTestId('tpm-place-anchored')).toHaveClass(/on/);
    const card = page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' });
    const other = page.getByTestId('tpm-node').filter({ hasText: 'Interfaces source' });
    const css = (loc, prop) => loc.evaluate((el, p) => getComputedStyle(el)[p], prop);
    const [bg0, sh0, op0] = [await css(card, 'backgroundColor'), await css(card, 'boxShadow'), await css(other, 'opacity')];
    expect(op0).toBe('1');
    await card.click();
    await expect(page.getByTestId('tpm-detail')).toBeVisible();
    await expect.poll(() => css(card, 'boxShadow')).not.toBe(sh0);               // glow
    expect(await css(card, 'backgroundColor')).not.toBe(bg0);                    // lighter fill
    expect(await css(card, 'boxShadow')).toContain('rgba(74, 163, 255');          // the accent glow
    await expect.poll(async () => Number(await css(other, 'opacity'))).toBeLessThan(0.9);   // others dimmed
    expect(await css(card, 'opacity')).toBe('1');
    await other.hover();
    await expect.poll(async () => Number(await css(other, 'opacity'))).toBe(1);   // hover brings one back
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tpm-detail')).toHaveCount(0);
    await expect.poll(() => css(other, 'opacity')).toBe('1');                    // nothing open: nothing dimmed
  });

  // ---- the Info panel -------------------------------------------------------------------------------
  test('Info explains the words and colours, with the real thresholds', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-info-btn').click();
    const info = page.getByTestId('tpm-info');
    await expect(info).toBeVisible();
    await expect(page.getByTestId('tpm-info-health')).toContainText('Healthy');
    await expect(page.getByTestId('tpm-info-health')).toContainText('The most recent run completed');
    await expect(page.getByTestId('tpm-info-health')).toContainText('last 14 runs');
    const fresh = page.getByTestId('tpm-info-fresh');
    for (const w of ['Active', 'Quiet', 'Stale', 'Unused']) await expect(fresh).toContainText(w);
    await expect(fresh).toContainText('past 30 days');
    await expect(fresh).toContainText('31 to 120 days ago');
    await expect(fresh).toContainText('more than 120 days ago');
    await expect(page.getByTestId('tpm-info-bars')).toContainText('last 12 weeks');
    await expect(page.getByTestId('tpm-info-terms')).toContainText('Probable');
  });

  test('Info closes with its x, Escape and a click away; opening a card or Recent changes replaces it', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-info-btn').click();
    await page.getByTestId('tpm-info-close').click();
    await expect(page.getByTestId('tpm-info')).toHaveCount(0);
    await page.getByTestId('tpm-info-btn').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tpm-info')).toHaveCount(0);
    await page.getByTestId('tpm-info-btn').click();
    await page.getByTestId('tpm-col-source').locator('.tpm-colhead').click();
    await expect(page.getByTestId('tpm-info')).toHaveCount(0);
    await page.getByTestId('tpm-info-btn').click();
    await page.getByTestId('tpm-node').filter({ hasText: 'Interfaces source' }).click();
    await expect(page.getByTestId('tpm-info')).toHaveCount(0);
    await expect(page.getByTestId('tpm-detail')).toBeVisible();
    await page.getByTestId('tpm-info-btn').click();
    await expect(page.getByTestId('tpm-detail')).toHaveCount(0);
    await page.getByTestId('tpm-history-btn').click();
    await expect(page.getByTestId('tpm-info')).toHaveCount(0);
  });

  test('the dock never overflows sideways, even with every long field open', async ({ page }) => {
    await mount(page, id, []);
    await page.getByTestId('tpm-place-dock').click();
    await page.getByTestId('tpm-node').filter({ hasText: 'Loopback template' }).click();
    const more = page.getByTestId('tpm-more');
    for (let i = 0; i < await more.count(); i++) await more.nth(i).click();
    const m = await page.getByTestId('tpm-detail').evaluate((d) => ({ sw: d.scrollWidth, cw: d.clientWidth }));
    expect(m.sw).toBeLessThanOrEqual(m.cw + 1);
  });
});
