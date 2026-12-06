import { API_COLS, API_SHEET_LABELS } from "./excelLayout";
import { toPng } from "html-to-image";
import type { API, Reactor, ScheduleResult, StageMaster } from "../types";
import type { WeekBucket } from "./dates";
import { fiscalQuarterIndex, fiscalQuarterMonths, fmtDateTime } from "./dates";
import { buildStageKindMap } from "./stageKind";
import { addDynamicGanttSheets } from "./dynamicGantt";

/** Trigger a CSV download given headers + rows. */
export function downloadCsv(
  filename: string,
  headers: string[],
  rows: (string | number)[][]
): void {
  const escape = (cell: string | number) => {
    const s = String(cell ?? "");
    // Wrap in quotes if contains comma / quote / newline; double-up internal quotes
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const csv = [
    headers.map(escape).join(","),
    ...rows.map((r) => r.map(escape).join(",")),
  ].join("\n");

  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  triggerDownload(blob, filename);
}

/** Capture a DOM node as a PNG and trigger download. */
export async function downloadElementAsPng(
  el: HTMLElement | null,
  filename: string,
  opts: { backgroundColor?: string; pixelRatio?: number } = {}
): Promise<void> {
  if (!el) throw new Error("No element to capture");
  const dataUrl = await toPng(el, {
    pixelRatio: opts.pixelRatio ?? 2,
    backgroundColor: opts.backgroundColor ?? "#04081a",
    cacheBust: true,
    style: {
      // Help html-to-image reproduce the page's dark theme
      backgroundColor: opts.backgroundColor ?? "#04081a",
    },
    filter: (node) => {
      // Skip elements explicitly marked "do not export" (e.g. floating UI)
      if (node instanceof HTMLElement && node.dataset.exportSkip === "true") {
        return false;
      }
      return true;
    },
  });
  const blob = dataUrlToBlob(dataUrl);
  triggerDownload(blob, filename);
}

/** Open the browser's print dialog. The print-only CSS in index.css trims chrome. */
export function printPage(): void {
  window.print();
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [meta, base64] = dataUrl.split(",");
  const mime = /:(.*?);/.exec(meta)?.[1] ?? "image/png";
  const bin = atob(base64);
  const len = bin.length;
  const u8 = new Uint8Array(len);
  for (let i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: mime });
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Revoke after a tick so the download has time to start
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Sortable timestamp string for filenames: 20260502T1051. */
export function fileStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    "T" +
    pad(d.getHours()) +
    pad(d.getMinutes())
  );
}

// ─── Gantt grid → Excel (real .xlsx via exceljs) ────────────────────────────
//
// Produces a real OOXML workbook with proper cell fills, merged headers,
// frozen first row/column, and column widths. Opens in Excel / Numbers /
// LibreOffice without a "wrong format" warning.

export interface GanttGridRow {
  /** Row label — usually a reactor name or stage label. */
  label: string;
  /** Optional secondary label (e.g. MOC code) shown in lighter ink. */
  secondary?: string;
  /**
   * One entry per week. null means the row is idle that week.
   * `color` is the API colour (any CSS hex like "#dd3c3c"); `text` is what
   * to render inside the cell (kept short — usually the API id).
   */
  weeks: Array<{ color: string; text?: string; title?: string } | null>;
}

export interface GanttGridSpec {
  /** Sheet tab label inside the workbook (e.g. "By Reactor"). */
  sheetName: string;
  /** Header label for the leftmost column (e.g. "Reactor", "Stage"). */
  rowHeader: string;
  /** Quarter-band header. e.g. ["Q1 · Apr-Jun", "Q2 · Jul-Sep", ...] */
  quarterLabels: string[];
  /** Number of week columns each quarter spans, in order. */
  quarterSpans: number[];
  /** Per-week label for the second header row (e.g. "01 Apr"). */
  weekLabels: string[];
  /** Body rows (one per reactor / stage / api). */
  rows: GanttGridRow[];
}

export interface GanttGridWorkbookSpec {
  /** Workbook description shown in File → Info. */
  subtitle?: string;
  /** One sheet per spec, rendered in order as workbook tabs. */
  sheets: GanttGridSpec[];
}

/** Convert any CSS hex like "#dd3c3c" or "#ddd" into the ARGB form ExcelJS
 *  needs ("FFDD3C3C"). Falls back to mid-grey for malformed input. */
