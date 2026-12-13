import type {
  API,
  BatchScheduleEntry,
  PlanWindow,
  Reactor,
  ScheduleResult,
  StageMaster,
} from "../types";
import {
  FY_END_MS,
  FY_START_MS,
  computeWeeks,
  hoursToMs,
  weekIndexIn,
} from "../utils/dates";
import { topologicalStageOrder } from "../utils/validation";
import {
  campaignIndexOfBatch,
  campaignSizes,
  campaignSlots,
  isCampaignMode,
  quarterIndexIn,
  quarterRankOf,
  sinkStageIds,
} from "./campaigns";
import { buildReactorBlockMap, resolveApiBlock } from "../utils/apiOrder";
import { buildSequenceGates } from "../utils/stageSequence";

interface BookedSlot {
  startMs: number;
  endMs: number; // includes analysis tail
  cycleEndMs: number; // physical reactor occupancy end = startMs + bctMs
  // ─ Campaign metadata ─────────────────────────────────────────────────────
  // Two slots are "same campaign" iff their (apiId, stageId) match.
  apiId: string;
  stageId: string;
  /** Stage's PCO time (ms) — needed by future scans to know how big a gap
   *  to leave when something else lands BEFORE this slot. */
  pcoMs: number;
  /** When this slot's CURRENT campaign began on the reactor it lives on.
   *  Used to enforce the 30-day campaign cap: if a same-campaign successor
   *  would land more than 30 days after `campaignStartMs`, we insert a
   *  campaign-cleaning gap and reset the clock. */
  campaignStartMs: number;
  /**
   * Earliest start for the NEXT same-campaign batch at the same stage on
   * this reactor. Equals startMs + BCF (may be before cycleEndMs when
   * BCF < BCT — same-campaign batches then overlap on the reactor).
   * Cross-campaign slots use cycleEndMs + pcoMs instead (PCO path).
   * Stored here so checkPredecessor doesn't need to recompute it.
   */
  nextSameCampaignStartMs: number;
}

/** Maximum continuous campaign duration before a forced campaign cleaning. */
const CAMPAIGN_MAX_MS = 34 * 24 * 3600 * 1000;

/**
 * PCO-minimisation: how far into the future we push a candidate batch when
 * it would cause a PCO on a reactor whose current campaign still has batches
 * remaining. 90 days is large enough that the scheduler always prefers to
 * finish the active campaign first. If the active campaign is genuinely blocked
 * for longer than this horizon, the switch is allowed (preventing starvation).
 */
const CAMPAIGN_SWITCH_PENALTY_MS = 90 * 24 * 3600 * 1000;

/**
 * Ordering offset that puts a ready API (final-stage) campaign ahead of every
 * intermediate candidate, so its whole run is reserved before other bookings
 * can cut into it. Larger than any realistic span of plan timestamps.
 */
const API_CAMPAIGN_PRIORITY_MS = 1e15;

/**
 * Equipment-availability sequencer — TRAIN model + PCO + 30-day campaign cap.
 *
 * Each batch occupies the WHOLE reactor pool simultaneously. `stage.reactorPool`
 * is an equipment TRAIN — every reactor in it is booked for the batch's cycle;
 * a batch can NOT run on a subset. The number of reactors booked per batch
 * equals the pool size.
 *
 * SUBSTITUTION RULE (BMR-defined): against each primary reactor (= one train
 * "position") the user may list optional substitutes in
 * `stage.reactorSubstitutes` (Stages tab). When a primary is busy at the
 * candidate start, that position is filled by its first free substitute
 * instead — the train still books the full count, just with a spare standing
 * in for one position. No automatic spec-matching (capacity / MOC / agitator)
 * is applied — the user takes responsibility for suitability.
 *
 *   pool = [R101, R102, R103]  (train of 3), BCT = 72h
 *      → B1 books R101 + R102 + R103 together [0, 72]
 *        B2 waits until all three are free again [72, 144]
 *        (a substitute may replace any one of them if it's busy at t)
 *
 * Constraints (provably never violated):
 *   1. No reactor clash: a reactor's [start, cycleEnd] windows are
 *      non-overlapping per reactor.
 *   2. Input-material gate (cumulative mass balance): to start batch K of a
 *      stage S, EACH predecessor in `inputStageIds` must have accumulated
 *      enough APPROVED output — cumulative ≥ K × S.inputKgPerBatch — where
 *      "approved" means the predecessor batch's analysis (QC) window has
 *      ended. One large upstream batch can feed several downstream batches,
 *      or several upstream batches accumulate to feed one. This replaces the
 *      old 1:1 "batch B waits for predecessor batch B" rule and is why the
 *      engine uses LIST SCHEDULING (book whichever ready batch starts
 *      earliest) instead of a fixed round-robin: a downstream batch is never
 *      placed before the upstream batches that supply it.
 *   3. Sequence ordering: when two ready batches could start at the same
 *      time, ties break by `api.productionSequence` (lower = earlier) so the
 *      planner runs API campaigns on a shared cleanroom in the user-defined
 *      order, then by API id + topological order. APIs without an explicit
 *      sequence keep the legacy id-alphabetical order.
 *   4. BCF cadence: same-stage consecutive batches respect
 *      start_n - start_(n-1) >= BCF (cross-reactor; tracked per stage in
 *      stageLastBatchStart).
 *   5. PCO: when a reactor switches from one (apiId, stageId) campaign to a
 *      different one, the new batch's start must be
 *      >= prev.cycleEnd + newStage.pcoHours.
 *   6. Campaign cap: even within the SAME campaign, a continuous run on a
 *      reactor cannot exceed 30 days. Triggers a campaign-cleaning gap
 *      (= the stage's pcoHours) and resets the clock. Tagged separately so
 *      the Gantt can colour it green vs PCO yellow.
 *
 * Reactor analysis windows (analysisHours) DO NOT lock the reactor — they
 * only delay the next stage of the SAME API.
 */
