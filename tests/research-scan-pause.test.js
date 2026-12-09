import test from "node:test";
import assert from "node:assert/strict";
import { researchScanEnabled, runResearchScan } from "../jobs/research-scan.js";

test("research scan is paused unless RESEARCH_SCAN_ENABLED is exactly true", () => {
  assert.equal(researchScanEnabled({}), false);
  assert.equal(researchScanEnabled({ RESEARCH_SCAN_ENABLED: "" }), false);
  assert.equal(researchScanEnabled({ RESEARCH_SCAN_ENABLED: "1" }), false);
  assert.equal(researchScanEnabled({ RESEARCH_SCAN_ENABLED: "false" }), false);
  assert.equal(researchScanEnabled({ RESEARCH_SCAN_ENABLED: " TRUE " }), true);
});

test("a paused scan returns a skipped receipt and touches nothing", async () => {
  const result = await runResearchScan({ source: "scheduled" }, { env: {} });
  assert.deepEqual(result, { status: "paused", outcome: "skipped_not_due", outcomeReason: "research_paused" });
});
