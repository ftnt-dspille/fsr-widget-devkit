// The live-sanity `workers` check must recycle stale workers over REST and re-check, not only report them.
const { REGISTRY } = require("../scripts/live-sanity/checks");

test("the workers check runs verify_workers with --recycle", () => {
  const src = REGISTRY.find((c) => c.name === "workers").run.toString();
  expect(src).toContain("verify_workers.py");
  expect(src).toContain('"--recycle"');
});