function cssHexToArgb(input: string): string {
  let s = (input || "").trim().replace(/^#/, "");
  if (s.length === 3) {
    // expand "abc" → "aabbcc"
    s = s
      .split("")
      .map((c) => c + c)
      .join("");
  }
  if (s.length !== 6 || /[^0-9a-fA-F]/.test(s)) return "FF9CA3AF";
  return ("FF" + s).toUpperCase();
}

/**
 * Render one Gantt-grid sheet inside an already-created workbook.
 * Extracted so a workbook can hold multiple views (by-reactor / by-stage
 * / by-api) as separate tabs.
 */
function renderGanttSheet(
  // Loose type — the import inside downloadGanttGridAsXls already pulled
  // ExcelJS, so the worksheet object's exact type isn't worth threading.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sheet: any,
  spec: GanttGridSpec
): void {
  const totalWeeks = spec.weekLabels.length;
  const totalCols = 1 /* label */ + totalWeeks;

  // ─ Row 1: row-header label (col A) + quarter band (merged spans)
  const r1 = sheet.getRow(1);
  r1.getCell(1).value = spec.rowHeader;
  let colCursor = 2;
  spec.quarterLabels.forEach((label, i) => {
    const span = spec.quarterSpans[i] ?? 0;
    if (span <= 0) return;
    const startCol = colCursor;
    const endCol = colCursor + span - 1;
    const cell = r1.getCell(startCol);
    cell.value = label;
    cell.alignment = { horizontal: "center", vertical: "middle" };
    cell.font = { bold: true, color: { argb: "FFE5E7EB" }, size: 11 };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF1F2937" },
    };
    if (endCol > startCol) {
      sheet.mergeCells(1, startCol, 1, endCol);
    }
    colCursor = endCol + 1;
  });

  // Style the row 1 corner cell
  const corner = sheet.getCell(1, 1);
  corner.font = { bold: true, color: { argb: "FFE5E7EB" }, size: 11 };
  corner.alignment = { horizontal: "left", vertical: "middle" };
  corner.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF0F172A" },
  };
  // Vertically merge the corner across rows 1+2 so it covers both header rows.
  sheet.mergeCells(1, 1, 2, 1);

  // ─ Row 2: per-day date labels (rotated 90° so ~365 columns stay compact)
  const r2 = sheet.getRow(2);
  spec.weekLabels.forEach((lbl, i) => {
    const cell = r2.getCell(2 + i);
    cell.value = lbl;
    cell.alignment = {
      horizontal: "center",
      vertical: "bottom",
      textRotation: 90,
    };
    cell.font = { color: { argb: "FF94A3B8" }, size: 8 };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF0F172A" },
    };
  });

  // ─ Body rows
  spec.rows.forEach((r, rowIdx) => {
    const row = sheet.getRow(3 + rowIdx);
    const labelCell = row.getCell(1);
    labelCell.value = r.secondary ? `${r.label}  (${r.secondary})` : r.label;
    labelCell.font = { bold: true, color: { argb: "FF0F172A" }, size: 11 };
    labelCell.alignment = { horizontal: "left", vertical: "middle" };
    labelCell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFF8FAFC" },
    };

    r.weeks.forEach((w, i) => {
      const cell = row.getCell(2 + i);
      if (!w) {
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: "FFFFFFFF" },
        };
        return;
      }
      cell.value = w.text ?? "";
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: cssHexToArgb(w.color) },
      };
      cell.alignment = { horizontal: "center", vertical: "middle" };
      cell.font = { bold: true, color: { argb: "FF0F172A" }, size: 9 };
      if (w.title) {
        cell.note = { texts: [{ text: w.title }] } as never;
      }
    });
  });

  // ─ Borders
  const lightBorder = { style: "thin" as const, color: { argb: "FFCBD5E1" } };
  const darkBorder = { style: "thin" as const, color: { argb: "FF475569" } };
  const lastRow = 2 + spec.rows.length;
  for (let rIdx = 1; rIdx <= lastRow; rIdx++) {
    for (let cIdx = 1; cIdx <= totalCols; cIdx++) {
      const cell = sheet.getCell(rIdx, cIdx);
      const border = rIdx <= 2 ? darkBorder : lightBorder;
      cell.border = {
        top: border,
        left: border,
        bottom: border,
        right: border,
      };
    }
  }

  // ─ Column widths + header row heights
  // The "By Stage" and "By Reactor" sheets have longer left labels
  // ("API-01 · S2 · Intermediate-2"), so widen the label column there.
  const labelWidth = Math.max(
    22,
    Math.min(40, ...[Math.max(...spec.rows.map((r) => r.label.length + 4), 22)])
  );
  sheet.getColumn(1).width = labelWidth;
  for (let i = 2; i <= totalCols; i++) {
    // Narrow day columns — the date sits in the rotated row-2 header, the
    // cell colour band conveys the batch span.
    sheet.getColumn(i).width = 3;
  }
  sheet.getRow(1).height = 22;
  // Taller header row so the rotated "dd/MM/yy" date labels fit.
  sheet.getRow(2).height = 52;
}

/**
 * Build a multi-sheet .xlsx workbook (one tab per Gantt view) and trigger a
 * download. Each sheet gets its own frozen pane, merged Q1–Q4 header band,
 * and coloured cell grid.
 */
export async function downloadGanttGridAsXls(
  filename: string,
  workbookSpec: GanttGridWorkbookSpec
): Promise<void> {
  // Dynamic import keeps exceljs out of the main bundle until the user
  // actually clicks "Gantt grid (Excel)".
  const ExcelJS = (await import("exceljs")).default;

  const wb = new ExcelJS.Workbook();
  wb.creator = "Pharma Planner";
  wb.created = new Date();
  // Recalculate formulas (Dynamic Gantt dates) when the file is opened.
  wb.calcProperties = { fullCalcOnLoad: true };
  if (workbookSpec.subtitle) {
    wb.description = workbookSpec.subtitle;
  }

  workbookSpec.sheets.forEach((spec) => {
    const sheet = wb.addWorksheet(spec.sheetName, {
      views: [{ state: "frozen", xSplit: 1, ySplit: 2 }],
    });
    renderGanttSheet(sheet, spec);
  });

  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  triggerDownload(blob, filename);
}

