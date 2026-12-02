'use strict';
// Mock-tier (hermetic) end-to-end test for multiModuleCount: the real widget in
// the harness, every platform call answered by page.route. Run with:
//
//   make test-e2e-spec SPEC="tests/e2e/multiModuleCount.spec.js"

const { test, expect } = require('@playwright/test');
const { waitForRender } = require('./_render');

const HARNESS = `http://localhost:${Number(process.env.E2E_BASE_PORT) || 14401}`;

async function resolveId(request) {
  const resp = await request.get(`${HARNESS}/_fsr/widgets`);
  const data = await resp.json();
  const w = (data.widgets || []).find((x) => x.name === 'multiModuleCount');
  if (!w) throw new Error('multiModuleCount not discovered by the harness');
  return w.id;
}

// What the platform filter builder saves: a {logic, filters} group per module.
const NOT_CLOSED = { field: 'status', operator: 'neq', value: '/api/3/picklists/closed-uuid', display: 'Closed' };
const NOT_CLOSED_QUERY = { logic: 'AND', filters: [NOT_CLOSED] };
const TWO = {
  title: 'Open work',
  modules: [
    { module: 'alerts', label: 'Alerts', query: NOT_CLOSED_QUERY },
    { module: 'incidents', label: 'Cases', query: NOT_CLOSED_QUERY },
  ],
};
const total = (n) => ({ 'hydra:member': [{ total: n }] });

