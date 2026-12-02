'use strict';
// Live tier for multiModuleCount: the real widget in the harness, counting on a
// real box through the proxy. Gated on E2E_LIVE=1 (the file name contains "live",
// so the mock gate skips it). The expected numbers come from an independent
// count made with pyfsr (a group-by on the status, summed in Python), handed in
// as a JSON file: MMC_TRUTH_FILE=<path>. Run with:
//
//   E2E_LIVE=1 FSR_ENV_FILE=<env file> MMC_TRUTH_FILE=<json> \
//     make test-e2e-spec SPEC="tests/e2e/multiModuleCount.live.spec.js"
//
// The truth file is {host, alerts:{not_closed, not_closed_or_investigating},
// incidents:{not_closed}, expected_total, expected_total_ex_investigating}.

const fs = require('fs');
const { test, expect } = require('@playwright/test');
const { waitForRender } = require('./_render');

const HARNESS = `http://localhost:${Number(process.env.E2E_BASE_PORT) || 14401}`;
const TRUTH = process.env.MMC_TRUTH_FILE ? JSON.parse(fs.readFileSync(process.env.MMC_TRUTH_FILE, 'utf8')) : null;

test.skip(!process.env.E2E_LIVE || !TRUTH, 'needs E2E_LIVE=1 and MMC_TRUTH_FILE');
test.describe.configure({ mode: 'serial' });

async function mount(page, id, config) {
  await page.addInitScript(([wid, cfg]) => {
    localStorage.setItem('harness.widget', wid);
    localStorage.setItem('harness.ctx', 'dashboard');
    localStorage.setItem('harness:config:' + wid, JSON.stringify(cfg));
  }, [id, config]);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await waitForRender(page, { timeout: 30000 });
}

const ALERTS = { module: 'alerts', label: 'Alerts', statusField: 'status', excluded: ['Closed'] };
const INCIDENTS = { module: 'incidents', label: 'Incidents', statusField: 'status', excluded: ['Closed'] };

async function rows(page) {
  const names = await page.getByTestId('multi-module-count-row-name').allInnerTexts();
  const counts = await page.getByTestId('multi-module-count-row-count').allInnerTexts();
  return Object.fromEntries(names.map((n, i) => [n, counts[i]]));
}

test.describe('multiModuleCount (live)', () => {
  let id;
  test.beforeAll(async ({ request }) => {
    const info = await (await request.get(`${HARNESS}/_fsr/info`)).json();
    const host = String(info.proxyHost || '').replace(/:\d+$/, '');
    // Refuse to count on any box other than the one the truth was computed on.
    expect(host).toBe(TRUTH.host);
    const data = await (await request.get(`${HARNESS}/_fsr/widgets`)).json();
    id = data.widgets.find((x) => x.name === 'multiModuleCount').id;
  });

  test('combined number and each module match the independent count', async ({ page }, testInfo) => {
    test.setTimeout(40000);
    await mount(page, id, { title: 'Open work', modules: [ALERTS, INCIDENTS] });
    await expect(page.getByTestId('multi-module-count-total')).toHaveText(String(TRUTH.expected_total));
    expect(await rows(page)).toEqual({
      Alerts: String(TRUTH.alerts.not_closed),
      Incidents: String(TRUTH.incidents.not_closed),
    });
    await expect(page.getByTestId('multi-module-count-note')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('live-default.png') });
    await page.getByTestId('multi-module-count-root').screenshot({ path: testInfo.outputPath('live-default-widget.png') });
  });

  test('changing the exclusion moves the number as expected', async ({ page }, testInfo) => {
    test.setTimeout(40000);
    await mount(page, id, {
      modules: [{ ...ALERTS, excluded: ['Closed', 'Investigating'] }, INCIDENTS],
    });
    await expect(page.getByTestId('multi-module-count-total')).toHaveText(String(TRUTH.expected_total_ex_investigating));
    expect((await rows(page)).Alerts).toBe(String(TRUTH.alerts.not_closed_or_investigating));
    expect(TRUTH.expected_total_ex_investigating).toBeLessThan(TRUTH.expected_total);
    await page.getByTestId('multi-module-count-root').screenshot({ path: testInfo.outputPath('live-excluded.png') });
  });

  test('a module the box does not have is failed and the total is partial', async ({ page }, testInfo) => {
    test.setTimeout(40000);
    await mount(page, id, { modules: [ALERTS, { module: 'phishing_alerts', label: 'Phishing Alerts' }] });
    await expect(page.getByTestId('multi-module-count-total')).toHaveText(String(TRUTH.alerts.not_closed));
    await expect(page.getByTestId('multi-module-count-note')).toHaveText('Partial total: 1 of 2 modules could not be counted.');
    const r = await rows(page);
    expect(r.Alerts).toBe(String(TRUTH.alerts.not_closed));
    expect(r['Phishing Alerts']).toMatch(/No access to this module/);
    await page.getByTestId('multi-module-count-root').screenshot({ path: testInfo.outputPath('live-partial.png') });
  });
});