// ─── Combined "global" workbook ─────────────────────────────────────────────
//
// One .xlsx that bundles, in this order:
//   1. API / Stages / Master Equipment — written in the SAME layout the Excel
//      importer expects, so the exported file can be re-uploaded (round-trip).
//   2. Schedule — the flat per-batch table.
//   3. Gantt grid views (By Reactor / By Stage / By API) — coloured week grid,
//      cell text = "S{stageNo}·#{batchNo}".
//
// The input sheets are reconstructed from the live store state. Topology
// columns are reverse-engineered from each API's stage graph; if that
// reconstruction wouldn't reproduce the exact stage count on re-import we
// fall back to "Linear" (which the importer sizes from the Stages sheet),
// guaranteeing no per-stage data is lost even if the DAG flattens.

export interface GlobalWorkbookData {
  apis: API[];
  reactors: Reactor[];
  schedule: ScheduleResult;
  weeks: WeekBucket[];
}

/** Short cell label for a batch on the Gantt grid — uses the scheduler's batchId (e.g. "DT1#001"). */
function batchCellText(batchId: string): string {
  return batchId;
}

/**
 * Build the three Gantt-grid sheet specs (By Reactor / By Stage / By API)
 * from live state. Shared by the standalone Gantt-grid export and the
 * combined global workbook so cell formatting stays in one place.
 */
