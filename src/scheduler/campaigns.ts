/**
 * Campaign-mode helpers shared by the scheduler and the campaign report.
 *
 * Campaign mode is enabled per API by setting `api.campaignsPerYear > 0`.
 * "Per year" means per FISCAL year (Apr–Mar): the campaigns of one year are
 * repeated in every fiscal year of the API's plan window, so 4 campaigns/yr
 * over a 3-year window is 12 campaigns (see `campaignSlots`).
 * Quarters are fiscal quarters of 3 calendar months: Q1 Apr–Jun, Q2 Jul–Sep,
 * Q3 Oct–Dec, Q4 Jan–Mar (index 0..3), the same definition the scheduler uses.
 *
 * Pure functions — no store or React access.
 */
import type { API, StageMaster } from "../types";
import {
  fiscalQuarterIndex,
  fiscalQuarterStartMs,
  fiscalYearStartMs,
  nextFiscalQuarterStartMs,
} from "../utils/dates";

export const QUARTER_COUNT = 4;

/** True when the API is scheduled campaign-wise. */
export function isCampaignMode(api: API): boolean {
  return (
    typeof api.campaignsPerYear === "number" &&
    Number.isFinite(api.campaignsPerYear) &&
    api.campaignsPerYear > 0
  );
}

/** Number of campaigns per fiscal year (0 when not in campaign mode). */
export function campaignCountOf(api: API): number {
  return isCampaignMode(api) ? Math.round(api.campaignsPerYear as number) : 0;
}

export interface CampaignQuarterTargets {
  /** Target quarter index (0..3) for each campaign, in campaign order. */
  targets: number[];
  /** Set when the requested split was unusable and the even split was used. */
  issue?: string;
}

/**
 * Target quarter for every campaign of the API.
 *
 *   • explicit `campaignQuarterSplit` [n1,n2,n3,n4] summing to C → campaigns
 *     are assigned in order: n1 to Q1, n2 to Q2, …
 *   • otherwise the even distribution: campaign c (0-based) → ⌊c × 4 / C⌋
 *     (C = 4 → Q1,Q2,Q3,Q4 · C = 2 → Q1,Q3 · C = 8 → two per quarter).
 *
 * The campaign COUNT is never changed — only the distribution falls back.
 */
export function campaignQuarterTargets(api: API): CampaignQuarterTargets {
  const C = campaignCountOf(api);
  if (C <= 0) return { targets: [] };
  const even = Array.from({ length: C }, (_, c) =>
    Math.min(QUARTER_COUNT - 1, Math.floor((c * QUARTER_COUNT) / C))
  );
  const split = api.campaignQuarterSplit;
  if (!split || split.length === 0) return { targets: even };
  const valid =
    split.length === QUARTER_COUNT &&
    split.every((n) => Number.isInteger(n) && n >= 0);
  const sum = valid ? split.reduce((a, b) => a + b, 0) : NaN;
  if (!valid || sum !== C) {
    return {
      targets: even,
      issue: `Quarter split [${split.join(", ")}] ${
        valid ? `sums to ${sum}` : "is not 4 whole numbers"
      } but ${C} campaign(s)/yr are required — even distribution used instead.`,
    };
  }
  const targets: number[] = [];
  split.forEach((n, q) => {
    for (let i = 0; i < n; i++) targets.push(q);
  });
  return { targets };
}

/** One campaign's place in the plan window. */
export interface CampaignSlot {
  /** 0-based fiscal year of the window (0 = the year the window starts in). */
  year: number;
  /** Target fiscal quarter, 0 = Q1 Apr–Jun … 3 = Q4 Jan–Mar. */
  quarter: number;
  /** Start of that quarter (not clamped): identifies the same quarter across APIs. */
  key: number;
  /** Target quarter clamped to the plan window. */
  startMs: number;
  endMs: number;
}

const addMonths = (ms: number, n: number): number => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime();
};

/**
 * Every campaign of the API over its whole plan window, in time order: the
 * per-year quarter pattern (`campaignQuarterTargets`) is repeated for each
 * fiscal year the window touches. A campaign is planned only in a quarter
 * that lies at least half inside the window, so a window of whole fiscal
 * years gives exactly campaignsPerYear × years campaigns (and a window end a
 * few hours past 31 March, e.g. from a time-zone shift, adds no campaign).
 */