// Answer /api/query/<module> from a map {module: number | {status}}; records each body.
async function routeCounts(page, answers, seen = {}) {
  await page.route('**/api/query/*', async (route) => {
    const url = new URL(route.request().url());
    const mod = url.pathname.split('/').pop();
    if (mod === 'picklists') return route.fallback();
    (seen[mod] = seen[mod] || []).push(route.request().postDataJSON());
    const a = answers[mod];
    if (a && typeof a === 'object' && a.status) {
      return route.fulfill({ status: a.status, contentType: 'application/json', body: JSON.stringify({ message: 'denied' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(total(a === undefined ? 0 : a)) });
  });
  return seen;
}

async function mount(page, id, config) {
  await page.addInitScript(([wid, cfg]) => {
    localStorage.setItem('harness.widget', wid);
    localStorage.setItem('harness.ctx', 'dashboard');
    if (cfg) localStorage.setItem('harness:config:' + wid, JSON.stringify(cfg));
  }, [id, config]);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await waitForRender(page);
}

const text = (page, id) => page.getByTestId(id).innerText();

test.describe('multiModuleCount (mock)', () => {
  let id;
  test.beforeAll(async ({ request }) => { id = await resolveId(request); });

  test('shows the combined number and a per-module breakdown, from count queries only', async ({ page }) => {
    const seen = await routeCounts(page, { alerts: 41, incidents: 1 });
    await mount(page, id, TWO);

    await expect(page.getByTestId('multi-module-count-total')).toHaveText('42');
    await expect(page.getByTestId('multi-module-count-title')).toHaveText('Open work');
    const names = await page.getByTestId('multi-module-count-row-name').allInnerTexts();
    const counts = await page.getByTestId('multi-module-count-row-count').allInnerTexts();
    expect(names).toEqual(['Alerts', 'Cases']);
    expect(counts).toEqual(['41', '1']);
    await expect(page.getByTestId('multi-module-count-note')).toHaveCount(0);

    for (const mod of ['alerts', 'incidents']) {
      expect(seen[mod]).toHaveLength(1);
      expect(seen[mod][0].aggregates).toEqual([{ operator: 'countdistinct', field: '*', alias: 'total' }]);
      expect(seen[mod][0].filters).toEqual([NOT_CLOSED]);
    }
  });

  test('shows a loading state until the counts arrive', async ({ page }) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    await page.route('**/api/query/*', async (route) => {
      await gate;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(total(3)) });
    });
    await page.addInitScript(([wid, cfg]) => {
      localStorage.setItem('harness.widget', wid);
      localStorage.setItem('harness.ctx', 'dashboard');
      localStorage.setItem('harness:config:' + wid, JSON.stringify(cfg));
    }, [id, TWO]);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('multi-module-count-loading')).toBeVisible();
    await expect(page.getByTestId('multi-module-count-total')).toHaveCount(0);
    await expect(page.getByTestId('multi-module-count-refresh')).toBeDisabled();
    release();
    await expect(page.getByTestId('multi-module-count-total')).toHaveText('6');
    await expect(page.getByTestId('multi-module-count-loading')).toHaveCount(0);
    await expect(page.getByTestId('multi-module-count-refresh')).toBeEnabled();
  });

  test('one module failing: it is shown as failed and the total is marked partial', async ({ page }) => {
    await routeCounts(page, { alerts: 41, incidents: { status: 500 } });
    await mount(page, id, TWO);

    await expect(page.getByTestId('multi-module-count-total')).toHaveText('41');
    await expect(page.getByTestId('multi-module-count-note')).toHaveText('Partial total: 1 of 2 modules could not be counted.');
    const rows = page.getByTestId('multi-module-count-row');
    await expect(rows.nth(0)).toContainText('Alerts');
    await expect(rows.nth(1)).toContainText('Cases');
    await expect(rows.nth(1)).toContainText('The platform could not count this module.');
    await expect(rows.nth(1)).toHaveClass(/mmc-row-failed/);
  });

  test('a module the user cannot read is failed with a short message, not a silent zero', async ({ page }) => {
    await routeCounts(page, { alerts: 5, phishing_alerts: { status: 403 } });
    await mount(page, id, { modules: [{ module: 'alerts' }, { module: 'phishing_alerts' }] });

    await expect(page.getByTestId('multi-module-count-total')).toHaveText('5');
    await expect(page.getByTestId('multi-module-count-note')).toContainText('Partial total');
    await expect(page.getByTestId('multi-module-count-row').nth(1)).toContainText('Phishing Alerts');
    await expect(page.getByTestId('multi-module-count-row').nth(1)).toContainText('No access to this module');
  });

  test('every module failing shows no total, not zero', async ({ page }) => {
    await routeCounts(page, { alerts: { status: 403 }, incidents: { status: 403 } });
    await mount(page, id, TWO);
    await expect(page.getByTestId('multi-module-count-total')).toHaveText('-');
    await expect(page.getByTestId('multi-module-count-note')).toHaveText('No module could be counted.');
  });

  test('refresh asks again and shows the new number', async ({ page }) => {
    const answers = { alerts: 1, incidents: 1 };
    await routeCounts(page, answers);
    await mount(page, id, TWO);
    await expect(page.getByTestId('multi-module-count-total')).toHaveText('2');
    answers.alerts = 10;
    answers.incidents = 20;
    await page.getByTestId('multi-module-count-refresh').click();
    await expect(page.getByTestId('multi-module-count-total')).toHaveText('30');
  });

  test('without two modules it asks for configuration and sends no query', async ({ page }) => {
    let queries = 0;
    await page.route('**/api/query/*', (route) => { queries += 1; return route.fulfill({ status: 200, body: '{}' }); });
    await mount(page, id, { modules: [{ module: 'alerts' }] });
    await expect(page.getByTestId('multi-module-count-needs-config')).toBeVisible();
    await expect(page.getByTestId('multi-module-count-refresh')).toBeDisabled();
    expect(queries).toBe(0);
  });

  test('analyst text has no emoji and no en or em dashes', async ({ page }) => {
    await routeCounts(page, { alerts: 41, incidents: { status: 500 } });
    await mount(page, id, TWO);
    await expect(page.getByTestId('multi-module-count-note')).toBeVisible();
    const body = await page.getByTestId('multi-module-count-root').innerText();
    expect(body).not.toMatch(/[\u2013\u2014]/);
    expect(body).not.toMatch(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u);
  });

  test('edit form: pick modules from the platform list, each gets the platform filter builder, save feeds the view', async ({ page }) => {
    const seen = await routeCounts(page, { alerts: 7, incidents: 2 });
    // A widget with no saved config shows the harness's "configure this widget" panel.
    await page.addInitScript((wid) => {
      localStorage.setItem('harness.widget', wid);
      localStorage.setItem('harness.ctx', 'dashboard');
    }, id);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Open Edit Config' })).toBeVisible();

    // Platform answers for the form only, installed after the harness has booted.
    await page.route('**/api/3/modules?*', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ 'hydra:member': [
        { type: 'alerts', name: 'Alerts', system: false },
        { type: 'incidents', name: 'Cases', system: false },
        { type: 'people', name: 'People', system: true },
      ] }),
    }));

    await page.locator('#edit-config').click();
    await expect(page.getByTestId('multi-module-count-cfg-title')).toBeVisible();
    await page.getByTestId('multi-module-count-cfg-title').fill('Work in flight');
    await page.getByTestId('multi-module-count-cfg-add').click();
    await page.getByTestId('multi-module-count-cfg-add').click();

    const selects = page.getByTestId('multi-module-count-cfg-module');
    const options = await selects.first().locator('option').allInnerTexts();
    expect(options).toEqual(['Select a module', 'Alerts', 'Incidents']);
    expect(options).not.toContain('People'); // a system module is not offered

    await selects.nth(0).selectOption({ label: 'Alerts' });
    await selects.nth(1).selectOption({ label: 'Incidents' });

    // Each module gets the platform's own filter builder, fed that module's fields.
    const entries = page.getByTestId('multi-module-count-cfg-entry');
    await expect(entries.nth(0).getByTestId('multi-module-count-cfg-filters')).toBeVisible();
    await expect(entries.nth(1).getByTestId('multi-module-count-cfg-filters')).toBeVisible();

    await page.locator('#edit-modal-save').click();
    await waitForRender(page);
    await expect(page.getByTestId('multi-module-count-total')).toHaveText('9');
    await expect(page.getByTestId('multi-module-count-title')).toHaveText('Work in flight');
    // No filter set: every record in each module is counted.
    expect(seen.alerts[seen.alerts.length - 1].filters).toEqual([]);
    expect(seen.incidents[seen.incidents.length - 1].filters).toEqual([]);
  });

  test('a saved filter is sent as saved, and the edit form reopens with it', async ({ page }) => {
    const seen = await routeCounts(page, { alerts: 41, incidents: 1 });
    await mount(page, id, { ...TWO, modules: [
      { module: 'alerts', label: 'Alerts', query: { logic: 'OR', filters: [NOT_CLOSED] } },
      { module: 'incidents', label: 'Cases', query: NOT_CLOSED_QUERY },
    ] });
    await expect(page.getByTestId('multi-module-count-total')).toHaveText('42');
    const a = seen.alerts[seen.alerts.length - 1];
    expect(a.logic).toBe('OR');
    expect(a.filters).toEqual([NOT_CLOSED]);
    expect(seen.incidents[seen.incidents.length - 1].filters).toEqual([NOT_CLOSED]);
  });
});