function runSchedulerPass(
  apis: API[],
  reactors: Reactor[],
  planWindow: PlanWindow | undefined,
  reservations: RunReservation[]
): ScheduleResult {
  // Per-API plan windows are authoritative now; the project-level planWindow
  // arg is used only to anchor the weekly-occupancy heatmap range. We derive
  // it from min(start)/max(end) across API windows, falling back to FY.
  const apiStartMs = (a: API): number =>
    a.window && Number.isFinite(a.window.startMs)
      ? a.window.startMs
      : FY_START_MS;
  const apiEndMs = (a: API): number =>
    a.window && Number.isFinite(a.window.endMs)
      ? a.window.endMs
      : FY_END_MS;
  const projectStart =
    planWindow && Number.isFinite(planWindow.startMs)
      ? planWindow.startMs
      : apis.length > 0
      ? Math.min(...apis.map(apiStartMs))
      : FY_START_MS;
  const projectEnd =
    planWindow && Number.isFinite(planWindow.endMs)
      ? planWindow.endMs
      : apis.length > 0
      ? Math.max(...apis.map(apiEndMs))
      : FY_END_MS;
  // Used by the weekly occupancy heatmap (not authoritative for inFY).
  const windowStart = projectStart;
  const windowEnd = projectEnd;
  // ─ BMR substitute expansion ──────────────────────────────────────────────
  // Build the effective candidate pool for a stage:
  //   primary_1, sub_1a, sub_1b, …, primary_2, sub_2a, …
  // Substitutes are the user-defined ordered list from stage.reactorSubstitutes.
  // No automatic spec-matching. Reactors absent from the master list are
  // skipped silently (guards against stale IDs after reactor deletions).
  const reactorById = new Map(reactors.map((r) => [r.id, r]));
  function expandPool(
    explicit: string[],
    substitutes: Record<string, string[]> | undefined
  ): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const rid of explicit) {
      if (!reactorById.has(rid)) continue;
      if (!seen.has(rid)) {
        seen.add(rid);
        out.push(rid); // primary always comes first
      }
      const subs = substitutes?.[rid] ?? [];
      for (const sub of subs) {
        if (!reactorById.has(sub)) continue; // unknown reactor — skip
        if (!seen.has(sub)) {
          seen.add(sub);
          out.push(sub); // substitute in declared priority order
        }
      }
    }
    return out;
  }

  const reactorBookings = new Map<string, BookedSlot[]>();
  const reactorLoadHours = new Map<string, number>();
  const reactorBatchCount = new Map<string, number>();
  reactors.forEach((r) => {
    reactorBookings.set(r.id, []);
    reactorLoadHours.set(r.id, 0);
    reactorBatchCount.set(r.id, 0);
  });

  /**
   * Last committed (apiId, stageId) campaign per reactor.
   * Used by the PCO-minimisation heuristic: when a candidate batch would
   * cause a PCO on a reactor whose current campaign still has batches
   * remaining, its effective start is inflated by CAMPAIGN_SWITCH_PENALTY_MS
   * so the scheduler finishes the active campaign before switching.
   */
  const reactorActiveCampaign = new Map<
    string,
    { apiId: string; stageId: string } | null
  >(reactors.map((r) => [r.id, null]));

  // ─ Maintenance windows ───────────────────────────────────────────────────
  // Pre-compute unavailability windows per reactor:
  //   1. PM windows: every 90 days from pmFirstDateMs, lasting pmDurationDays.
  //   2. Building maintenance (Cleanroom reactors only): every 90 days from
  //      buildingMaintenanceFirstDateMs, lasting 2 days (the reactor is in a
  //      cleanroom whose building maintenance blocks it).
  // Windows are sorted by startMs for efficient scan.
  interface MaintWindow { startMs: number; endMs: number; }
  const PM_INTERVAL_MS = 90 * 24 * 3600 * 1000;
  const BM_DURATION_MS = 2 * 24 * 3600 * 1000;

  function buildPeriodicWindows(
    firstMs: number,
    durationMs: number,
    rangeStart: number,
    rangeEnd: number
  ): MaintWindow[] {
    const out: MaintWindow[] = [];
    // Find first occurrence that could intersect [rangeStart, rangeEnd]
    let t = firstMs;
    if (t + durationMs <= rangeStart) {
      const skip = Math.floor((rangeStart - (t + durationMs)) / PM_INTERVAL_MS);
      t += (skip + 1) * PM_INTERVAL_MS;
    }
    while (t < rangeEnd) {
      out.push({ startMs: t, endMs: t + durationMs });
      t += PM_INTERVAL_MS;
    }
    return out;
  }

  const reactorMaintWindows = new Map<string, MaintWindow[]>();
  // First pass: PM windows per reactor
  reactors.forEach((r) => {
    const windows: MaintWindow[] = [];
    if (r.pmFirstDateMs != null && Number.isFinite(r.pmFirstDateMs)) {
      const durMs = (r.pmDurationDays ?? 7) * 24 * 3600 * 1000;
      windows.push(...buildPeriodicWindows(r.pmFirstDateMs, durMs, windowStart, windowEnd + durMs));
    }
    reactorMaintWindows.set(r.id, windows);
  });

  // Second pass: building maintenance for Cleanroom reactors.
  // The building maintenance date is stored per-reactor but represents the
  // block-level schedule — only the FIRST Cleanroom reactor in a block that
  // has a date set is used to generate the windows for all reactors in that block.
  const blockBmWindows = new Map<string, MaintWindow[]>();
  reactors.forEach((r) => {
    if (r.reactorClass !== "CL") return;
    if (!r.productionBlock || !r.buildingMaintenanceFirstDateMs) return;
    if (blockBmWindows.has(r.productionBlock)) return; // already computed
    blockBmWindows.set(
      r.productionBlock,
      buildPeriodicWindows(r.buildingMaintenanceFirstDateMs, BM_DURATION_MS, windowStart, windowEnd + BM_DURATION_MS)
    );
  });

  // Merge building maintenance windows into Cleanroom reactors
  reactors.forEach((r) => {
    if (r.reactorClass !== "CL" || !r.productionBlock) return;
    const bmWins = blockBmWindows.get(r.productionBlock);
    if (!bmWins || bmWins.length === 0) return;
    const existing = reactorMaintWindows.get(r.id) ?? [];
    // Merge and sort by startMs
    const merged = [...existing, ...bmWins].sort((a, b) => a.startMs - b.startMs);
    reactorMaintWindows.set(r.id, merged);
  });

  // Inter-stage transfer buffer between consecutive stages of the SAME
  // batch. Set to 0 for the user's pipeline spec where stage N+1's slot
  // starts exactly at stage N's slot end. (Was 4h previously to model
  // material transfer + QC release; users who want that can set the
  // upstream stage's analysisHours instead, which is per-stage configurable.)
  const INTER_STAGE_BUFFER_HOURS = 0;

  const allBatches: BatchScheduleEntry[] = [];
  let clashCount = 0;

  // Priority sort dropped — APIs are processed in stable id-alphabetical
  // order. Round-robin across APIs ensures fair scheduling.
  const apisInOrder = [...apis].sort((a, b) => a.id.localeCompare(b.id));

  // Topological order of stages PER API. Falls back to stageNo order if
  // the DAG is cyclic (validation surfaces that elsewhere; the scheduler
  // never crashes). For a clean linear chain this is identical to the
  // old `[...api.stages].sort((a,b) => a.stageNo - b.stageNo)`.
  const apiTopoStages = new Map<string, StageMaster[]>();
  apis.forEach((a) => {
    const byId = new Map(a.stages.map((s) => [s.id, s]));
    const ordered = topologicalStageOrder(a.stages)
      .map((id) => byId.get(id))
      .filter((s): s is StageMaster => !!s);
    apiTopoStages.set(a.id, ordered);
  });

  // ─ Sequence + predecessor lookups (for the per-round work-item sort) ──
  // stageById: any stage by id. predStagesById: each stage's same-API
  // predecessor stage objects (resolved from inputStageIds). sequenceOf:
  // the user-defined per-API production sequence (set in the APIs tab), or a
  // sentinel that sorts last so unsequenced APIs keep the legacy id order.
  const stageById = new Map<string, StageMaster>();
  apis.forEach((a) => a.stages.forEach((s) => stageById.set(s.id, s)));
  const predStagesById = new Map<string, StageMaster[]>();
  apis.forEach((a) =>
    a.stages.forEach((s) => {
      const preds = (Array.isArray(s.inputStageIds) ? s.inputStageIds : [])
        .map((id) => stageById.get(id))
        .filter((x): x is StageMaster => !!x);
      predStagesById.set(s.id, preds);
    })
  );

  // ─ ASAP / revenue-first scheduling ────────────────────────────────────────
  // Every stage is scheduled FORWARD from its API window start (or its own
  // First Batch Start date, if set). Intermediates start as soon as equipment
  // allows, and each final-API batch starts the moment enough intermediate has
  // cleared QC (the material gate below) — so finished API is released,
  // dispatched and invoiced as early as possible. There is no window-end
  // alignment.

  const NO_SEQUENCE = Number.MAX_SAFE_INTEGER;
  const sequenceOf = (api: API): number =>
    typeof api.productionSequence === "number" &&
    Number.isFinite(api.productionSequence)
      ? api.productionSequence
      : NO_SEQUENCE;
  const apiIndexById = new Map(apisInOrder.map((a, i) => [a.id, i]));

  // ─ Seq-priority run reservations (see runScheduler) ─────────────────────
  // A reservation keeps a sequenced API's continuous API run free of products
  // that come LATER in the same block's production sequence. The owning API,
  // earlier-sequenced APIs and unsequenced APIs are not affected.
  const apiById = new Map(apis.map((a) => [a.id, a]));
  const blockOfApi = (() => {
    const rb = buildReactorBlockMap(reactors);
    return new Map(apis.map((a) => [a.id, resolveApiBlock(a, rb)]));
  })();
  const reservationsByReactor = new Map<string, RunReservation[]>();
  for (const rv of reservations)
    for (const rid of rv.reactorIds)
      reservationsByReactor.set(rid, [...(reservationsByReactor.get(rid) ?? []), rv]);
  // ─ User-set stage run order per reactor (Gantt pop-up), strict ──────────
  // seqGates: reactor → stage → stages that must finish on that reactor
  // first. stageWaitsFor: stage → all stages it waits for (any reactor);
  // seqFollowers: stage → stages waiting for it (to re-check on booking).
  const seqGates = buildSequenceGates(reactors, apis);
  const stageWaitsFor = new Map<string, Set<string>>();
  const seqFollowers = new Map<string, Set<string>>();
  seqGates.forEach((perStage) =>
    perStage.forEach((before, sid) => {
      const w = stageWaitsFor.get(sid) ?? new Set<string>();
      before.forEach((b) => {
        w.add(b);
        seqFollowers.set(b, (seqFollowers.get(b) ?? new Set<string>()).add(sid));
      });
      stageWaitsFor.set(sid, w);
    })
  );

  const reservationBlocks = (rv: RunReservation, apiId: string): boolean => {
    if (apiId === rv.apiId) return false;
    const api = apiById.get(apiId);
    if (!api) return false;
    const seq = sequenceOf(api);
    if (seq === NO_SEQUENCE || seq <= rv.seq) return false;
    return blockOfApi.get(apiId) === rv.block;
  };

  // Per-stage APPROVED-output timeline: each stage's booked-batch analysisEnd
  // (= QC-done) times, kept SORTED ascending. The material gate reads the
  // m-th element to learn when cumulative approved output crosses a threshold
  // (see materialReadyTime). Sorted insert happens in commitBatch.
  const stageBatchAnalysisEnds = new Map<string, number[]>();
  apis.forEach((a) =>
    a.stages.forEach((s) => stageBatchAnalysisEnds.set(s.id, []))
  );


  // Cycle gate (cross-reactor): for each stage, the last booked batch's start.
  // The next batch of the same stage cannot start before
  // `stageLastBatchStart + BCF`, regardless of which reactor it lands on.
  // Analysis runs off-reactor and never blocks the next charge. -Infinity means no batch booked yet for this stage.
  const stageLastBatchStart = new Map<string, number>();

  /**
   * Decide what cleaning (if any) is required when we want to book a new
   * slot at time `t` on reactor R, given R's current sorted slot list.
   *
   * Returns:
   *   - kind: 'none' | 'pco' | 'campaign'
   *   - earliestStart: minimum start time on R that satisfies the cleaning
   *                    requirement implied by the predecessor (could be
   *                    `t` unchanged if no predecessor or no cleaning).
   *
   * `kind === 'campaign'` is set only when the same campaign has been
   * running on R for more than CAMPAIGN_MAX_MS (measured from the
   * predecessor's `campaignStartMs`).
   */
  function checkPredecessor(
    slots: BookedSlot[],
    t: number,
    newApiId: string,
    newStageId: string,
    newPcoMs: number
  ): { kind: "none" | "pco" | "campaign"; earliestStart: number } {
    // Walk forward to find the slot with the largest cycleEndMs <= t.
    let pred: BookedSlot | null = null;
    for (const slot of slots) {
      if (slot.cycleEndMs <= t) {
        if (!pred || slot.cycleEndMs > pred.cycleEndMs) pred = slot;
      } else {
        break;
      }
    }
    if (!pred) return { kind: "none", earliestStart: t };
    const sameCampaign =
      pred.apiId === newApiId && pred.stageId === newStageId;
    if (!sameCampaign) {
      return {
        kind: "pco",
        earliestStart: Math.max(t, pred.cycleEndMs + newPcoMs),
      };
    }
    // Same campaign — check the 30-day cap.
    const campaignAge = t - pred.campaignStartMs;
    if (campaignAge > CAMPAIGN_MAX_MS) {
      return {
        kind: "campaign",
        earliestStart: Math.max(t, pred.cycleEndMs + newPcoMs),
      };
    }
    // Same campaign, within 30-day cap.
    // Next start = previous start + BCF ("start₁ + BCF = start₂").
    return {
      kind: "none",
      earliestStart: Math.max(t, pred.nextSameCampaignStartMs),
    };
  }

  /**
   * Per-reactor availability probe at a candidate start time `t`. Reports
   * whether reactor `rid` can host a [t, t+cycleMs) booking — honouring its
   * existing occupancy, the successor-PCO gap, maintenance windows, and the
   * predecessor cleaning requirement. When it can't, `nextTry` is the earliest
   * later time worth retrying for THIS reactor.
   */
  function reactorReadyAt(
    rid: string,
    t: number,
    cycleMs: number,
    newApiId: string,
    newStageId: string,
    newPcoMs: number
  ): { ok: boolean; kind: "none" | "pco" | "campaign"; nextTry: number } {
    const slots = reactorBookings.get(rid)!;
    const maintWins = reactorMaintWindows.get(rid) ?? [];
    let advance = t;
    // True when a batch of the SAME campaign is still running on R at t —
    // the new batch then simply continues that campaign (no cleaning).
    let overlapsSameCampaign = false;

    // Same-campaign batches are charged every BCF and may overlap on the
    // reactor (BCF < BCT); they only need start spacing >= BCF. Any other
    // campaign needs the reactor free, plus PCO before a later slot.
    // Slots can overlap, so scan all of them (no early break).
    for (const slot of slots) {
      const sameCampaign =
        slot.apiId === newApiId && slot.stageId === newStageId;
      if (slot.cycleEndMs <= t) continue;
      if (sameCampaign) {
        const slotBcf = slot.nextSameCampaignStartMs - slot.startMs;
        if (t >= slot.nextSameCampaignStartMs) {
          if (slot.startMs < t + cycleMs) overlapsSameCampaign = true;
          continue;
        }
        if (t + slotBcf <= slot.startMs) continue;
        const retry = Math.max(slot.nextSameCampaignStartMs, t + 1);
        if (retry > advance) advance = retry;
        continue;
      }
      if (slot.startMs >= t + cycleMs) {
        const requiredEnd = slot.startMs - slot.pcoMs;
        if (t + cycleMs > requiredEnd && slot.cycleEndMs > advance)
          advance = slot.cycleEndMs;
        continue;
      }
      // Different-campaign slot overlaps [t, t+cycleMs)
      if (slot.cycleEndMs > advance) advance = slot.cycleEndMs;
    }
    if (advance > t) return { ok: false, kind: "none", nextTry: advance };

    for (const mw of maintWins) {
      if (mw.endMs <= t) continue;
      if (mw.startMs >= t + cycleMs) break;
      if (mw.endMs > advance) advance = mw.endMs;
      break;
    }
    if (advance > t) return { ok: false, kind: "none", nextTry: advance };

    // User-set stage order on this reactor: start only after every earlier
    // stage's bookings here have finished (its changeover follows via PCO).
    const mustFollow = seqGates.get(rid)?.get(newStageId);
    if (mustFollow)
      for (const slot of slots)
        if (mustFollow.has(slot.stageId) && slot.cycleEndMs > advance)
          advance = slot.cycleEndMs;
    if (advance > t) return { ok: false, kind: "none", nextTry: advance };

    // Seq priority: a higher-priority API's reserved run window is closed to
    // lower-priority products — including the PCO the API needs before its
    // run and the PCO the other product needs after it.
    for (const rv of reservationsByReactor.get(rid) ?? []) {
      if (!reservationBlocks(rv, newApiId)) continue;
      // An explicit user order that puts this stage first on the reactor wins.
      if (seqGates.get(rid)?.get(rv.stageId)?.has(newStageId)) continue;
      const reopen = rv.endMs + newPcoMs;
      if (t < reopen && t + cycleMs > rv.startMs - rv.pcoMs && reopen > advance)
        advance = reopen;
    }
    if (advance > t) return { ok: false, kind: "none", nextTry: advance };

    if (overlapsSameCampaign) return { ok: true, kind: "none", nextTry: t };

    const pred = checkPredecessor(slots, t, newApiId, newStageId, newPcoMs);
    if (pred.earliestStart > t)
      return { ok: false, kind: pred.kind, nextTry: pred.earliestStart };
    return { ok: true, kind: pred.kind, nextTry: t };
  }

  const STRONGER: Record<"none" | "pco" | "campaign", number> = {
    none: 0,
    pco: 1,
    campaign: 2,
  };

  /**
   * TRAIN model: a batch occupies the WHOLE reactor pool simultaneously — the
   * pool is an equipment train, not a set of interchangeable single reactors.
   * `positions` has one entry per primary reactor; each entry is
   * `[primary, ...substitutes]`. A position is filled by its primary when
   * free, else its first free substitute. ALL positions must be filled with
   * DISTINCT reactors at the SAME start time, or the batch waits.
   *
   * Returns the chosen reactor set (one per position) and the strongest
   * cleaning kind across them (campaign > pco > none).
   */
  function findTrainSlot(
    positions: string[][],
    earliest: number,
    cycleMs: number,
    newApiId: string,
    newStageId: string,
    newPcoMs: number
  ): { startMs: number; reactors: string[]; cleaningKind: "none" | "pco" | "campaign" } {
    let t = earliest;
    for (let safety = 0; safety < 5000; safety++) {
      const ready = new Map<
        string,
        { ok: boolean; kind: "none" | "pco" | "campaign"; nextTry: number }
      >();
      const probe = (rid: string) => {
        let r = ready.get(rid);
        if (!r) {
          r = reactorReadyAt(rid, t, cycleMs, newApiId, newStageId, newPcoMs);
          ready.set(rid, r);
        }
        return r;
      };

      const used = new Set<string>();
      const chosen: string[] = [];
      let cleaningKind: "none" | "pco" | "campaign" = "none";
      let nextTry = Infinity;
      let allFilled = true;

      for (const pos of positions) {
        let filled = false;
        for (const rid of pos) {
          if (used.has(rid)) continue;
          const r = probe(rid);
          if (r.ok) {
            used.add(rid);
            chosen.push(rid);
            if (STRONGER[r.kind] > STRONGER[cleaningKind]) cleaningKind = r.kind;
            filled = true;
            break;
          }
          if (r.nextTry > t && r.nextTry < nextTry) nextTry = r.nextTry;
        }
        if (!filled) allFilled = false;
      }

      if (allFilled && chosen.length === positions.length) {
        return { startMs: t, reactors: chosen, cleaningKind };
      }
      if (!Number.isFinite(nextTry) || nextTry <= t) break; // can't progress
      t = nextTry;
    }
    // Safety fallback: book the primaries regardless (clash-counted downstream).
    return {
      startMs: t,
      reactors: positions.map((p) => p[0]),
      cleaningKind: "none",
    };
  }

  /** Insert a booking into a reactor's sorted slot list (by startMs). */
  function insertSorted(slots: BookedSlot[], slot: BookedSlot): void {
    let i = slots.length;
    while (i > 0 && slots[i - 1].startMs > slot.startMs) i--;
    slots.splice(i, 0, slot);
  }

  /**
   * Compute the campaignStartMs for a freshly-booked slot on reactor R.
   * Continues the predecessor's campaign clock if (a) same campaign and
   * (b) the gap stayed within CAMPAIGN_MAX_MS. Otherwise this slot starts
   * a new campaign at its own startMs.
   */
  function deriveCampaignStart(
    slots: BookedSlot[],
    newStartMs: number,
    newApiId: string,
    newStageId: string
  ): number {
    let pred: BookedSlot | null = null;
    for (const slot of slots) {
      if (slot.cycleEndMs <= newStartMs) {
        if (!pred || slot.cycleEndMs > pred.cycleEndMs) pred = slot;
      } else {
        break;
      }
    }
    if (
      pred &&
      pred.apiId === newApiId &&
      pred.stageId === newStageId &&
      newStartMs - pred.campaignStartMs <= CAMPAIGN_MAX_MS
    ) {
      return pred.campaignStartMs;
    }
    // A same-campaign batch still running on R (BCF < BCT overlap) carries
    // the campaign clock forward too.
    for (const slot of slots) {
      if (
        slot.apiId === newApiId &&
        slot.stageId === newStageId &&
        slot.startMs <= newStartMs &&
        slot.cycleEndMs > newStartMs &&
        newStartMs - slot.campaignStartMs <= CAMPAIGN_MAX_MS
      ) {
        return slot.campaignStartMs;
      }
    }
    return newStartMs;
  }

  type CleanKind = "none" | "pco" | "campaign";

  // ─ Per-stage scheduling runtime ──────────────────────────────────────────
  // One record per schedulable stage. `booked` advances as batches are placed.
  // Hour fields are pre-converted to ms once. `effectivePool` already folds in
  // the BMR substitutes. Stages with 0 planned batches or an empty pool are
  // dropped here (they can never be booked).
  interface StageRT {
    api: API;
    stage: StageMaster;
    topoIndex: number;
    planned: number;
    booked: number;
    bctMs: number;
    bcfMs: number;
    cycleMs: number;
    analysisMs: number;
    pcoMs: number;
    inputPerBatch: number;
    /** Union of every reactor this stage could touch (primaries + subs).
     *  Used only for the sharers-invalidation index. */
    effectivePool: string[];
    /** TRAIN positions: one entry per primary reactor = [primary, ...subs].
     *  Every batch books one reactor per position simultaneously. */
    trainPositions: string[][];
    apiStart: number;
    apiEnd: number;
    /** Earliest start floor for this stage = stage.firstBatchStartMs when set,
     *  else apiStart. Quarter boundaries still use apiStart/apiEnd. */
    firstStartMs: number;
    /** Campaign mode (api.campaignsPerYear > 0). */
    campaignMode: boolean;
    /** Final / product stage (no stage of the API consumes it). */
    isSink: boolean;
    /** Campaign mode: batches per campaign for THIS stage (even split). */
    campaignSizes: number[];
    /** Campaign mode: target quarter (0..3) per campaign. */
    campaignTargets: number[];
    /** Campaign mode: start of each campaign's target quarter (unclamped) —
     *  the same value for the same quarter of the same year across APIs. */
    campaignKeys: number[];
    /** Campaign mode: each campaign's target quarter, clamped to the window. */
    campaignWindows: { startMs: number; endMs: number }[];
    /** Cleanroom / production block of the API (for the quarter sequence). */
    block: string;
    /** Campaign mode: start of the LAST booked batch of each campaign. */
    campaignLastStart: number[];
  }

  const bufferMs = hoursToMs(INTER_STAGE_BUFFER_HOURS);
  const reactorBlockMap = buildReactorBlockMap(reactors);
  const stageRTs: StageRT[] = [];
  for (const api of apisInOrder) {
    const apiStart = apiStartMs(api);
    const apiEnd = apiEndMs(api);
    const campaignMode = isCampaignMode(api);
    // Camp/yr is per fiscal year: the campaigns repeat in every year of the
    // API window (4/yr over 3 years = 12 campaigns).
    const slots = campaignMode ? campaignSlots(api, apiStart, apiEnd).slots : [];
    const nCampaigns = slots.length;
    const sinks = sinkStageIds(api);
    const campaignTargets = slots.map((s) => s.quarter);
    const campaignKeys = slots.map((s) => s.key);
    const campaignWindows = slots.map((s) => ({ startMs: s.startMs, endMs: s.endMs }));
    const apiBlock = resolveApiBlock(api, reactorBlockMap);
    const stagesInOrder = apiTopoStages.get(api.id) ?? api.stages;
    stagesInOrder.forEach((stage, topoIndex) => {
      const planned = stage.plannedBatches;
      if (planned <= 0) return;
      // TRAIN positions: one per primary reactor that exists, each followed by
      // its (existing, distinct) substitutes. The batch books one reactor per
      // position simultaneously — the whole train is required.
      const trainPositions: string[][] = [];
      const seenPrimary = new Set<string>();
      for (const pid of stage.reactorPool) {
        if (!reactorById.has(pid) || seenPrimary.has(pid)) continue;
        seenPrimary.add(pid);
        const subs = (stage.reactorSubstitutes?.[pid] ?? []).filter(
          (sid) => reactorById.has(sid) && sid !== pid
        );
        trainPositions.push([pid, ...subs]);
      }
      if (trainPositions.length === 0) return;
      // Union of all reactors this stage might touch (for the sharers index).
      const effectivePool = Array.from(new Set(trainPositions.flat()));
      const bctMs = hoursToMs(
        typeof stage.bctHours === "number" && stage.bctHours > 0
          ? stage.bctHours
          : stage.bcfHours
      );
      stageRTs.push({
        api,
        stage,
        topoIndex,
        planned,
        booked: 0,
        bctMs,
        bcfMs: hoursToMs(stage.bcfHours),
        cycleMs: bctMs,
        analysisMs: hoursToMs(stage.analysisHours),
        pcoMs: hoursToMs(
          typeof stage.pcoHours === "number" && stage.pcoHours >= 0
            ? stage.pcoHours
            : 0
        ),
        inputPerBatch:
          typeof stage.inputKgPerBatch === "number" &&
          stage.inputKgPerBatch > 0
            ? stage.inputKgPerBatch
            : stage.batchSizeKg,
        effectivePool,
        trainPositions,
        apiStart,
        apiEnd,
        firstStartMs:
          typeof stage.firstBatchStartMs === "number" &&
          Number.isFinite(stage.firstBatchStartMs)
            ? stage.firstBatchStartMs
            : apiStart,
        campaignMode,
        isSink: sinks.has(stage.id),
        campaignSizes: campaignMode ? campaignSizes(planned, nCampaigns) : [],
        campaignTargets,
        campaignKeys,
        campaignWindows,
        block: apiBlock,
        campaignLastStart: campaignMode ? new Array(nCampaigns).fill(-Infinity) : [],
      });
    });
  }

  // MATERIAL GATE — cumulative mass balance.
  // To start batch K (= booked + 1) of a stage, EACH predecessor must have
  // accumulated enough APPROVED output: cumulative ≥ K × inputPerBatch.
  // "Approved" = the predecessor batch's analysisEnd has been reached (QC
  // done). Each predecessor batch contributes its stage's batchSizeKg, so the
  // number of predecessor batches needed is m = ⌈required / predOutputPerBatch⌉
  // and the gate is that predecessor's m-th approved analysisEnd. The arrays
  // in `stageBatchAnalysisEnds` are kept sorted ascending so element m-1 is the
  // m-th approval time.
  //   • returns the latest material-ready time across predecessors, or
  //   • null when a predecessor hasn't booked m batches YET (book it first), or
  //   • (fallback mode) the predecessor's LAST approval when it can never
  //     supply m batches — avoids a deadlock on a cascade-rounding shortfall.
  const materialReadyTime = (
    rt: StageRT,
    fallback: boolean,
    K: number = rt.booked + 1 // 1-based batch number to gate
  ): number | null => {
    const preds = predStagesById.get(rt.stage.id) ?? [];
    if (preds.length === 0) return rt.firstStartMs;
    const required = K * rt.inputPerBatch;
    let matTime = rt.firstStartMs;
    for (const P of preds) {
      const outPer =
        typeof P.batchSizeKg === "number" && P.batchSizeKg > 0
          ? P.batchSizeKg
          : 1;
      const m = Math.max(1, Math.ceil(required / outPer));
      const ends = stageBatchAnalysisEnds.get(P.id) ?? [];
      if (ends.length < m) {
        if (!fallback) return null; // wait until predecessor books more
        if (ends.length === 0) continue; // nothing yet — leave at apiStart
        const last = ends[ends.length - 1];
        if (last > matTime) matTime = last;
        continue;
      }
      const perP = ends[m - 1];
      if (perP > matTime) matTime = perP;
    }
    return matTime;
  };

  // Probe the stage's TRAIN for the earliest feasible slot ≥ earliest where
  // the whole pool can be booked simultaneously, honouring reactor occupancy +
  // PCO/campaign cleaning + maintenance. Pure — mutates no booking state.
  const findBestSlot = (
    rt: StageRT,
    earliest: number
  ): { startMs: number; reactors: string[]; cleaningKind: CleanKind } => {
    const probe = findTrainSlot(
      rt.trainPositions,
      earliest,
      rt.cycleMs,
      rt.api.id,
      rt.stage.id,
      rt.pcoMs
    );
    return {
      startMs: probe.startMs,
      reactors: probe.reactors,
      cleaningKind: probe.cleaningKind,
    };
  };

  // ─ Campaign mode helpers ───────────────────────────────────────────────
  /** 0-based campaign index of the stage's 0-based batch index `k`. */
  const campaignOf = (rt: StageRT, k: number): number =>
    campaignIndexOfBatch(k, rt.campaignSizes);

  /** Traceability fields stamped on every batch. */
  const campaignFieldsOf = (
    rt: StageRT,
    k: number,
    startMs: number
  ): Pick<
    BatchScheduleEntry,
    "campaignNo" | "targetQuarter" | "targetStartMs" | "targetEndMs" | "quarter"
  > => {
    const quarter = quarterIndexIn(startMs, rt.apiStart, rt.apiEnd);
    if (!rt.campaignMode || rt.campaignSizes.length === 0) return { quarter };
    const c = campaignOf(rt, k);
    return {
      campaignNo: c + 1,
      targetQuarter: rt.campaignTargets[c] ?? 0,
      targetStartMs: rt.campaignWindows[c]?.startMs,
      targetEndMs: rt.campaignWindows[c]?.endMs,
      quarter,
    };
  };

  /**
   * Campaign floor: a FINAL-stage batch may not start before the start of its
   * campaign's target quarter (in that campaign's fiscal year), which is what
   * spreads the campaigns over the quarters of every year in the window. Intermediate stages have no floor — they run as early as material
   * and equipment allow (earliest intermediate completion).
   */
  const campaignFloorOf = (rt: StageRT): number => {
    if (!rt.campaignMode || !rt.isSink || rt.campaignSizes.length === 0) return -Infinity;
    const c = campaignOf(rt, rt.booked);
    return rt.campaignWindows[c]?.startMs ?? -Infinity;
  };

  /**
   * User-defined quarter sequence (api.quarterSequence) inside a cleanroom /
   * block. For a FINAL-stage batch whose campaign targets quarter q, every
   * other campaign-mode API of the same block with a LOWER rank in q must
   * have booked all of its q-campaign batches first; this batch may then not
   * start before the last of those batches started. Returns that floor, or
   * null when an earlier-ranked campaign is still unbooked (wait).
   */
  const sinkRTsByBlock = new Map<string, StageRT[]>();
  const sequenceGateOf = (rt: StageRT): number | null => {
    if (!rt.campaignMode || !rt.isSink || rt.booked >= rt.planned || rt.campaignSizes.length === 0)
      return -Infinity;
    const c0 = campaignOf(rt, rt.booked);
    const q = rt.campaignTargets[c0] ?? 0;
    const key = rt.campaignKeys[c0];
    const rank = quarterRankOf(rt.api, q);
    if (rank === null) return -Infinity;
    let floor = -Infinity;
    for (const o of sinkRTsByBlock.get(rt.block) ?? []) {
      if (o.api.id === rt.api.id) continue;
      const oRank = quarterRankOf(o.api, q);
      if (oRank === null || oRank >= rank) continue;
      let cum = 0;
      for (let c = 0; c < o.campaignSizes.length; c++) {
        cum += o.campaignSizes[c];
        // Same quarter of the same fiscal year only.
        if (o.campaignKeys[c] !== key || o.campaignSizes[c] === 0) continue;
        if (o.booked < cum) return null; // earlier-sequenced campaign not booked yet
        floor = Math.max(floor, o.campaignLastStart[c]);
      }
    }
    return floor;
  };

  // Commit a batch: book the WHOLE train (every reactor in the slot), update
  // load/usage counters per reactor, record the (sorted) approval time + last
  // start ONCE, and emit the BatchScheduleEntry.
  const commitBatch = (
    rt: StageRT,
    slot: { startMs: number; reactors: string[]; cleaningKind: CleanKind }
  ): void => {
    const { api, stage } = rt;
    const startMs = slot.startMs;
    const trainReactors = slot.reactors;
    const cleaningKind = slot.cleaningKind;
    const cycleEndMs = startMs + rt.cycleMs;
    const analysisEndMs = cycleEndMs + rt.analysisMs;
    const batchNo = rt.booked + 1;

    const bctHrs =
      typeof stage.bctHours === "number" && stage.bctHours > 0
        ? stage.bctHours
        : stage.bcfHours;

    let clash = false;
    for (const rid of trainReactors) {
      const chosenSlots = reactorBookings.get(rid)!;
      // Defensive clash check per train reactor.
      for (const s of chosenSlots) {
        if (s.cycleEndMs <= startMs) continue;
        if (s.startMs >= cycleEndMs) continue;
        if (
          s.apiId === api.id &&
          s.stageId === stage.id &&
          Math.abs(startMs - s.startMs) >= rt.bcfMs
        )
          continue; // same-campaign overlap at BCF cadence is allowed
        clash = true;
        break;
      }
      const campaignStartMs = deriveCampaignStart(
        chosenSlots,
        startMs,
        api.id,
        stage.id
      );
      insertSorted(chosenSlots, {
        startMs,
        endMs: analysisEndMs,
        cycleEndMs,
        nextSameCampaignStartMs: startMs + rt.bcfMs,
        apiId: api.id,
        stageId: stage.id,
        pcoMs: rt.pcoMs,
        campaignStartMs,
      });
      reactorLoadHours.set(rid, (reactorLoadHours.get(rid) ?? 0) + bctHrs);
      reactorBatchCount.set(rid, (reactorBatchCount.get(rid) ?? 0) + 1);
      // Track the active campaign on every train reactor for PCO-minimisation.
      reactorActiveCampaign.set(rid, { apiId: api.id, stageId: stage.id });
    }
    if (clash) clashCount++;

    // Sorted insert of this batch's approval time so the material gate can
    // read the m-th approval in O(1).
    const ends = stageBatchAnalysisEnds.get(stage.id)!;
    let qi = ends.length;
    while (qi > 0 && ends[qi - 1] > analysisEndMs) qi--;
    ends.splice(qi, 0, analysisEndMs);
    stageLastBatchStart.set(stage.id, startMs);

    const cleaningBeforeMs = cleaningKind === "none" ? 0 : rt.pcoMs;
    allBatches.push({
      batchId: `${stage.stageName.replace(/\s+/g, "")}#${String(batchNo).padStart(3, "0")}`,
      apiId: api.id,
      apiName: api.name,
      apiColor: api.color,
      stageId: stage.id,
      stageNo: stage.stageNo,
      stageName: stage.stageName,
      batchNo,
      reactorId: trainReactors[0],
      reactorIds: trainReactors,
      startMs,
      endMs: cycleEndMs,
      analysisEndMs,
      inFY: startMs >= rt.apiStart && cycleEndMs <= rt.apiEnd,
      clash,
      outputKg: stage.batchSizeKg,
      inputKg: rt.inputPerBatch,
      cleaningBeforeMs,
      cleaningType: cleaningKind,
      ...campaignFieldsOf(rt, rt.booked, startMs),
    });
    if (rt.campaignMode) {
      const c = campaignOf(rt, rt.booked);
      rt.campaignLastStart[c] = Math.max(rt.campaignLastStart[c] ?? -Infinity, startMs);
    }
    rt.booked++;
  };

  // Ranking between two stages: user priority first (lower = earlier), then
  // API order, then topological order, then id. Used by the deadlock fallback.
  const aWins = (a: StageRT, b: StageRT): boolean => {
    const sa = sequenceOf(a.api);
    const sb = sequenceOf(b.api);
    if (sa !== sb) return sa < sb;
    const ia = apiIndexById.get(a.api.id) ?? 0;
    const ib = apiIndexById.get(b.api.id) ?? 0;
    if (ia !== ib) return ia < ib;
    if (a.topoIndex !== b.topoIndex) return a.topoIndex < b.topoIndex;
    return a.stage.id < b.stage.id;
  };

  // Tie-break between two equally-early candidates: a final-API batch beats an
  // intermediate (finished API is what can be dispatched and invoiced), then
  // the aWins ranking.
  const tieWins = (a: StageRT, b: StageRT): boolean =>
    a.isSink !== b.isSink ? a.isSink : aWins(a, b);

  const bcfGateOf = (rt: StageRT): number => {
    const prev = stageLastBatchStart.get(rt.stage.id);
    // BCF cadence: start_n >= start_(n-1) + BCF. Reactor occupancy (BCT) is
    // enforced separately by findTrainSlot, so this gate must use BCF — not
    // the BCT slot length — or a BCF shorter than BCT is silently ignored.
    return prev !== undefined ? prev + rt.bcfMs : -Infinity;
  };

  // There is NO per-quarter cap: holding a batch back to a later quarter would
  // delay finished API (and revenue) while intermediate and equipment are
  // already available. Campaign mode places final-stage campaigns by their
  // target fiscal quarter instead (campaignFloorOf).

  type Cand = { startMs: number; reactors: string[]; cleaningKind: CleanKind } | null;

  // Invalidation indexes: which stages must be re-probed when a reactor is
  // booked (pool sharers) or when a stage produces another approved batch
  // (its successors may newly clear their material gate).
  const rtByStageId = new Map(stageRTs.map((rt) => [rt.stage.id, rt]));
  for (const rt of stageRTs) {
    if (!rt.campaignMode || !rt.isSink) continue;
    const arr = sinkRTsByBlock.get(rt.block);
    if (arr) arr.push(rt);
    else sinkRTsByBlock.set(rt.block, [rt]);
  }
  const sharersOfReactor = new Map<string, StageRT[]>();
  const successorsOfStage = new Map<string, StageRT[]>();
  for (const rt of stageRTs) {
    for (const rid of rt.effectivePool) {
      const arr = sharersOfReactor.get(rid);
      if (arr) arr.push(rt);
      else sharersOfReactor.set(rid, [rt]);
    }
    for (const P of predStagesById.get(rt.stage.id) ?? []) {
      const arr = successorsOfStage.get(P.id);
      if (arr) arr.push(rt);
      else successorsOfStage.set(P.id, [rt]);
    }
  }

  // Cached earliest-start candidate per stage. `dirty` holds stage ids whose
  // candidate must be recomputed before the next pick.
  const cand = new Map<string, Cand>();
  const dirty = new Set<string>(stageRTs.map((rt) => rt.stage.id));

  const recompute = (rt: StageRT): void => {
    if (rt.booked >= rt.planned) {
      cand.set(rt.stage.id, null);
      return;
    }
    const matTime = materialReadyTime(rt, false);
    if (matTime === null) {
      cand.set(rt.stage.id, null);
      return;
    }
    // User-set reactor order: wait until every earlier stage is fully booked.
    for (const sid of stageWaitsFor.get(rt.stage.id) ?? []) {
      const other = rtByStageId.get(sid);
      if (other && other.booked < other.planned) {
        cand.set(rt.stage.id, null);
        return;
      }
    }
    const seqGate = sequenceGateOf(rt);
    if (seqGate === null) {
      cand.set(rt.stage.id, null); // waits for an earlier-sequenced campaign
      return;
    }
    const floors = Math.max(
      rt.firstStartMs,
      bcfGateOf(rt),
      campaignFloorOf(rt),
      seqGate
    );
    if (rt.isSink) {
      cand.set(rt.stage.id, apiCampaignSlot(rt, floors));
      return;
    }
    // Intermediate (ASAP): the batch starts as soon as its material is
    // QC-released, its BCF cadence allows and a reactor train is free.
    cand.set(rt.stage.id, findBestSlot(rt, Math.max(matTime + bufferMs, floors)));
  };

  // ─ API stage: one campaign in one shot ─────────────────────────────────────
  // A final (API) stage campaign runs back-to-back at BCF cadence with no gaps.
  // It waits until every intermediate batch the campaign needs is booked, then
  // starts at the latest of
  //   release(material for batch j) − j × BCF      for j = 0 … n−1
  // so the LAST API batch starts right when the last intermediate it needs is
  // QC-released — the earliest finish that keeps the campaign continuous. The
  // API reactors must also be free of other products for the whole run; if
  // not, the run moves past the conflicting booking. Maintenance and the
  // 34-day campaign cleaning still interrupt a run where they fall.

  /** 1-based number of the last batch in the campaign that batch index k (0-based) belongs to. */
  const campaignEndOf = (rt: StageRT, k: number): number => {
    if (!rt.campaignMode) return rt.planned; // no Camp/yr → one campaign
    const c = campaignOf(rt, k);
    let acc = 0;
    for (let i = 0; i <= c; i++) acc += rt.campaignSizes[i] ?? 0;
    return Math.min(rt.planned, acc);
  };

  /**
   * Latest cycle end of another product's booking that would interrupt a run
   * of this stage on `reactors` over [startMs, runEndMs) (its PCO included),
   * or null when the reactors are free for the whole run.
   */
  const runConflictEnd = (
    rt: StageRT,
    reactors: string[],
    startMs: number,
    runEndMs: number
  ): number | null => {
    let worst: number | null = null;
    for (const rid of reactors)
      for (const s of reactorBookings.get(rid) ?? []) {
        if (s.apiId === rt.api.id && s.stageId === rt.stage.id) continue;
        if (s.cycleEndMs <= startMs || s.startMs - s.pcoMs >= runEndMs) continue;
        if (worst === null || s.cycleEndMs > worst) worst = s.cycleEndMs;
      }
    return worst;
  };

  /** First-batch slot of the API stage's next campaign, or null while its intermediates are not all booked. */
  const apiCampaignSlot = (rt: StageRT, floors: number): Cand => {
    const kEnd = campaignEndOf(rt, rt.booked);
    let start = floors;
    for (let K = rt.booked + 1; K <= kEnd; K++) {
      const mt = materialReadyTime(rt, false, K);
      if (mt === null) return null; // an intermediate batch is not booked yet
      start = Math.max(start, mt + bufferMs - (K - rt.booked - 1) * rt.bcfMs);
    }
    const runMs = (kEnd - rt.booked - 1) * rt.bcfMs + rt.cycleMs;
    let slot = findBestSlot(rt, start);
    for (let guard = 0; guard < 200; guard++) {
      const conflictEnd = runConflictEnd(rt, slot.reactors, slot.startMs, slot.startMs + runMs);
      if (conflictEnd === null || conflictEnd <= slot.startMs) break;
      slot = findBestSlot(rt, conflictEnd);
    }
    return slot;
  };

  // Commit a placement, then invalidate exactly the stages whose earliest
  // start could have changed: this stage (next batch), every stage that can
  // use the just-booked reactor, and any previously-unready successor.
  const place = (
    rt: StageRT,
    slot: { startMs: number; reactors: string[]; cleaningKind: CleanKind }
  ): void => {
    const stageId = rt.stage.id;
    commitBatch(rt, slot);
    dirty.add(stageId);
    // Every reactor in the booked train can shift its sharers' earliest start.
    for (const rid of slot.reactors)
      for (const other of sharersOfReactor.get(rid) ?? [])
        dirty.add(other.stage.id);
    for (const succ of successorsOfStage.get(stageId) ?? [])
      if (cand.get(succ.stage.id) == null) dirty.add(succ.stage.id);
    // Stages ordered after this one on a reactor may now be released.
    for (const sid of seqFollowers.get(stageId) ?? []) dirty.add(sid);
    // A final-stage booking can release the next campaign in the block's
    // quarter sequence.
    if (rt.campaignMode && rt.isSink)
      for (const other of sinkRTsByBlock.get(rt.block) ?? [])
        dirty.add(other.stage.id);
  };

  /**
   * After the first batch of an API campaign is placed, book the rest of that
   * campaign straight away at BCF cadence so no other product can cut into
   * the run. Returns the number of batches booked.
   */
  const bookRestOfCampaign = (rt: StageRT): number => {
    const kEnd = campaignEndOf(rt, rt.booked - 1);
    let n = 0;
    while (rt.booked < kEnd) {
      const mt = materialReadyTime(rt, true) ?? rt.firstStartMs;
      const earliest = Math.max(
        mt + bufferMs,
        rt.firstStartMs,
        bcfGateOf(rt),
        campaignFloorOf(rt),
        sequenceGateOf(rt) ?? -Infinity
      );
      place(rt, findBestSlot(rt, earliest));
      n++;
    }
    return n;
  };

  // ─ PCO-minimisation helper ────────────────────────────────────────────────
  /**
   * Returns the "effective" start time used for candidate comparison.
   *
   * If the candidate batch would cause a PCO (`cleaningKind === "pco"`) on
   * the chosen reactor, AND that reactor's currently active campaign still has
   * batches remaining, we inflate the effective start by
   * CAMPAIGN_SWITCH_PENALTY_MS. This makes the scheduler strongly prefer
   * continuing the active campaign (no PCO) over starting a new one
   * (PCO), naturally serialising campaigns on shared reactors and minimising
   * the total number of PCOs. If the active campaign is genuinely blocked for
   * longer than the penalty window, the switch proceeds normally to prevent
   * starvation.
   */
  const effectiveStartOf = (rt: StageRT, c: NonNullable<Cand>): number => {
    if (c.cleaningKind !== "pco") return c.startMs;
    // A train switch causes a PCO if ANY of its reactors carries a different
    // active campaign. Penalise when any such campaign still owes batches in
    // this (or an earlier) quarter — keeps each API consolidated per quarter.
    const wouldPenalise = (active: { apiId: string; stageId: string }): boolean => {
      if (active.apiId === rt.api.id && active.stageId === rt.stage.id)
        return false; // same campaign — no penalty
      return stageRTs.some((srt) => {
        if (srt.api.id !== active.apiId || srt.stage.id !== active.stageId)
          return false;
        if (srt.booked >= srt.planned) return false;
        if (srt.campaignMode) {
          // Intermediate: keep the reactor until the stage is complete
          // (earliest intermediate completion). Final stage: it still owes
          // work while its next campaign's target quarter has already begun.
          if (!srt.isSink) return true;
          const next = srt.campaignWindows[campaignOf(srt, srt.booked)];
          return (next?.startMs ?? -Infinity) <= c.startMs;
        }
        // Non-campaign API: the active stage still owes batches → keep it
        // consolidated on this reactor (penalise the switch).
        return true;
      });
    };
    const penalise = c.reactors.some((rid) => {
      const active = reactorActiveCampaign.get(rid);
      return active ? wouldPenalise(active) : false;
    });
    return penalise ? c.startMs + CAMPAIGN_SWITCH_PENALTY_MS : c.startMs;
  };

  // ─ List-scheduling main loop ───────────────────────────────────────────
  // Repeatedly book whichever ready batch can start earliest. "Ready" = its
  // material gate is satisfiable from already-approved upstream output. This
  // replaces the old round-robin so a downstream batch is never placed before
  // the upstream batches that feed it have been scheduled.
  let remainingBatches = stageRTs.reduce((n, rt) => n + rt.planned, 0);
  const guardMax = remainingBatches + stageRTs.length + 10;
  let guard = 0;
  while (remainingBatches > 0 && guard++ < guardMax) {
    for (const sid of dirty) {
      const rt = rtByStageId.get(sid);
      if (rt) recompute(rt);
    }
    dirty.clear();

    let best: Cand = null;
    let bestRt: StageRT | null = null;
    let bestEff = Infinity;
    for (const rt of stageRTs) {
      if (rt.booked >= rt.planned) continue;
      const c = cand.get(rt.stage.id);
      if (!c) continue;
      // An API campaign whose intermediates are all booked is reserved first
      // (whole run at once), so other products can't cut into it. Otherwise
      // use the campaign-penalty-adjusted effective start so the scheduler
      // finishes the active campaign before switching to a new one.
      const cEff = rt.isSink ? c.startMs - API_CAMPAIGN_PRIORITY_MS : effectiveStartOf(rt, c);
      if (
        best === null ||
        cEff < bestEff ||
        (cEff === bestEff && bestRt !== null && tieWins(rt, bestRt))
      ) {
        best = c;
        bestRt = rt;
        bestEff = cEff;
      }
    }

    if (best === null || bestRt === null) {
      // No stage is materially ready — upstream genuinely can't supply enough
      // (usually a cascade-rounding shortfall). Force progress on the
      // best-ranked unbooked stage, gated on its predecessors' LAST approval.
      let fb: StageRT | null = null;
      for (const rt of stageRTs) {
        if (rt.booked >= rt.planned) continue;
        if (fb === null || aWins(rt, fb)) fb = rt;
      }
      if (!fb) break;
      const matTime = materialReadyTime(fb, true) ?? fb.firstStartMs;
      const earliest = Math.max(
        matTime + bufferMs,
        fb.firstStartMs,
        bcfGateOf(fb),
        campaignFloorOf(fb),
        // Deadlock guard: an unsatisfiable sequence wait is ignored here.
        sequenceGateOf(fb) ?? -Infinity
      );
      place(fb, findBestSlot(fb, earliest));
      remainingBatches--;
      if (fb.isSink) remainingBatches -= bookRestOfCampaign(fb);
      continue;
    }

    place(bestRt, best);
    remainingBatches--;
    if (bestRt.isSink) remainingBatches -= bookRestOfCampaign(bestRt);
  }

  allBatches.sort((a, b) => a.startMs - b.startMs);

  const reactorUsage: Record<string, { busyHours: number; batchCount: number }> = {};
  reactors.forEach((r) => (reactorUsage[r.id] = { busyHours: 0, batchCount: 0 }));
  allBatches.forEach((b) => {
    const bctHours = (b.endMs - b.startMs) / 3600000;
    b.reactorIds.forEach((rid) => {
      const u = reactorUsage[rid];
      if (!u) return;
      u.busyHours += bctHours;
      u.batchCount += 1;
    });
  });

  const weeks = computeWeeks(windowStart, windowEnd);
  const weekCount = weeks.length;
  const weeklyReactorOccupancy: number[][] = reactors.map(() =>
    new Array(weekCount).fill(0)
  );
  const reactorIndex = new Map(reactors.map((r, i) => [r.id, i]));
  allBatches.forEach((b) => {
    b.reactorIds.forEach((rid) => {
      const rIdx = reactorIndex.get(rid);
      if (rIdx === undefined) return;
      let cursor = b.startMs;
      while (cursor < b.endMs) {
        const wIdx = weekIndexIn(weeks, cursor);
        if (wIdx < 0) break;
        const weekEnd = weeks[wIdx].startMs + 7 * 24 * 3600 * 1000;
        const segmentEnd = Math.min(b.endMs, weekEnd);
        const hours = (segmentEnd - cursor) / 3600000;
        weeklyReactorOccupancy[rIdx][wIdx] += hours;
        cursor = segmentEnd;
      }
    });
  });

  const fyBatches = allBatches.filter((b) => b.inFY).length;

  return {
    batches: allBatches,
    totalBatches: allBatches.length,
    fyBatches,
    overflowBatches: allBatches.length - fyBatches,
    clashCount,
    reactorUsage,
    weeklyReactorOccupancy,
  };
}

