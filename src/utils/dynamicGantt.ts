/**
 * "Dynamic Gantt" + "Gantt Data" sheets for the exported workbook.
 *
 * Every bar is drawn by Excel itself (formulas + conditional formatting), so
 * in Excel the planner can:
 *
 *   • pick a Production block, API, Stage or Reactor in the yellow filter
 *     cells — the chart then lists only the matching batches,
 *   • change "Timeline start" to scroll, and "Days / column" to zoom
 *     (1 = daily … 30 = monthly),
 *   • edit any Start / End on the "Gantt Data" sheet — the bar moves.
 *
 * How the filter works without macros: "Gantt Data" holds one row per batch
 * plus a Match column (its own row number when the batch passes the filters,
 * blank otherwise). Row k of the chart shows the k-th matching batch
 * (SMALL over Match, then INDEX). Today's column is shaded automatically.
 */
import type { API, Reactor, ScheduleResult } from "../types";

const DAY_MS = 24 * 3600 * 1000;
const GRID_COLS = 200;
const ZOOM_STEPS = [1, 2, 3, 7, 14, 30];
const DATA_SHEET = "Gantt Data";
const DS = `'${DATA_SHEET}'`;

// Columns shared by both sheets (same order, same letters).
const COLS = [
  { h: "Batch ID", w: 20 },
  { h: "API", w: 10 },
  { h: "API Name", w: 22 },
  { h: "Block", w: 10 },
  { h: "Stage", w: 7 },
  { h: "Stage Name", w: 20 },
  { h: "Reactor(s)", w: 14 },
  { h: "Start", w: 15 },
  { h: "End", w: 15 },
] as const;
const C = { api: "B", apiName: "C", block: "D", stage: "E", reactor: "G", start: "H", end: "I" };
const DATA_MATCH_COL = COLS.length + 1; // J on Gantt Data

// Dynamic Gantt layout.
const DAYS_COL = COLS.length + 1; // J
const FIRST_GRID_COL = DAYS_COL + 2; // K spacer, grid from L
const MONTH_ROW = 5;
const HEADER_ROW = 6;
const FIRST_ROW = 7;

// Control cells on the Dynamic Gantt sheet.
const START = "$B$2";
const ZOOM = "$D$2";
const F_BLOCK = "$B$3";
const F_API = "$D$3";
const F_STAGE = "$F$3";
const F_REACTOR = "$H$3";

const fill = (argb: string) => ({
  type: "pattern",
  pattern: "solid",
  fgColor: { argb },
});
const INPUT_FILL = fill("FFFFF3B0");
const HEAD_FILL = fill("FF1F2937");
const THIN = { style: "thin", color: { argb: "FF9CA3AF" } };
const BOX = { top: THIN, bottom: THIN, left: THIN, right: THIN };