export function campaignSlots(
  api: API,
  windowStartMs: number = api.window?.startMs,
  windowEndMs: number = api.window?.endMs
): {
  slots: CampaignSlot[];
  /** Fiscal years the window touches. */
  years: number;
  issue?: string;
} {
  const { targets, issue } = campaignQuarterTargets(api);
  const startMs = windowStartMs;
  const endMs = windowEndMs;
  if (targets.length === 0 || !Number.isFinite(startMs) || !Number.isFinite(endMs) || !(endMs > startMs))
    return { slots: [], years: 0, issue };
  const slots: CampaignSlot[] = [];
  let years = 0;
  for (let fy = fiscalYearStartMs(startMs); fy < endMs; fy = addMonths(fy, 12), years++) {
    for (const q of targets) {
      const qs = addMonths(fy, 3 * q);
      const qe = addMonths(fy, 3 * q + 3);
      const inside = Math.min(qe, endMs) - Math.max(qs, startMs);
      if (inside * 2 < qe - qs) continue;
      slots.push({
        year: years,
        quarter: q,
        key: qs,
        startMs: Math.max(qs, startMs),
        endMs: Math.min(qe, endMs),
      });
    }
  }
  return { slots, years, issue };
}

/**
 * Split `planned` batches into `C` campaigns as evenly as possible (earlier
 * campaigns take the remainder). When C > planned the trailing campaigns get
 * 0 batches — they are reported as unscheduled, never silently dropped.
 */
export function campaignSizes(planned: number, C: number): number[] {
  if (C <= 0) return [];
  const base = Math.floor(planned / C);
  const rem = planned - base * C;
  return Array.from({ length: C }, (_, c) => base + (c < rem ? 1 : 0));
}

/** 0-based campaign index of the 0-based batch index `k` given the sizes. */
export function campaignIndexOfBatch(k: number, sizes: number[]): number {
  let acc = 0;
  for (let c = 0; c < sizes.length; c++) {
    acc += sizes[c];
    if (k < acc) return c;
  }
  return Math.max(0, sizes.length - 1);
}

/** User-defined campaign sequence rank of the API in quarter q (null = auto). */
export function quarterRankOf(api: API, q: number): number | null {
  const v = api.quarterSequence?.[q];
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** Stages no other stage of the API consumes (the final / product stages). */
export function sinkStageIds(api: API): Set<string> {
  const consumed = new Set<string>();
  api.stages.forEach((s) =>
    (Array.isArray(s.inputStageIds) ? s.inputStageIds : []).forEach((id) =>
      consumed.add(id)
    )
  );
  return new Set(
    api.stages.filter((s: StageMaster) => !consumed.has(s.id)).map((s) => s.id)
  );
}

/**
 * Fiscal quarter index (0 = Q1 Apr–Jun … 3 = Q4 Jan–Mar) of `ms`, or -1 when
 * `ms` is outside the window [startMs, endMs).
 */
export function quarterIndexIn(
  ms: number,
  startMs: number,
  endMs: number
): number {
  if (endMs <= startMs || ms < startMs || ms >= endMs) return -1;
  return fiscalQuarterIndex(ms);
}

/**
 * Start (ms) of fiscal quarter `q` (0..3) as it first occurs in the window
 * [startMs, endMs), clamped to the window start. For a window that starts
 * mid-quarter, that quarter starts at the window start. If quarter q does not
 * occur in the window, the window start is returned.
 */
export function quarterStartOf(q: number, startMs: number, endMs: number): number {
  let qs = fiscalQuarterStartMs(startMs);
  for (let i = 0; i < QUARTER_COUNT && qs < endMs; i++) {
    if (fiscalQuarterIndex(qs) === q) return Math.max(startMs, qs);
    qs = nextFiscalQuarterStartMs(qs);
  }
  return startMs;
}

/** End (exclusive ms) of fiscal quarter `q` as it first occurs in the window, clamped to the window end. */
export function quarterEndOf(q: number, startMs: number, endMs: number): number {
  return Math.min(endMs, nextFiscalQuarterStartMs(quarterStartOf(q, startMs, endMs)));
}
