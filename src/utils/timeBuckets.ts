/**
 * Calendar time buckets shared by the Dashboard charts and panels.
 */
import {
  fiscalQuarterIndex,
  fiscalQuarterMonths,
  fiscalQuarterStartMs,
  nextFiscalQuarterStartMs,
} from "./dates";

export type Granularity = "monthly" | "quarterly" | "yearly";

export interface Bucket {
  /** Stable string key — used as a React key + Recharts dataKey. */
  key: string;
  /** Short user-facing label, e.g. "Jun 26", "Q2", "2026". */
  label: string;
  /** Optional secondary label (rendered under the main one in the chart). */
  sub?: string;
  startMs: number;
  endMs: number;
}

/**
 * Buckets covering [startMs, endMs]. Monthly / yearly follow calendar
 * boundaries; quarterly = fiscal quarters (Q1 Apr–Jun … Q4 Jan–Mar).
 */
export function buildBuckets(
  gran: Granularity,
  startMs: number,
  endMs: number
): Bucket[] {
  if (endMs <= startMs) return [];
  const start = new Date(startMs);
  const end = new Date(endMs);
  const out: Bucket[] = [];

  if (gran === "monthly") {
    const cur = new Date(start.getFullYear(), start.getMonth(), 1);
    while (cur.getTime() <= end.getTime()) {
      const y = cur.getFullYear();
      const m = cur.getMonth();
      const next = new Date(y, m + 1, 1);
      out.push({
        key: `${y}-${String(m + 1).padStart(2, "0")}`,
        label: cur.toLocaleString("en-US", {
          month: "short",
          year: "2-digit",
        }),
        startMs: cur.getTime(),
        endMs: next.getTime() - 1,
      });
      cur.setMonth(m + 1);
    }
    return out;
  }

  if (gran === "yearly") {
    const ys = start.getFullYear();
    const ye = end.getFullYear();
    for (let y = ys; y <= ye; y++) {
      out.push({
        key: String(y),
        label: String(y),
        startMs: new Date(y, 0, 1).getTime(),
        endMs: new Date(y + 1, 0, 1).getTime() - 1,
      });
    }
    return out;
  }

  // gran === "quarterly" — fiscal quarters of 3 calendar months (Q1 Apr–Jun,
  // Q2 Jul–Sep, Q3 Oct–Dec, Q4 Jan–Mar), clipped to the window.
  let qs = fiscalQuarterStartMs(startMs);
  while (qs <= endMs) {
    const next = nextFiscalQuarterStartMs(qs);
    const q = fiscalQuarterIndex(qs);
    const s = Math.max(startMs, qs);
    const e = Math.min(endMs, next - 1);
    const d = new Date(qs);
    out.push({
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-Q${q + 1}`,
      label: `Q${q + 1}`,
      sub: `${fiscalQuarterMonths(q)} ${String(d.getFullYear()).slice(2)}`,
      startMs: s,
      endMs: e,
    });
    qs = next;
  }
  return out;
}