function colLetter(n: number): string {
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Local-time Excel date serial, so 06:00 in the app is 06:00 in Excel. */
function excelSerial(ms: number): number {
  const offsetMs = new Date(ms).getTimezoneOffset() * 60000;
  return (ms - offsetMs) / DAY_MS + 25569;
}

function argb(hex: string): string {
  let s = (hex || "").trim().replace(/^#/, "");
  if (s.length === 3) s = s.split("").map((c) => c + c).join("");
  if (s.length !== 6 || /[^0-9a-fA-F]/.test(s)) return "FF9CA3AF";
  return ("FF" + s).toUpperCase();
}

const cfFill = (color: string) => ({
  fill: { type: "pattern", pattern: "solid", bgColor: { argb: color } },
});

const uniqSorted = (xs: string[]) =>
  [...new Set(xs.filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );

export function addDynamicGanttSheets(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  wb: any,
  schedule: ScheduleResult,
  apis: API[],
  reactors: Reactor[]
): void {
  const gantt = wb.addWorksheet("Dynamic Gantt");
  const data = wb.addWorksheet(DATA_SHEET);

  // ─ Batch rows ───────────────────────────────────────────────────────────
  const apiOrder = new Map(apis.map((a, i) => [a.id, i]));
  const blockOf = new Map(reactors.map((r) => [r.id, r.productionBlock ?? ""]));
  const batches = [...schedule.batches].sort(
    (a, b) =>
      (apiOrder.get(a.apiId) ?? 999) - (apiOrder.get(b.apiId) ?? 999) ||
      a.stageNo - b.stageNo ||
      a.startMs - b.startMs
  );
  const rows = batches.map((b) => {
    const reactorIds = b.reactorIds.length ? b.reactorIds : [b.reactorId];
    return {
      batchId: b.batchId,
      apiId: b.apiId,
      apiName: b.apiName,
      block: uniqSorted(reactorIds.map((id) => blockOf.get(id) ?? "")).join(","),
      stage: `S${b.stageNo}`,
      stageName: b.stageName,
      reactors: reactorIds.join(","),
      start: excelSerial(b.startMs),
      end: excelSerial(b.endMs),
    };
  });
  const n = Math.max(rows.length, 1);
  const dataLast = 1 + n;

  // ─ Gantt Data sheet ─────────────────────────────────────────────────────
  const dHead = data.getRow(1);
  [...COLS.map((c) => c.h), "Match"].forEach((h, i) => {
    const c = dHead.getCell(i + 1);
    c.value = h;
    c.font = { bold: true, color: { argb: "FFE5E7EB" } };
    c.fill = HEAD_FILL;
  });
  const T = `'Dynamic Gantt'!`;
  rows.forEach((r, i) => {
    const rn = 2 + i;
    const row = data.getRow(rn);
    [r.batchId, r.apiId, r.apiName, r.block, r.stage, r.stageName, r.reactors, r.start, r.end].forEach(
      (v, ci) => (row.getCell(ci + 1).value = v)
    );
    row.getCell(8).numFmt = "dd-mmm-yy hh:mm";
    row.getCell(9).numFmt = "dd-mmm-yy hh:mm";
    row.getCell(8).fill = INPUT_FILL;
    row.getCell(9).fill = INPUT_FILL;
    // Comma-wrapped SEARCH so "R-1" doesn't match "R-10"; blocks and
    // reactors may hold several comma-separated values.
    const inList = (filter: string, col: string) =>
      `OR(${T}${filter}="All",ISNUMBER(SEARCH(","&${T}${filter}&",",","&${col}${rn}&",")))`;
    row.getCell(DATA_MATCH_COL).value = {
      formula: `IF(AND(${inList(F_BLOCK, C.block)},OR(${T}${F_API}="All",${C.apiName}${rn}=${T}${F_API}),OR(${T}${F_STAGE}="All",${C.stage}${rn}=${T}${F_STAGE}),${inList(F_REACTOR, C.reactor)}),ROW(),"")`,
    };
  });
  COLS.forEach((c, i) => (data.getColumn(i + 1).width = c.w));
  data.getColumn(DATA_MATCH_COL).width = 8;
  data.autoFilter = { from: { row: 1, column: 1 }, to: { row: dataLast, column: COLS.length } };
  data.views = [{ state: "frozen", ySplit: 1 }];

  // Dropdown choices, in hidden helper columns of Gantt Data.
  const lists: Record<string, string[]> = {
    block: uniqSorted(rows.flatMap((r) => r.block.split(","))),
    // API filter lists API names (column C), in API order, without duplicates.
    api: [...new Set(apis.filter((a) => rows.some((r) => r.apiId === a.id)).map((a) => a.name))],
    stage: uniqSorted(rows.map((r) => r.stage)),
    reactor: uniqSorted(rows.flatMap((r) => r.reactors.split(","))),
  };
  const listRef: Record<string, string> = {};
  Object.entries(lists).forEach(([key, values], k) => {
    const col = DATA_MATCH_COL + 2 + k;
    const L = colLetter(col);
    ["All", ...values].forEach((v, i) => (data.getRow(1 + i).getCell(col).value = v));
    data.getColumn(col).hidden = true;
    listRef[key] = `${DS}!$${L}$1:$${L}$${values.length + 1}`;
  });

  // ─ Dynamic Gantt: controls ──────────────────────────────────────────────
  const minStart = batches.length ? Math.min(...batches.map((b) => b.startMs)) : Date.now();
  const maxEnd = batches.length ? Math.max(...batches.map((b) => b.endMs)) : Date.now();
  const spanDays = Math.ceil((maxEnd - minStart) / DAY_MS) + 1;
  const zoom =
    ZOOM_STEPS.find((z) => spanDays / z <= GRID_COLS - 2) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];

  const t = gantt.getCell("A1");
  t.value = "Dynamic Gantt — choose filters in the yellow cells; edit dates on the 'Gantt Data' sheet";
  t.font = { bold: true, size: 13 };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const control = (labelAddr: string, label: string, valueAddr: string, value: any, list?: string) => {
    const l = gantt.getCell(labelAddr);
    l.value = label;
    l.font = { bold: true };
    l.alignment = { horizontal: "right" };
    const v = gantt.getCell(valueAddr);
    v.value = value;
    v.fill = INPUT_FILL;
    v.font = { bold: true };
    v.border = BOX;
    if (list) v.dataValidation = { type: "list", allowBlank: false, formulae: [list] };
    return v;
  };
  control("A2", "Timeline start", "B2", Math.floor(excelSerial(minStart))).numFmt = "dd-mmm-yy";
  control("C2", "Days / column", "D2", zoom, `"${ZOOM_STEPS.join(",")}"`);
  const shown = gantt.getCell("H2");
  gantt.getCell("G2").value = "Batches shown";
  gantt.getCell("G2").font = { bold: true };
  gantt.getCell("G2").alignment = { horizontal: "right" };
  shown.value = { formula: `COUNT(${DS}!$${colLetter(DATA_MATCH_COL)}$2:$${colLetter(DATA_MATCH_COL)}$${dataLast})` };
  shown.font = { bold: true };

  control("A3", "Block", "B3", "All", listRef.block);
  control("C3", "API Name", "D3", "All", listRef.api);
  control("E3", "Stage", "F3", "All", listRef.stage);
  control("G3", "Reactor", "H3", "All", listRef.reactor);
  const hint = gantt.getCell("A4");
  hint.value = "Set a filter back to All to clear it. Bars are coloured by API; today's column is shaded pink.";
  hint.font = { italic: true, color: { argb: "FF6B7280" } };

  // ─ Dynamic Gantt: table headers + grid dates ────────────────────────────
  const head = gantt.getRow(HEADER_ROW);
  [...COLS.map((c) => c.h), "Days"].forEach((h, i) => {
    const c = head.getCell(i + 1);
    c.value = h;
    c.font = { bold: true, color: { argb: "FFE5E7EB" } };
    c.fill = HEAD_FILL;
    c.alignment = { vertical: "bottom" };
  });
  head.height = 42;

  const firstGrid = colLetter(FIRST_GRID_COL);
  const lastGrid = colLetter(FIRST_GRID_COL + GRID_COLS - 1);
  for (let i = 0; i < GRID_COLS; i++) {
    const col = FIRST_GRID_COL + i;
    const L = colLetter(col);
    const prev = colLetter(col - 1);
    const d = head.getCell(col);
    d.value = { formula: i === 0 ? START : `${prev}${HEADER_ROW}+${ZOOM}` };
    d.numFmt = "dd-mmm";
    d.alignment = { textRotation: 90, horizontal: "center" };
    d.font = { size: 8, color: { argb: "FFE5E7EB" } };
    d.fill = HEAD_FILL;
    const m = gantt.getRow(MONTH_ROW).getCell(col);
    m.value = {
      formula:
        i === 0
          ? `TEXT(${L}${HEADER_ROW},"mmm yy")`
          : `IF(MONTH(${L}${HEADER_ROW})<>MONTH(${prev}${HEADER_ROW}),TEXT(${L}${HEADER_ROW},"mmm yy"),"")`,
    };
    m.font = { bold: true, size: 9 };
    gantt.getColumn(col).width = 2.6;
  }

  // ─ Dynamic Gantt: filtered rows ─────────────────────────────────────────
  const idxCol = FIRST_GRID_COL + GRID_COLS + 1;
  const IDX = colLetter(idxCol);
  const matchRange = `${DS}!$${colLetter(DATA_MATCH_COL)}$2:$${colLetter(DATA_MATCH_COL)}$${dataLast}`;
  const lastRow = FIRST_ROW + n - 1;
  for (let k = 0; k < n; k++) {
    const r = FIRST_ROW + k;
    const row = gantt.getRow(r);
    row.getCell(idxCol).value = { formula: `IFERROR(SMALL(${matchRange},${k + 1}),"")` };
    COLS.forEach((_, ci) => {
      const L = colLetter(ci + 1);
      row.getCell(ci + 1).value = {
        formula: `IF($${IDX}${r}="","",INDEX(${DS}!$${L}:$${L},$${IDX}${r}))`,
      };
    });
    row.getCell(8).numFmt = "dd-mmm-yy hh:mm";
    row.getCell(9).numFmt = "dd-mmm-yy hh:mm";
    row.getCell(DAYS_COL).value = { formula: `IF($${IDX}${r}="","",${C.end}${r}-${C.start}${r})` };
    row.getCell(DAYS_COL).numFmt = "0.0";
  }
  gantt.getColumn(idxCol).hidden = true;
  COLS.forEach((c, i) => (gantt.getColumn(i + 1).width = c.w));
  gantt.getColumn(DAYS_COL).width = 6;
  gantt.getColumn(DAYS_COL + 1).width = 1.5;
  gantt.views = [
    { state: "frozen", xSplit: 2, ySplit: HEADER_ROW, topLeftCell: `C${FIRST_ROW}` },
  ];

  // ─ Bars: conditional formatting, written for the top-left grid cell ─────
  const gridRef = `${firstGrid}${FIRST_ROW}:${lastGrid}${lastRow}`;
  const c0 = `${firstGrid}$${HEADER_ROW}`;
  const r0 = FIRST_ROW;
  const bar = `$${IDX}${r0}<>"",${c0}<$${C.end}${r0},${c0}+${ZOOM}>$${C.start}${r0}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rules: any[] = apis.map((a) => ({
    type: "expression",
    formulae: [`AND(${bar},$${C.api}${r0}="${a.id}")`],
    style: cfFill(argb(a.color)),
  }));
  rules.push({ type: "expression", formulae: [`AND(${bar})`], style: cfFill("FF9CA3AF") });
  rules.push({
    type: "expression",
    formulae: [`AND(TODAY()>=${c0},TODAY()<${c0}+${ZOOM})`],
    style: cfFill("FFFFE4E6"),
  });
  gantt.addConditionalFormatting({ ref: gridRef, rules });
  gantt.addConditionalFormatting({
    ref: `${firstGrid}${HEADER_ROW}:${lastGrid}${HEADER_ROW}`,
    rules: [
      {
        type: "expression",
        formulae: [`AND(TODAY()>=${firstGrid}${HEADER_ROW},TODAY()<${firstGrid}${HEADER_ROW}+${ZOOM})`],
        style: { ...cfFill("FFE11D48"), font: { bold: true, color: { argb: "FFFFFFFF" } } },
      },
    ],
  });
}
