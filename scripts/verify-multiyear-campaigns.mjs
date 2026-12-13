// Multi-year Camp/yr check (run: npx tsx scripts/verify-multiyear-campaigns.mjs)
//
// Two single-stage APIs share one cleanroom reactor, 4 campaigns / year,
// plan window 01-04-2027 → 31-03-2031 (4 fiscal years).
// Camp/yr repeats every fiscal year, so each API needs 4 × 4 = 16 campaigns,
// one in every quarter of every year, and the two APIs alternate on the
// shared reactor instead of one API taking it for years.
import { runScheduler } from "../src/scheduler/scheduler.ts";
import { buildCampaignReport } from "../src/scheduler/campaignReport.ts";

const WIN = {
  startMs: new Date(2027, 3, 1).getTime(),
  endMs: new Date(2031, 2, 31).getTime(),
};
const reactors = [
  { id: "R1", name: "R1", moc: "SSR", agitatorType: "Anchor", capacityKg: 2000, reactorClass: "CL", productionBlock: "1" },
];
const mkApi = (id, color, batches) => ({
  id, name: id, color, targetKg: batches * 100, projectionKg: batches * 100,
  window: WIN, block: "1", campaignsPerYear: 4, campaignQuarterSplit: [1, 1, 1, 1],
  stages: [{
    id: `${id}-S1`, apiId: id, apiName: id, stageNo: 1, stageName: "Final API",
    batchSizeKg: 100, inputKgPerBatch: 100, reactorPool: ["R1"],
    bcfHours: 24, bctHours: 24, processHours: 24, analysisHours: 24, pcoHours: 12,
    plannedBatches: batches, inputStageIds: [],
  }],
});
const apis = [mkApi("lh", "#ef4444", 160), mkApi("def", "#22c55e", 96)];

const schedule = runScheduler(apis, reactors, WIN);
const report = buildCampaignReport(apis, reactors, schedule, WIN, { computeEarliest: false });

let failed = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) failed++;
};
const d = (ms) => (ms == null ? "—" : new Date(ms).toISOString().slice(0, 10));
for (const c of report.campaigns.filter((c) => c.campaignNo <= 5 || c.campaignNo >= 15))
  console.log(`${c.apiName.padEnd(4)} C${String(c.campaignNo).padStart(2)}  Q${c.targetQuarter + 1} ${c.targetYear}  ${d(c.startMs)} → ${d(c.endMs)}  ${c.scheduledBatches}/${c.requiredBatches}  ${c.status}`);

for (const a of apis) {
  const rows = report.campaigns.filter((c) => c.apiId === a.id);
  check(rows.length === 16, `${a.id}: 16 campaigns (4/yr × 4 years), got ${rows.length}`);
  const years = new Set(rows.map((r) => r.targetYear));
  check(years.size === 4, `${a.id}: campaigns spread over 4 fiscal years (${[...years].join(", ")})`);
  check(rows.every((r) => r.scheduledBatches === r.requiredBatches), `${a.id}: every campaign fully scheduled`);
  check(rows.every((r) => r.status === "on-target"), `${a.id}: every campaign starts and ends in its own quarter`);
  const firstBatches = schedule.batches.filter((b) => b.apiId === a.id && b.campaignNo === 1).length;
  check(firstBatches === a.stages[0].plannedBatches / 16, `${a.id}: campaign 1 holds 1/16 of the batches (${firstBatches})`);
}
const defFirst = Math.min(...schedule.batches.filter((b) => b.apiId === "def").map((b) => b.startMs));
check(defFirst < new Date(2027, 6, 1).getTime(), `def gets the shared reactor in the first quarter (first batch ${d(defFirst)})`);
check(schedule.batches.every((b) => !b.clash), "no reactor clashes");

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
