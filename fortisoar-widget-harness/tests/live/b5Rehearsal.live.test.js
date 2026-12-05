"use strict";
// LIVE slide-14 rehearsal (roadmap S5/B5): four chat beats on one demo alert, then
// Confirm on the staged containment card. Run via `make test-b5-rehearsal`.
// It EXECUTES the containment action the last beat stages; undo it afterwards.
// Needs B5_RECORD (alert uuid) and B5_OUT (output dir); records no box details.
const fs = require("fs");
const path = require("path");
const { openWidgetDrawer } = require("../../lib/liveUiDriver");
const OUT = process.env.B5_OUT;
const RECORD = process.env.B5_RECORD;
const BEATS = [
  ["beat1-what-happened", "What happened here and how bad is it?"],
  ["beat2-intel", "Check threat intelligence on the indicators linked to this alert."],
  ["beat3-spread", "How far did this spread? Look for related activity."],
  ["beat4-contain", "Isolate that host."],
];
jest.setTimeout(1800000);
const d = process.env.E2E_LIVE === "1" && RECORD && OUT ? test : test.skip;
d("B5 rehearsal", async () => {
  const log = [];
  const s = await openWidgetDrawer({ module: "alerts", recordUuid: RECORD, headless: true, capture: true, reuse: false });
  expect(s.composerOpen).toBe(true);
  const text = () => s.page.evaluate(() => (document.querySelector("#custom-modal") || document.body).innerText);
  const save = () => fs.writeFileSync(path.join(OUT, "rehearsal-log.json"), JSON.stringify(log, null, 1));
  for (const [name, msg] of BEATS) {
    const t0 = Date.now();
    const res = await s.sendChat(msg, { timeoutMs: 600000 });
    const secs = Math.round((Date.now() - t0) / 1000);
    await s.screenshot(path.join(OUT, name + ".png"), false);
    fs.writeFileSync(path.join(OUT, name + ".txt"), await text());
    log.push({ beat: name, msg, secs, done: res.done, submitConfirmed: res.submitConfirmed, maxFrames: res.maxFrames });
    save();
  }
  const t0 = Date.now();
  const ap = await s.respondApprovals({ decision: "approve", timeoutMs: 300000 });
  await s.screenshot(path.join(OUT, "beat4-after-confirm.png"), false);
  fs.writeFileSync(path.join(OUT, "beat4-after-confirm.txt"), await text());
  log.push({ beat: "beat4-confirm", secs: Math.round((Date.now() - t0) / 1000), approved: ap.approved, done: ap.done, driveError: ap.driveError });
  save();
  try { await s.saveCapture("b5rehearsal"); } catch (e) { log.push({ captureErr: String(e) }); save(); }
  await s.close();
});