// ─── Seq-priority run reservations ───────────────────────────────────────────
//
// An API's final stage runs as ONE continuous campaign, reserved only once all
// its intermediate batches are booked. By then a product that comes later in
// the block's production sequence may already hold the API reactors, pushing
// the whole run back (seen: SD809 Seq 1 waited ~7 weeks behind Seq 5 stages).
//
// Fix: schedule once, then for every sequenced (non-Camp/yr) API whose run
// started later than its intermediates allow, compute the ideal gap-free run
// window from the simulated QC-release times of its input stages, and
// schedule again with that window closed to later-sequenced products of the
// same block. Repeat until the windows settle (at most MAX_PASSES runs).

interface RunReservation {
  /** API that owns the run. */
  apiId: string;
  stageId: string;
  seq: number;
  block: string;
  /** Primary reactors of the API stage's train. */
  reactorIds: string[];
  /** First API batch start … last API batch cycle end. */
  startMs: number;
  endMs: number;
  /** Changeover the API stage needs before its first batch. */
  pcoMs: number;
}

const MAX_PASSES = 4;
const RESERVE_TOLERANCE_MS = 3600 * 1000;

function computeReservations(
  apis: API[],
  reactors: Reactor[],
  result: ScheduleResult,
  alreadyReserved: Set<string>
): RunReservation[] {
  const out: RunReservation[] = [];
  const reactorIds = new Set(reactors.map((r) => r.id));
  const blockMap = buildReactorBlockMap(reactors);
  const batchesByStage = new Map<string, BatchScheduleEntry[]>();
  for (const b of result.batches)
    batchesByStage.set(b.stageId, [...(batchesByStage.get(b.stageId) ?? []), b]);

  for (const api of apis) {
    const seq = api.productionSequence;
    if (typeof seq !== "number" || !Number.isFinite(seq)) continue;
    if (isCampaignMode(api)) continue; // Camp/yr runs keep their quarter logic
    const stageById = new Map(api.stages.map((s) => [s.id, s]));
    for (const sinkId of sinkStageIds(api)) {
      const s = stageById.get(sinkId);
      const fin = [...(batchesByStage.get(sinkId) ?? [])].sort((a, b) => a.startMs - b.startMs);
      if (!s || fin.length === 0) continue;
      const bcfMs = hoursToMs(s.bcfHours);
      const cycleMs = hoursToMs(s.bctHours > 0 ? s.bctHours : s.bcfHours);
      const inputPerBatch = s.inputKgPerBatch > 0 ? s.inputKgPerBatch : s.batchSizeKg;
      const preds = (s.inputStageIds ?? [])
        .map((id) => stageById.get(id))
        .filter((p): p is StageMaster => !!p)
        .map((p) => ({
          outPer: p.batchSizeKg > 0 ? p.batchSizeKg : 1,
          ends: (batchesByStage.get(p.id) ?? []).map((b) => b.analysisEndMs).sort((a, b) => a - b),
        }))
        .filter((p) => p.ends.length > 0);

      let start =
        typeof s.firstBatchStartMs === "number" && Number.isFinite(s.firstBatchStartMs)
          ? s.firstBatchStartMs
          : api.window && Number.isFinite(api.window.startMs)
          ? api.window.startMs
          : FY_START_MS;
      for (let K = 1; K <= fin.length; K++) {
        for (const p of preds) {
          const m = Math.max(1, Math.ceil((K * inputPerBatch) / p.outPer));
          const release = p.ends[Math.min(m, p.ends.length) - 1];
          start = Math.max(start, release - (K - 1) * bcfMs);
        }
      }
      const late = fin[0].startMs > start + RESERVE_TOLERANCE_MS;
      if (!late && !alreadyReserved.has(sinkId)) continue;
      out.push({
        apiId: api.id,
        stageId: sinkId,
        seq,
        block: resolveApiBlock(api, blockMap),
        reactorIds: s.reactorPool.filter((rid) => reactorIds.has(rid)),
        startMs: start,
        endMs: start + (fin.length - 1) * bcfMs + cycleMs,
        pcoMs: hoursToMs(s.pcoHours >= 0 ? s.pcoHours : 0),
      });
    }
  }
  return out;
}