export function buildGanttGridSheets(
  data: GlobalWorkbookData
): GanttGridSpec[] {
  const { apis, reactors, schedule, weeks } = data;
  // DAY-WISE grid: one column per calendar day across the whole plan window
  // (≈365 columns). The `weeks`/`weekLabels` field names are kept for the spec
  // shape, but each slot now represents a single day.
  const dayMs = 24 * 3600 * 1000;
  const fyStartMs = weeks.length > 0 ? weeks[0].startMs : Date.now();
  const planEndMs =
    weeks.length > 0 ? weeks[weeks.length - 1].endMs : fyStartMs + 365 * dayMs;
  const totalDays = Math.max(1, Math.ceil((planEndMs - fyStartMs) / dayMs));

  const apiColorById = new Map<string, string>();
  apis.forEach((a) => apiColorById.set(a.id, a.color));

  const paintBatchOnto = (
    cells: GanttGridRow["weeks"],
    b: ScheduleResult["batches"][number]
  ) => {
    const startDay = Math.max(0, Math.floor((b.startMs - fyStartMs) / dayMs));
    const endDay = Math.min(
      totalDays - 1,
      Math.floor((b.endMs - 1 - fyStartMs) / dayMs)
    );
    if (endDay < 0 || startDay > totalDays - 1) return;
    const color = apiColorById.get(b.apiId) ?? b.apiColor ?? "#9ca3af";
    const text = batchCellText(b.batchId);
    const title = `${b.batchId} · ${b.apiName} · S${b.stageNo} · #${b.batchNo}`;
    for (let i = startDay; i <= endDay; i++) {
      // Label only the first day of the span; the rest are coloured-only so the
      // narrow day columns stay readable as a continuous bar.
      cells[i] = { color, text: i === startDay ? text : "", title };
    }
  };
  const blankWeeks = (): GanttGridRow["weeks"] =>
    new Array(totalDays).fill(null);

  // By Reactor
  const reactorRows: GanttGridRow[] = reactors.map((r) => {
    const cells = blankWeeks();
    schedule.batches.forEach((b) => {
      if (b.reactorIds.includes(r.id)) paintBatchOnto(cells, b);
    });
    return { label: r.name, secondary: r.moc, weeks: cells };
  });

  // By Stage
  const sortedApis = apis.slice().sort((a, b) => a.id.localeCompare(b.id));
  const stageRows: GanttGridRow[] = [];
  sortedApis.forEach((a) => {
    a.stages
      .slice()
      .sort((x, y) => x.stageNo - y.stageNo)
      .forEach((s) => {
        const cells = blankWeeks();
        schedule.batches.forEach((b) => {
          if (b.stageId === s.id) paintBatchOnto(cells, b);
        });
        stageRows.push({
          label: `${a.id} · S${s.stageNo}`,
          secondary: s.stageName,
          weeks: cells,
        });
      });
  });

  // By API
  const apiRows: GanttGridRow[] = sortedApis.map((a) => {
    const cells = blankWeeks();
    schedule.batches.forEach((b) => {
      if (b.apiId === a.id) paintBatchOnto(cells, b);
    });
    return {
      label: a.id,
      secondary: a.name === a.id ? undefined : a.name,
      weeks: cells,
    };
  });

  // Per-day date helper.
  const dayDate = (i: number) => new Date(fyStartMs + i * dayMs);

  // Quarter bands across the day columns — fiscal quarters of 3 calendar
  // months (Q1 Apr–Jun, Q2 Jul–Sep, Q3 Oct–Dec, Q4 Jan–Mar).
  const quarterLabels: string[] = [];
  const quarterSpans: number[] = [];
  for (let i = 0; i < totalDays; ) {
    const q = fiscalQuarterIndex(dayDate(i).getTime());
    let j = i + 1;
    while (j < totalDays && fiscalQuarterIndex(dayDate(j).getTime()) === q) j++;
    quarterSpans.push(j - i);
    quarterLabels.push(`Q${q + 1} · ${fiscalQuarterMonths(q).replace("–", "-")}`);
    i = j;
  }
  // Date-wise column header: one label per calendar day as "dd/MM/yy",
  // e.g. 01/04/26, 02/04/26, … across all ~365 days.
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const weekLabels = Array.from({ length: totalDays }, (_, i) => {
    const d = dayDate(i);
    return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${String(
      d.getFullYear()
    ).slice(-2)}`;
  });

  const mk = (
    sheetName: string,
    rowHeader: string,
    rows: GanttGridRow[]
  ): GanttGridSpec => ({
    sheetName,
    rowHeader,
    quarterLabels,
    quarterSpans,
    weekLabels,
    rows,
  });

  return [
    mk("Gantt · By Reactor", "Reactor", reactorRows),
    mk("Gantt · By Stage", "Stage", stageRows),
    mk("Gantt · By API", "API", apiRows),
  ];
}

// ── Plain table sheet (Schedule + reused for any headered grid) ─────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderTableSheet(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sheet: any,
  headers: string[],
  rows: (string | number)[][]
): void {
  const head = sheet.getRow(1);
  headers.forEach((h, i) => {
    const cell = head.getCell(i + 1);
    cell.value = h;
    cell.font = { bold: true, color: { argb: "FFE5E7EB" }, size: 11 };
    cell.alignment = { horizontal: "left", vertical: "middle" };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF1F2937" },
    };
  });
  rows.forEach((r, ri) => {
    const row = sheet.getRow(2 + ri);
    r.forEach((v, ci) => {
      row.getCell(ci + 1).value = v;
    });
  });
  headers.forEach((h, i) => {
    const maxLen = Math.max(
      h.length,
      ...rows.map((r) => String(r[i] ?? "").length)
    );
    sheet.getColumn(i + 1).width = Math.min(40, Math.max(10, maxLen + 2));
  });
  sheet.getRow(1).height = 20;
  sheet.views = [{ state: "frozen", ySplit: 1 }];
}

// ── Topology-column reconstruction for the round-trippable API sheet ────────

interface ApiTopoCells {
  topology: string;
  mainStages: number;
  sideChains: { merge: number; factor: number; length: number }[];
  parallelSubLengths: number[];
  /** Per-sub-chain input factors aligned with parallelSubLengths (A = 1). */
  parallelFactors: number[];
  /** Fork shape, when topology === fork. */
  fork?: { shared: number; branches: number; perBranch: number };
}

/**
 * Reverse the stage graph into the API-sheet topology columns. The Stage
 * flow label is always the API's own topology; the detail columns are filled
 * only when they reproduce the SAME stages on re-import (otherwise they are
 * left blank and the importer uses the Stages sheet + "Input from stages").
 */
function reconstructTopologyCells(api: API): ApiTopoCells {
  const stages = api.stages.slice().sort((a, b) => a.stageNo - b.stageNo);
  const total = stages.length;
  const linearFallback: ApiTopoCells = {
    topology: "Linear",
    mainStages: total,
    sideChains: [],
    parallelSubLengths: [],
    parallelFactors: [],
  };
  // The API's actual Stage Flow (same labels as the APIs tab). It is always
  // written; the detail columns are added only when they reproduce the same
  // stages — otherwise the importer wires the stages from the Stages sheet's
  // "Input from stages" column and still keeps this Stage Flow.
  const declaredLabel =
    api.topology === "parallel"
      ? "Parallel"
      : api.topology === "side_chains"
      ? "Side chains"
      : api.topology === "fork"
      ? "Fork"
      : "Linear";
  const declaredOnly: ApiTopoCells = { ...linearFallback, topology: declaredLabel };
  const stageNoById = new Map<string, number>();
  stages.forEach((s) => stageNoById.set(s.id, s.stageNo));
  const idByStageNo = new Map<number, string>();
  stages.forEach((s) => idByStageNo.set(s.stageNo, s.id));

  if (api.topology === "side_chains") {
    const anchors = stages
      .filter((s) => s.cascadePolicy?.kind === "side-chain")
      .sort((a, b) => a.stageNo - b.stageNo);
    if (anchors.length === 0) return declaredOnly;
    const firstAnchorNo = anchors[0].stageNo;
    const mainBackboneLength = firstAnchorNo - 1;
    if (mainBackboneLength < 1) return declaredOnly;
    const sideChains = anchors.map((anchor, idx) => {
      const next = anchors[idx + 1];
      const endNo = next ? next.stageNo : total + 1;
      const length = endNo - anchor.stageNo;
      const policy = anchor.cascadePolicy as Extract<
        StageMaster["cascadePolicy"],
        { kind: "side-chain" }
      >;
      const baseNo = stageNoById.get(policy.baseStageId) ?? mainBackboneLength;
      return { merge: baseNo + 1, factor: policy.factor, length };
    });
    const reconstructedTotal =
      mainBackboneLength + sideChains.reduce((n, sc) => n + sc.length, 0);
    if (reconstructedTotal !== total || sideChains.length > 3)
      return declaredOnly;
    return {
      topology: "Side chains",
      mainStages: mainBackboneLength,
      sideChains,
      parallelSubLengths: [],
      parallelFactors: [],
    };
  }

  if (api.topology === "parallel") {
    // Merge = the (single) stage that pulls from ≥2 predecessors and is not
    // itself a side-chain anchor. Sub-chains occupy stageNos 1..merge-1.
    const merge = stages.find(
      (s) => !s.cascadePolicy && s.inputStageIds.length >= 2
    );
    if (!merge) return declaredOnly;
    const subSum = merge.stageNo - 1;
    if (subSum < 2) return declaredOnly;
    const lastNos = merge.inputStageIds
      .map((id) => stageNoById.get(id))
      .filter((n): n is number => typeof n === "number")
      .sort((a, b) => a - b);
    if (lastNos.length < 2 || lastNos[lastNos.length - 1] !== subSum)
      return declaredOnly;
    const subLengths: number[] = [];
    let prev = 0;
    for (const n of lastNos) {
      subLengths.push(n - prev);
      prev = n;
    }
    const postMergeCount = total - subSum - 1;
    if (postMergeCount < 0 || subLengths.length > 3) return declaredOnly;
    // Per-branch input factors: branch A (first) = 1; others come from the
    // merge stage's inputFactorByStageId (keyed by each branch's last stage).
    const parallelFactors = lastNos.map((no, i) => {
      if (i === 0) return 1;
      const id = idByStageNo.get(no);
      const f = id ? merge.inputFactorByStageId?.[id] : undefined;
      return typeof f === "number" && f > 0 ? f : 1;
    });
    return {
      topology: "Parallel",
      mainStages: postMergeCount + 1,
      sideChains: [],
      parallelSubLengths: subLengths,
      parallelFactors,
    };
  }

  if (api.topology === "fork") {
    // Fork: the shared preamble's last stage has >1 successors; each branch is
    // a linear chain of equal length ending in its own sink.
    const succCount = new Map<number, number>();
    stages.forEach((s) =>
      (s.inputStageIds ?? []).forEach((pid) => {
        const n = stageNoById.get(pid);
        if (n) succCount.set(n, (succCount.get(n) ?? 0) + 1);
      })
    );
    let splitNo = 0;
    let branchesCount = 0;
    for (const [no, c] of succCount) {
      if (c > branchesCount) {
        branchesCount = c;
        splitNo = no;
      }
    }
    if (splitNo >= 1 && branchesCount >= 2) {
      const tail = total - splitNo;
      if (tail % branchesCount === 0) {
        const perBranch = tail / branchesCount;
        if (perBranch >= 1) {
          return {
            topology: "Fork",
            mainStages: total,
            sideChains: [],
            parallelSubLengths: [],
            parallelFactors: [],
            fork: { shared: splitNo, branches: branchesCount, perBranch },
          };
        }
      }
    }
    return declaredOnly;
  }

  return linearFallback;
}

// ── Import-template sheet renderers (round-trip) ────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderApiSheet(sheet: any, apis: API[]): void {
  // Headers live in rows 4–5; the importer skips rows ≤ 5 and reads from row 6.
  // Columns follow the APIs tab (see API_COLS in excelLayout.ts, shared with
  // the importer).
  sheet.getCell(4, 2).value =
    "API list — re-importable (data from row 6). Columns follow the APIs tab: API Name · Seq · Block · Camp/yr · Q split · Plan window · Stages · Target (kg) · Stage flow";
  sheet.getCell(4, 2).font = { bold: true, color: { argb: "FFE5E7EB" } };
  const C = API_COLS;
  API_SHEET_LABELS.forEach(([col, lbl]) => {
    const cell = sheet.getRow(5).getCell(col);
    cell.value = lbl;
    cell.font = { bold: true, color: { argb: "FF94A3B8" }, size: 9 };
  });

  apis.forEach((api, idx) => {
    const row = sheet.getRow(6 + idx);
    const topo = reconstructTopologyCells(api);
    row.getCell(C.slNo).value = idx + 1;
    row.getCell(C.name).value = api.name;
    if (typeof api.productionSequence === "number")
      row.getCell(C.seq).value = api.productionSequence;
    if (api.block) row.getCell(C.block).value = api.block;
    if (typeof api.campaignsPerYear === "number" && api.campaignsPerYear > 0)
      row.getCell(C.camp).value = api.campaignsPerYear;
    if (api.campaignQuarterSplit && api.campaignQuarterSplit.length === 4)
      row.getCell(C.split).value = api.campaignQuarterSplit.join(",");
    row.getCell(C.start).value = new Date(api.window.startMs);
    row.getCell(C.start).numFmt = "yyyy-mm-dd";
    row.getCell(C.end).value = new Date(api.window.endMs);
    row.getCell(C.end).numFmt = "yyyy-mm-dd";
    row.getCell(C.totalStages).value = api.stages.length;
    row.getCell(C.target).value = api.targetKg;
    row.getCell(C.flow).value = topo.topology;
    row.getCell(C.mainStages).value = topo.mainStages;
    topo.sideChains.slice(0, 3).forEach((sc, i) => {
      row.getCell(C.sc[i]).value = sc.merge;
      row.getCell(C.sc[i] + 1).value = sc.factor;
      row.getCell(C.sc[i] + 2).value = sc.length;
    });
    // Parallel: sub lengths A/B/C, factors f1/f2 (branch A is the base, omitted)
    topo.parallelSubLengths.slice(0, 3).forEach((len, i) => {
      row.getCell(C.par[i]).value = len;
    });
    topo.parallelFactors.slice(1, 3).forEach((f, i) => {
      if (f !== 1) row.getCell(C.parFactor[i]).value = f;
    });
    if (topo.fork) {
      row.getCell(C.forkShared).value = topo.fork.shared;
      row.getCell(C.forkBranches).value = topo.fork.branches;
      row.getCell(C.forkPerBranch).value = topo.fork.perBranch;
    }
    // Campaign sequence rank per quarter within the block (blank = auto)
    if (api.quarterSequence && api.quarterSequence.some((v) => v != null))
      row.getCell(C.qSequence).value = [0, 1, 2, 3]
        .map((q) => api.quarterSequence?.[q] ?? "")
        .join(",");
  });

  sheet.getColumn(C.name).width = 26;
  sheet.getColumn(C.block).width = 10;
  sheet.getColumn(C.split).width = 12;
  sheet.getColumn(C.start).width = 12;
  sheet.getColumn(C.end).width = 12;
  sheet.getColumn(C.flow).width = 14;
}

/**
 * Stage equipment as one cell: main (booked) reactors separated by commas,
 * each followed by its optional BMR substitutes separated by slashes, in
 * priority order. e.g. main R105 (subs R203, R118) + R114 + R119 →
 *   "R105/R203/R118,R114,R119"
 * Parsed back by `parseEquipmentCell` in excelImport.ts.
 */
export function formatEquipmentCell(
  pool: string[],
  substitutes: Record<string, string[]> | undefined
): string {
  return pool
    .map((rid) => [rid, ...(substitutes?.[rid] ?? [])].join("/"))
    .join(",");
}

/** Header labels of the one-row-per-stage Stages sheet. Column L's label is
 *  how the importer recognises this layout — keep it starting "Equipment". */
export const STAGES_SHEET_COLUMNS: [number, string][] = [
  [1, "API"],
  [2, "Stage"],
  [3, "FIRST BATCH START"],
  [4, "EXISTING STOCK(KG)"],
  [5, "Input/Batch"],
  [6, "Output/Batch"],
  [7, "BCF (h)"],
  [8, "BCT (h)"],
  [9, "Analysis (h)"],
  [10, "PCO (h)"],
  [11, "Nos"],
  [12, "Equipment (main , optional /)"],
  [13, "Process (h)"],
  [14, "Input from stages"],
  [15, "Type (IM/API)"],
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderStagesSheet(sheet: any, apis: API[]): void {
  // Headers rows 1–2; data from row 3. ONE row per stage.
  // Column layout MUST mirror the importer (see excelImport.ts).
  STAGES_SHEET_COLUMNS.forEach(([col, lbl]) => {
    const cell = sheet.getRow(2).getCell(col);
    cell.value = lbl;
    cell.font = { bold: true, color: { argb: "FF94A3B8" }, size: 9 };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF1F2937" },
    };
  });
  sheet.getCell(1, 1).value =
    "Stages — re-importable (data from row 3). Equipment: main reactors separated by commas; optional substitutes follow their main reactor separated by slashes, e.g. R105/R203/R118,R114,R119";
  sheet.getCell(1, 1).font = { bold: true, color: { argb: "FFE5E7EB" } };

  let rn = 3;
  apis
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .forEach((api) => {
      const nameById = new Map(api.stages.map((s) => [s.id, s.stageName]));
      api.stages
        .slice()
        .sort((a, b) => a.stageNo - b.stageNo)
        .forEach((s) => {
          const row = sheet.getRow(rn++);
          row.getCell(1).value = api.name;
          row.getCell(2).value = s.stageName;
          if (typeof s.firstBatchStartMs === "number") {
            row.getCell(3).value = new Date(s.firstBatchStartMs);
            row.getCell(3).numFmt = "yyyy-mm-dd";
          }
          if (typeof s.existingStockKg === "number" && s.existingStockKg > 0)
            row.getCell(4).value = s.existingStockKg;
          row.getCell(5).value = s.inputKgPerBatch;
          row.getCell(6).value = s.batchSizeKg;
          row.getCell(7).value = s.bcfHours;
          row.getCell(8).value = s.bctHours;
          row.getCell(9).value = s.analysisHours;
          row.getCell(10).value = s.pcoHours;
          row.getCell(11).value = s.reactorPool.length;
          row.getCell(12).value = formatEquipmentCell(
            s.reactorPool,
            s.reactorSubstitutes
          );
          row.getCell(13).value =
            typeof s.processHours === "number" ? s.processHours : s.bctHours;
          row.getCell(14).value = (s.inputStageIds ?? [])
            .map((id) => nameById.get(id))
            .filter((n): n is string => !!n)
            .join(",");
          if (s.stageKind) row.getCell(15).value = s.stageKind;
        });
    });

  sheet.getColumn(1).width = 22;
  sheet.getColumn(2).width = 20;
  sheet.getColumn(3).width = 16;
  for (let c = 4; c <= 16; c++) sheet.getColumn(c).width = 12;
  sheet.getColumn(12).width = 34;
  sheet.getColumn(14).width = 22;
  sheet.views = [{ state: "frozen", ySplit: 2 }];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderEquipmentSheet(sheet: any, reactors: Reactor[]): void {
  // Headers rows 1–2; data from row 3.
  const cols: [number, string][] = [
    [1, "Sl.No"],
    [2, "Unit"],
    [3, "Block"],
    [4, "Class"],
    [5, "Name"],
    [6, "MOC"],
    [7, "Agitator"],
    [8, "Cap.(L)"],
    [9, "PM First Date"],
    [10, "PM Duration (days)"],
    [11, "Building Maint. First Date"],
    [12, "Display name"],
  ];
  cols.forEach(([col, lbl]) => {
    const cell = sheet.getRow(2).getCell(col);
    cell.value = lbl;
    cell.font = { bold: true, color: { argb: "FF94A3B8" }, size: 9 };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF1F2937" },
    };
  });
  sheet.getCell(1, 1).value = "Master Equipment — re-importable (data row 3)";
  sheet.getCell(1, 1).font = { bold: true, color: { argb: "FFE5E7EB" } };

  reactors.forEach((r, idx) => {
    const row = sheet.getRow(3 + idx);
    row.getCell(1).value = idx + 1;
    row.getCell(3).value = r.productionBlock ?? "";
    row.getCell(4).value = r.reactorClass ?? "";
    row.getCell(5).value = r.id;
    row.getCell(6).value = r.moc;
    row.getCell(7).value = r.agitatorType;
    row.getCell(8).value = r.capacityKg;
    if (r.pmFirstDateMs !== undefined) {
      row.getCell(9).value = new Date(r.pmFirstDateMs);
      row.getCell(9).numFmt = "yyyy-mm-dd";
    }
    if (typeof r.pmDurationDays === "number") row.getCell(10).value = r.pmDurationDays;
    if (r.buildingMaintenanceFirstDateMs !== undefined) {
      row.getCell(11).value = new Date(r.buildingMaintenanceFirstDateMs);
      row.getCell(11).numFmt = "yyyy-mm-dd";
    }
    if (r.name && r.name !== r.id) row.getCell(12).value = r.name;
  });

  sheet.getColumn(5).width = 16;
  sheet.getColumn(7).width = 12;
  sheet.getColumn(9).width = 14;
  sheet.getColumn(10).width = 12;
  sheet.getColumn(11).width = 16;
  sheet.getColumn(12).width = 16;
  sheet.views = [{ state: "frozen", ySplit: 2 }];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderScheduleSheet(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sheet: any,
  schedule: ScheduleResult,
  reactors: Reactor[],
  apis: API[]
): void {
  // Build stage-id → pool lookup so we can show the full configured pool,
  // matching the "Reactor Pool" column in the Schedule tab on screen.
  const stagePoolById = new Map<string, string[]>();
  apis.forEach((a) =>
    a.stages.forEach((s) => stagePoolById.set(s.id, s.reactorPool))
  );

  const stageKindById = buildStageKindMap(apis);

  const headers = [
    "Batch ID",
    "API ID",
    "API Name",
    "Stage No",
    "Stage Name",
    "Type",
    "Batch #",
    "Reactor Pool",
    "Cleanroom",
    "Campaign",
    "Target Qtr",
    "Qtr",
    "Start",
    "End (Cycle)",
    "Analysis End",
    "Cleaning Before (h)",
    "Cleaning Type",
    "FY",
    "Input kg",
    "Output kg",
  ];

  const rows = schedule.batches.map((b) => {
    // Same format as the Schedule tab: booked reactor IDs, comma, no spaces.
    const bookedNames = b.reactorIds.join(",") || "—";
    const poolIds = stagePoolById.get(b.stageId) ?? [];
    const poolNames = poolIds.join(",");
    // Train model: the booked reactors ARE the whole pool, so we show just the
    // booked train. Only when a SUBSTITUTE was used (a booked reactor not in
    // the configured pool) do we append the configured pool for reference.
    const poolSet = new Set(poolIds);
    const isSubstituted = b.reactorIds.some((id) => !poolSet.has(id));
    const reactorPoolCell =
      isSubstituted && poolNames
        ? `${bookedNames} · Pool: ${poolNames}`
        : bookedNames;
    return [
      b.batchId,
      b.apiId,
      b.apiName,
      b.stageNo,
      b.stageName,
      stageKindById.get(b.stageId) ?? "",
      b.batchNo,
      reactorPoolCell,
      reactors.find((x) => x.id === b.reactorId)?.productionBlock ?? "",
      b.campaignNo ? `C${b.campaignNo}` : "",
      b.targetQuarter != null ? `Q${b.targetQuarter + 1}` : "",
      b.quarter == null ? "" : b.quarter < 0 ? "Ovr" : `Q${b.quarter + 1}`,
      fmtDateTime(b.startMs),
      fmtDateTime(b.endMs),
      fmtDateTime(b.analysisEndMs),
      ((b.cleaningBeforeMs ?? 0) / 3600 / 1000).toFixed(2),
      b.cleaningType ?? "none",
      b.inFY ? "FY" : "Ovr",
      Math.round(b.inputKg),
      Math.round(b.outputKg),
    ];
  });

  renderTableSheet(sheet, headers, rows);
}

/**
 * "No. of Batches" sheet — cascade-computed material balance per stage,
 * mirroring the on-screen No. of Batches tab. Columns:
 *   API · Stage · Stage Name · Required (kg) · Planned · Actual Output (kg)
 *   · Input Consumed (kg)
 *
 * Cascade (backward integration from api.targetKg):
 *   sinks share targetKg equally → each non-sink stage's Required = Σ over its
 *   successors of (successor input/batch × successor planned). Planned/Actual/
 *   Input are read directly from each stage's cascade-derived fields.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderNoBatchesSheet(sheet: any, apis: API[]): void {
  const headers = [
    "API",
    "Stage",
    "Stage Name",
    "Required (kg)",
    "Existing Stock (kg)",
    "Planned",
    "Actual Output (kg)",
    "Input Consumed (kg)",
  ];

  const rows: (string | number)[][] = [];
  apis
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .forEach((api) => {
      const stages = api.stages.slice().sort((x, y) => x.stageNo - y.stageNo);

      // Successor map for sink detection + demand roll-up.
      const successors = new Map<string, StageMaster[]>();
      stages.forEach((s) => successors.set(s.id, []));
      stages.forEach((s) =>
        (s.inputStageIds ?? []).forEach((pid) => {
          successors.get(pid)?.push(s);
        })
      );
      const sinkIds = new Set(
        stages.filter((s) => (successors.get(s.id)?.length ?? 0) === 0).map((s) => s.id)
      );
      const perSinkTarget = sinkIds.size === 0 ? 0 : api.targetKg / sinkIds.size;

      const inputPerBatchOf = (s: StageMaster) =>
        typeof s.inputKgPerBatch === "number" && s.inputKgPerBatch > 0
          ? s.inputKgPerBatch
          : s.batchSizeKg;

      stages.forEach((s) => {
        const demand = sinkIds.has(s.id)
          ? perSinkTarget
          : (successors.get(s.id) ?? []).reduce(
              (acc, succ) => acc + inputPerBatchOf(succ) * succ.plannedBatches,
              0
            );
        const actualOutput = s.batchSizeKg * s.plannedBatches;
        const inputConsumed = inputPerBatchOf(s) * s.plannedBatches;
        const existingStock =
          typeof s.existingStockKg === "number" && s.existingStockKg > 0
            ? s.existingStockKg
            : 0;
        rows.push([
          api.name,
          `S${s.stageNo}`,
          s.stageName,
          Math.round(demand),
          Math.round(existingStock),
          s.plannedBatches,
          Math.round(actualOutput),
          Math.round(inputConsumed),
        ]);
      });
    });

  renderTableSheet(sheet, headers, rows);
}

/**
 * Assemble the combined "global" workbook (input sheets + schedule + Gantt
 * grids). Pure — does no DOM/download, so it's unit-testable (round-trip).
 * Returns the ExcelJS Workbook.
 */
export async function buildGlobalWorkbook(
  data: GlobalWorkbookData
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = "Pharma Planner";
  wb.created = new Date();
  wb.description = `${data.apis.length} APIs · ${data.reactors.length} reactors · ${data.schedule.batches.length} batches`;

  // 1. Re-importable input sheets — names MUST match the importer exactly.
  renderApiSheet(wb.addWorksheet("API"), data.apis);
  renderStagesSheet(wb.addWorksheet("Stages"), data.apis);
  renderEquipmentSheet(wb.addWorksheet("Master Equipment"), data.reactors);

  // 2. Schedule
  renderScheduleSheet(
    wb.addWorksheet("Schedule"),
    data.schedule,
    data.reactors,
    data.apis
  );

  // 2a. Dynamic Gantt (+ its Gantt Data sheet) — filterable, formula-driven
  addDynamicGanttSheets(wb, data.schedule, data.apis, data.reactors);

  // 2b. No. of Batches — cascade material balance
  renderNoBatchesSheet(wb.addWorksheet("No. of Batches"), data.apis);

  // 3. Gantt grid views
  buildGanttGridSheets(data).forEach((spec) => {
    const sheet = wb.addWorksheet(spec.sheetName, {
      views: [{ state: "frozen", xSplit: 1, ySplit: 2 }],
    });
    renderGanttSheet(sheet, spec);
  });

  return wb;
}

/**
 * Build and download the combined "global" workbook (input sheets + schedule
 * + Gantt grids) as a single .xlsx.
 */
export async function downloadGlobalWorkbookAsXls(
  filename: string,
  data: GlobalWorkbookData
): Promise<void> {
  const wb = await buildGlobalWorkbook(data);
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  triggerDownload(blob, filename);
}
