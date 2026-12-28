'use strict';
// LIVE e2e for the ZTPF Template Map: the real widget against the real ZTPF
// records on the box the harness proxies to. Nothing is mocked.
//   E2E_LIVE=1 make test-e2e-spec SPEC=tests/e2e/ztpTemplateMap.live.spec.js
//
// Reads grade the board against the box's own API. The two drag actions write,
// so they run on throwaway records this spec creates (tagged tpm-e2e) and
// deletes in afterAll; no existing record is changed.
const { test, expect } = require('@playwright/test');
const { waitForRender } = require('./_render');

const HARNESS = `http://localhost:${Number(process.env.E2E_BASE_PORT) || 14401}`;
const TAG = 'tpm-e2e';
const MODS = {
  source: 'ztpf_metadata_sources', template: 'ztpf_templates',
  action: 'ztpf_automation_actions', profile: 'ztpf_automation_profiles',
};
const created = [];   // IRIs to delete

async function resolveId(request) {
  const data = await (await request.get(`${HARNESS}/_fsr/widgets`)).json();
  const w = (data.widgets || []).find((x) => x.name === 'ztpTemplateMap');
  if (!w) throw new Error('ztpTemplateMap not discovered by the harness');
  return w.id;
}
async function total(request, mod) {
  const r = await (await request.get(`${HARNESS}/api/3/${mod}?$limit=1`)).json();
  return r['hydra:totalItems'];
}
async function create(request, mod, body) {
  const resp = await request.post(`${HARNESS}/api/3/${mod}`, { data: Object.assign({ recordTags: [TAG] }, body) });
  expect(resp.status(), `create ${mod}: ${await resp.text()}`).toBeLessThan(300);
  const rec = await resp.json();
  created.push(rec['@id']);
  return rec;
}
// A new action needs a category and type; borrow the IRIs off a real one.
async function actionBody(request, name) {
  const real = (await (await request.get(`${HARNESS}/api/3/ztpf_automation_actions?$limit=1`)).json())['hydra:member'][0];
  return { name, script: 'x', category: real.category['@id'], type: real.type['@id'] };
}
async function mount(page, id) {
  await page.addInitScript((widgetId) => {
    localStorage.setItem('harness.widget', widgetId);
    localStorage.setItem('harness.ctx', 'dashboard');
    localStorage.setItem('harness:config:' + widgetId, JSON.stringify({ title: 'ZTPF Template Map' }));
  }, id);
  await page.setViewportSize({ width: 1700, height: 1000 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await waitForRender(page);
  await expect(page.getByTestId('tpm-board')).toBeVisible({ timeout: 30000 });
}
const node = (page, name) => page.getByTestId('tpm-node').filter({ has: page.locator('.tpm-nm', { hasText: new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') }) });

test.describe('ztpTemplateMap live', () => {
  // A healthy test here takes under 20s; a broken one should say so in 40s, not sit out the 90s default.
  test.beforeEach(() => { test.setTimeout(40000); });
  test.skip(!process.env.E2E_LIVE, 'needs E2E_LIVE=1 (a real box)');
  let id;
  test.beforeAll(async ({ request }) => { id = await resolveId(request); });
  test.afterAll(async ({ request }) => {
    for (const iri of created.reverse()) { await request.delete(`${HARNESS}${iri}`).catch(() => {}); }
  });

  test('every record on the box is on the board, with links and a usage figure', async ({ page, request }) => {
    await mount(page, id);
    for (const kind of Object.keys(MODS)) {
      const want = await total(request, MODS[kind]);
      await expect(page.getByTestId(`tpm-col-${kind}`).getByTestId('tpm-node')).toHaveCount(want);
    }
    expect(await page.getByTestId('tpm-links').locator('path').count()).toBeGreaterThan(10);
    // The box's own aggregate says how many steps the busiest action ran.
    const agg = await (await request.post(`${HARNESS}/api/query/ztpf_device_automation_steps?$limit=5000`, { data: {
      sort: [], limit: 5000, logic: 'AND', filters: [], aggregates: [
        { operator: 'groupby', field: 'ztpfAutomationActions.uuid', alias: 'action' },
        { operator: 'count', field: '*', alias: 'n' }] } })).json();
    const top = agg['hydra:member'].filter((r) => r.action).sort((a, b) => b.n - a.n)[0];
    const rec = await (await request.get(`${HARNESS}/api/3/ztpf_automation_actions/${top.action}`)).json();
    await node(page, rec.name).first().click();
    await expect(page.getByTestId('tpm-usage')).toContainText(`Used by ${top.n} device step`);
    await expect(page.getByTestId('tpm-usage')).toContainText('First used 20');
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-board.png', fullPage: true });
  });

  test('details show the real script payload of a template', async ({ page, request }) => {
    await mount(page, id);
    const tpl = (await (await request.get(`${HARNESS}/api/3/ztpf_templates?$limit=50`)).json())['hydra:member']
      .find((t) => t.script && t.script.trim());
    await node(page, tpl.name).first().click();
    await expect(page.getByTestId('tpm-detail-name')).toHaveText(tpl.name);
    const first = tpl.script.trim().split('\n')[0].trim();
    await expect(page.getByTestId('tpm-detail')).toContainText(first.slice(0, 40));
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-detail.png', fullPage: true });
  });

  test('focus on an action shows exactly its related records', async ({ page, request }) => {
    await mount(page, id);
    const acts = (await (await request.post(`${HARNESS}/api/query/ztpf_automation_actions?$limit=200`, { data: { logic: 'AND', filters: [], sort: [], limit: 200,
      __selectFields: ['name', 'uuid', 'ztpfMetadataSources', 'ztpfTemplates'] } })).json())['hydra:member'];
    const act = acts.find((a) => Array.isArray(a.ztpfMetadataSources) && a.ztpfMetadataSources.length > 1);
    const steps = (await (await request.get(`${HARNESS}/api/3/ztpf_automation_profile_steps?$limit=500`)).json())['hydra:member'];
    const profiles = new Set(steps.filter((s) => s.ztpfAutomationActions && s.ztpfAutomationActions['@id'] === act['@id'] && s.ztpfAutomationProfiles)
      .map((s) => s.ztpfAutomationProfiles['@id']));
    const tpls = [].concat(act.ztpfTemplates || []).map((t) => t['@id']);
    // a source/template can also name the action from its side, so count the board's own answer as a floor
    await node(page, act.name).first().getByTestId('tpm-focus-btn').click();
    await expect(page.getByTestId('tpm-focus-name')).toHaveText(act.name);
    expect(await page.getByTestId('tpm-col-source').getByTestId('tpm-node').count()).toBeGreaterThanOrEqual(act.ztpfMetadataSources.length);
    await expect(page.getByTestId('tpm-col-profile').getByTestId('tpm-node')).toHaveCount(profiles.size);
    expect(await page.getByTestId('tpm-col-template').getByTestId('tpm-node').count()).toBeGreaterThanOrEqual(tpls.length);
    await expect(page.getByTestId('tpm-col-action').getByTestId('tpm-node')).toHaveCount(1);
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-focus.png', fullPage: true });
    await page.getByTestId('tpm-clear-focus').click();
    await expect(page.getByTestId('tpm-focusbar')).toHaveCount(0);
  });

  test('filter and kind chips work on the real board', async ({ page, request }) => {
    await mount(page, id);
    const profiles = (await (await request.get(`${HARNESS}/api/3/ztpf_automation_profiles?$limit=200`)).json())['hydra:member'];
    const word = profiles[0].name.split(/\s+/)[0].toLowerCase();
    const hit = (r) => String(r.name).toLowerCase().includes(word) || (r.recordTags || []).join(' ').toLowerCase().includes(word);
    await page.getByTestId('tpm-search').fill(word);
    await expect(page.getByTestId('tpm-col-profile').getByTestId('tpm-node')).toHaveCount(profiles.filter(hit).length);
    expect(profiles.filter(hit).length).toBeGreaterThan(0);
    expect(profiles.filter((p2) => !hit(p2)).length).toBeGreaterThan(0); // the filter really removed something
    await page.getByTestId('tpm-search').fill('');
    await page.getByTestId('tpm-kind-profile').click();
    await expect(page.getByTestId('tpm-col-profile').getByTestId('tpm-node')).toHaveCount(0);
  });

  test('dragging a data source onto a template adds the link on the box', async ({ page, request }) => {
    const src = await create(request, MODS.source, { name: 'TPM E2E source', datakey: 'tpm_e2e', script: 'step_data: {}' });
    const tpl = await create(request, MODS.template, { name: 'TPM E2E template', script: 'x' });
    await mount(page, id);
    await page.getByTestId('tpm-search').fill('TPM E2E');   // both ends on screen: no scrolling mid-drag
    await node(page, 'TPM E2E source').dragTo(node(page, 'TPM E2E template'), { timeout: 15000 });
    await expect(page.getByTestId('tpm-confirm-title')).toHaveText('Link TPM E2E source to TPM E2E template?');
    await page.getByTestId('tpm-confirm-yes').click();
    await expect(page.getByTestId('tpm-notice')).toContainText('Linked data source TPM E2E source to TPM E2E template');
    const back = await (await request.get(`${HARNESS}${tpl['@id']}?$relationships=true`)).json();
    expect((back.ztpfMetadataSources || []).map((s) => s['@id'])).toEqual([src['@id']]);
    // (a second drop onto an already-linked record is refused: covered by the mock spec and the unit tests)
    // and the source can be dropped on an action as well
    const act = await create(request, MODS.action, await actionBody(request, 'TPM E2E action'));
    await page.getByTestId('tpm-reload').click();
    await expect(node(page, 'TPM E2E action')).toHaveCount(1);
    await node(page, 'TPM E2E source').dragTo(node(page, 'TPM E2E action'), { timeout: 15000 });
    await page.getByTestId('tpm-confirm-yes').click();
    await expect(page.getByTestId('tpm-notice')).toContainText('Linked data source TPM E2E source to TPM E2E action');
    const back2 = await (await request.get(`${HARNESS}${act['@id']}?$relationships=true`)).json();
    expect((back2.ztpfMetadataSources || []).map((s) => s['@id'])).toEqual([src['@id']]);
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-linked.png', fullPage: true });
  });

  test('dragging an action onto a profile starts the real add-step playbook', async ({ page, request }) => {
    const act = await create(request, MODS.action, await actionBody(request, 'TPM E2E action 2'));
    const prof = await create(request, MODS.profile, { name: 'TPM E2E profile', description: 'tpm e2e' });
    await mount(page, id);
    const trig = page.waitForResponse((r) => /\/api\/triggers\/1\/action\//.test(r.url()) && r.request().method() === 'POST');
    await node(page, 'TPM E2E action 2').dragTo(node(page, 'TPM E2E profile'));
    await page.getByTestId('tpm-confirm-yes').click();
    const resp = await trig;
    expect(resp.status()).toBeLessThan(300);
    expect(resp.request().postDataJSON().records).toEqual([prof['@id']]);
    await expect(page.getByTestId('tpm-notice')).toContainText('TPM E2E action 2');
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-addstep.png', fullPage: true });
    void act;
  });

  test('an action lists the devices it really ran on: the count matches the box', async ({ page, request }) => {
    // ground truth: distinct (run group, device) pairs per action, straight from the box's own aggregate
    const agg = await (await request.post(`${HARNESS}/api/query/ztpf_device_automation_steps?$limit=5000`, { data: {
      sort: [], limit: 5000, logic: 'AND', filters: [], aggregates: [
        { operator: 'groupby', field: 'ztpfRunGroups.name', alias: 'grp' },
        { operator: 'groupby', field: 'ztpfDevices.name', alias: 'dev' },
        { operator: 'groupby', field: 'ztpfAutomationActions.uuid', alias: 'action' }] } })).json();
    const per = {};
    for (const r of agg['hydra:member']) { if (r.action && r.grp && r.dev) (per[r.action] = per[r.action] || new Set()).add(r.grp + '|' + r.dev); }
    const [uuid, runs] = Object.entries(per).sort((a, b) => b[1].size - a[1].size)[0];
    const rec = await (await request.get(`${HARNESS}/api/3/ztpf_automation_actions/${uuid}`)).json();
    await mount(page, id);
    await node(page, rec.name).first().click();
    await expect(page.getByTestId('tpm-runs-more')).toHaveText(runs.size > 8 ? `Show all ${runs.size}` : /.*/);
    await page.getByTestId('tpm-runs-more').click();
    await expect(page.getByTestId('tpm-run')).toHaveCount(runs.size);
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-runs.png', fullPage: true });
  });

  test('a profile that really ran shows its devices, and its card says how many', async ({ page, request }) => {
    await mount(page, id);
    const card = page.getByTestId('tpm-node').filter({ has: page.getByTestId('tpm-card-runs') }).first();
    await expect(card).toBeVisible();
    await expect(card.getByTestId('tpm-card-runs')).toHaveText(/\d+ runs? on \d+ devices?/);
    await card.click();
    expect(await page.getByTestId('tpm-run').count()).toBeGreaterThan(0);
    await expect(page.getByTestId('tpm-runs-note')).toContainText('Matched by step list');
    // every device it lists is a real device on the box
    const devs = (await (await request.get(`${HARNESS}/api/3/ztpf_devices?$limit=500`)).json())['hydra:member'].map((d) => d.name);
    for (const name of await page.getByTestId('tpm-run').locator('.tpm-rdev').allTextContents()) expect(devs).toContain(name);
  });

  test('Recent changes reads the real audit log, and undoing a real link removes it from the box', async ({ page, request }) => {
    // names unique to this run: the audit log keeps rows from earlier runs, whose records are long deleted
    const U = Date.now().toString(36);
    const SRC = `TPM E2E undo source ${U}`, TPL = `TPM E2E undo template ${U}`;
    const src = await create(request, MODS.source, { name: SRC, datakey: 'tpm_undo', script: 'step_data: {}' });
    const tpl = await create(request, MODS.template, { name: TPL, script: 'x' });
    // an unrelated link someone else made on the same template: undo must leave it alone
    const keep = await create(request, MODS.source, { name: 'TPM E2E keep source', datakey: 'tpm_keep', script: 'step_data: {}' });
    const put = await request.put(`${HARNESS}${tpl['@id']}`, { data: { ztpfMetadataSources: [keep['@id'], src['@id']] } });
    expect(put.status()).toBeLessThan(300);
    await mount(page, id);
    const row = page.getByTestId('tpm-history-item').filter({ hasText: `Linked data source ${SRC} to template ${TPL}` });
    // The audit log lags the write by a moment. The button toggles, so each attempt opens the panel,
    // looks for the row, and closes it again if it is not there yet (the next open re-reads the log).
    await expect(async () => {
      await page.getByTestId('tpm-history-btn').click();
      try {
        await expect(row).toHaveCount(1, { timeout: 6000 });
      } catch (e) {
        await page.getByTestId('tpm-history-close').click();
        throw e;
      }
    }).toPass({ timeout: 70000, intervals: [1000, 3000] });
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-history.png', fullPage: true });
    await row.getByTestId('tpm-undo').click();
    await expect(page.getByTestId('tpm-confirm-title')).toHaveText(`Remove ${SRC} from ${TPL}?`);
    await page.getByTestId('tpm-confirm-yes').click();
    await expect(page.getByTestId('tpm-notice')).toContainText(`Unlinked ${SRC} from ${TPL}.`);
    const back = await (await request.get(`${HARNESS}${tpl['@id']}?$relationships=true`)).json();
    expect((back.ztpfMetadataSources || []).map((x) => x['@id'])).toEqual([keep['@id']]);   // only that source went
  });

  test('each layout renders the real board without a card overflowing, and is screenshotted', async ({ page }) => {
    await mount(page, id);
    for (const l of ['pulse', 'runs', 'links', 'health', 'trend', 'steps']) {
      await page.getByTestId('tpm-layout-' + l).click();
      await expect(page.getByTestId('tpm-layout-' + l)).toHaveClass(/on/);
      const overflowing = await page.evaluate(() => [...document.querySelectorAll("[data-testid='tpm-node']")]
        .filter((n) => n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1).map((n) => n.querySelector('.tpm-nm').textContent));
      expect(overflowing, `cards wider than their box in ${l}`).toEqual([]);
      await page.screenshot({ path: `test-results/ztpTemplateMap-live-layout-${l}.png`, fullPage: true });
    }
  });

  test('real runs the exact match missed are attributed as probable, and marked', async ({ page }) => {
    await mount(page, id);
    const marked = page.getByTestId('tpm-card-probable');
    await expect(marked.first()).toBeVisible();
    await marked.first().locator('xpath=ancestor::*[@data-testid="tpm-node"]').click();
    await expect(page.getByTestId('tpm-run-probable').first()).toBeVisible();
    await expect(page.getByTestId('tpm-runs-note')).toContainText('probable, marked ~');
  });

  test('each placement of the detail card, on the real board, screenshotted and inside the page', async ({ page }) => {
    await mount(page, id);
    await page.getByTestId('tpm-layout-health').click();
    for (const pl of ['anchored', 'dock']) {
      await page.getByTestId('tpm-place-' + pl).click();
      const card = page.getByTestId('tpm-col-action').getByTestId('tpm-node').nth(3);
      await card.scrollIntoViewIfNeeded();
      await card.click();
      const panel = page.getByTestId('tpm-detail');
      await expect(panel).toBeVisible();
      const b = await panel.boundingBox(); const vp = page.viewportSize();
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(vp.width + 1);
      const rootBox = await page.getByTestId('tpm-root').boundingBox();
      if (pl === 'dock') {
        expect(b.x).toBeGreaterThanOrEqual(rootBox.x);                         // inside the widget, not the window
        expect(b.x + b.width).toBeLessThanOrEqual(rootBox.x + rootBox.width + 1);
      }
      await page.screenshot({ path: `test-results/ztpTemplateMap-live-place-${pl}.png` });
      await page.getByTestId('tpm-detail-close').click();
    }
    await page.getByTestId('tpm-place-anchored').click();
  });

  test('dock with every long field expanded stays inside the widget and the page', async ({ page }) => {
    await mount(page, id);
    await page.getByTestId('tpm-place-dock').click();
    const tpl = page.getByTestId('tpm-col-template').getByTestId('tpm-node').filter({ hasText: 'Create Next Test Loopback Interface' });
    await tpl.click();
    await expect(page.getByTestId('tpm-detail')).toBeVisible();
    await expect(page.getByTestId('tpm-field').first()).toBeVisible();
    const more = page.getByTestId('tpm-more');
    for (let i = 0; i < await more.count(); i++) await more.nth(i).click();
    const m = await page.evaluate(() => {
      const r = document.querySelector("[data-testid='tpm-root']").getBoundingClientRect();
      const d = document.querySelector("[data-testid='tpm-detail']");
      const b = d.getBoundingClientRect();
      return { vw: document.documentElement.clientWidth, docW: document.documentElement.scrollWidth,
               root: [Math.round(r.left), Math.round(r.right)], panel: [Math.round(b.left), Math.round(b.right), Math.round(b.height)],
               panelScrollW: d.scrollWidth, panelClientW: d.clientWidth };
    });
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-dock-expanded.png' });
    expect(m.docW).toBeLessThanOrEqual(m.vw + 1);                                // the page does not scroll sideways
    expect(m.panel[1]).toBeLessThanOrEqual(m.root[1] + 1);                       // the bar stays inside the widget
    expect(m.panelScrollW).toBeLessThanOrEqual(m.panelClientW + 1);              // and does not overflow itself sideways
  });

  test('Info panel on the real board, screenshotted', async ({ page }) => {
    await mount(page, id);
    await page.getByTestId('tpm-layout-health').click();
    await page.getByTestId('tpm-info-btn').click();
    await expect(page.getByTestId('tpm-info')).toBeVisible();
    await page.screenshot({ path: 'test-results/ztpTemplateMap-live-info.png' });
    await page.getByTestId('tpm-info-close').click();
  });
});