const sameWindows = (a: RunReservation[], b: RunReservation[]): boolean =>
  a.length === b.length &&
  a.every((x) => {
    const y = b.find((r) => r.stageId === x.stageId);
    return (
      !!y &&
      Math.abs(x.startMs - y.startMs) <= RESERVE_TOLERANCE_MS &&
      Math.abs(x.endMs - y.endMs) <= RESERVE_TOLERANCE_MS
    );
  });

/**
 * Schedule every API's batches (see the module comment above runSchedulerPass
 * for the rules), then re-run with Seq-priority run reservations so an
 * earlier-sequenced API's continuous API run isn't pushed back by products
 * later in the same block's sequence.
 */
export function runScheduler(
  apis: API[],
  reactors: Reactor[],
  planWindow?: PlanWindow
): ScheduleResult {
  let result = runSchedulerPass(apis, reactors, planWindow, []);
  let best = result;
  let reservations = computeReservations(apis, reactors, result, new Set());
  for (let pass = 1; pass < MAX_PASSES && reservations.length > 0; pass++) {
    result = runSchedulerPass(apis, reactors, planWindow, reservations);
    if (betterBySequence(apis, result, best)) best = result;
    const next = computeReservations(
      apis,
      reactors,
      result,
      new Set(reservations.map((r) => r.stageId))
    );
    if (sameWindows(next, reservations)) break;
    reservations = next;
  }
  return best;
}

/**
 * True when `a` is better than `b` in production-sequence order: compare the
 * API QC-release date (last final-stage batch) of each API, lowest Seq first
 * (unsequenced APIs last); the first API whose date differs by more than an
 * hour decides. Earlier is better. Ties keep `b`.
 */
function betterBySequence(apis: API[], a: ScheduleResult, b: ScheduleResult): boolean {
  const seqOf = (x: API) =>
    typeof x.productionSequence === "number" && Number.isFinite(x.productionSequence)
      ? x.productionSequence
      : Number.MAX_SAFE_INTEGER;
  const ordered = [...apis].sort((x, y) => seqOf(x) - seqOf(y) || x.id.localeCompare(y.id));
  const doneOf = (r: ScheduleResult) => {
    const m = new Map<string, number>();
    for (const bt of r.batches) m.set(bt.stageId, Math.max(m.get(bt.stageId) ?? -Infinity, bt.analysisEndMs));
    return m;
  };
  const da = doneOf(a);
  const db = doneOf(b);
  for (const api of ordered) {
    let ta = -Infinity;
    let tb = -Infinity;
    for (const sid of sinkStageIds(api)) {
      ta = Math.max(ta, da.get(sid) ?? -Infinity);
      tb = Math.max(tb, db.get(sid) ?? -Infinity);
    }
    if (Math.abs(ta - tb) > RESERVE_TOLERANCE_MS) return ta < tb;
  }
  return false;
}
