/**
 * Per-reactor stage run order ("stage sequence") helpers, shared by the
 * scheduler, the Gantt pop-up and the Excel import / export.
 *
 * A reactor's `stageSequence` lists product stages (by stage id) in the order
 * they must run on that reactor. The rule is strict: a stage may use the
 * reactor only after every stage before it has finished all its batches there.
 *
 * An order is impossible when a stage is placed BEFORE a stage that feeds it
 * (directly or through other stages of the same product): the earlier stage
 * can never finish because it waits for material from the later one. Such
 * pairs are reported as problems and skipped by the scheduler.
 */
import type { API, Reactor, StageMaster } from "../types";

export interface SequenceProblem {
  /** Stage placed earlier in the list … */
  earlierId: string;
  /** … that needs material from this later stage. */
  laterId: string;
}

/** Stages (with their API) whose pool or substitutes include the reactor. */
export function stagesUsingReactor(
  reactorId: string,
  apis: API[]
): { api: API; stage: StageMaster }[] {
  const out: { api: API; stage: StageMaster }[] = [];
  for (const api of apis)
    for (const stage of api.stages) {
      const subs = Object.values(stage.reactorSubstitutes ?? {}).flat();
      if (stage.reactorPool.includes(reactorId) || subs.includes(reactorId))
        out.push({ api, stage });
    }
  return out;
}

/** stageId → every stage id it needs material from (transitively). */
export function upstreamStagesById(apis: API[]): Map<string, Set<string>> {
  const preds = new Map<string, string[]>();
  apis.forEach((a) =>
    a.stages.forEach((s) => preds.set(s.id, Array.isArray(s.inputStageIds) ? s.inputStageIds : []))
  );
  const memo = new Map<string, Set<string>>();
  const visit = (id: string, stack: Set<string>): Set<string> => {
    const hit = memo.get(id);
    if (hit) return hit;
    const out = new Set<string>();
    if (stack.has(id)) return out; // cyclic data — validation reports it elsewhere
    stack.add(id);
    for (const p of preds.get(id) ?? []) {
      out.add(p);
      visit(p, stack).forEach((x) => out.add(x));
    }
    stack.delete(id);
    memo.set(id, out);
    return out;
  };
  preds.forEach((_, id) => visit(id, new Set()));
  return memo;
}

/** Pairs in `order` where an earlier stage needs material from a later one. */
export function sequenceProblems(order: string[], apis: API[]): SequenceProblem[] {
  const up = upstreamStagesById(apis);
  const out: SequenceProblem[] = [];
  order.forEach((earlierId, i) =>
    order.slice(i + 1).forEach((laterId) => {
      if (up.get(earlierId)?.has(laterId)) out.push({ earlierId, laterId });
    })
  );
  return out;
}

/**
 * For the scheduler: reactorId → stageId → the stage ids that must finish on
 * that reactor first (impossible pairs and unknown ids already dropped).
 */
export function buildSequenceGates(
  reactors: Reactor[],
  apis: API[]
): Map<string, Map<string, Set<string>>> {
  const known = new Set(apis.flatMap((a) => a.stages.map((s) => s.id)));
  const up = upstreamStagesById(apis);
  const gates = new Map<string, Map<string, Set<string>>>();
  for (const r of reactors) {
    const order = (r.stageSequence ?? []).filter((id) => known.has(id));
    if (order.length < 2) continue;
    const perStage = new Map<string, Set<string>>();
    order.forEach((id, i) => {
      const before = new Set(
        order.slice(0, i).filter((earlier) => !up.get(earlier)?.has(id))
      );
      if (before.size > 0) perStage.set(id, before);
    });
    if (perStage.size > 0) gates.set(r.id, perStage);
  }
  return gates;
}

// ─── Excel text form: "SD809 : DT4 > Schoia PJ : PJ8 > …" ───────────────────

const SEP = " > ";

export function formatStageSequence(order: string[], apis: API[]): string {
  const byId = new Map<string, string>();
  apis.forEach((a) => a.stages.forEach((s) => byId.set(s.id, `${a.name} : ${s.stageName}`)));
  return order.map((id) => byId.get(id)).filter(Boolean).join(SEP);
}

/** Parse the Excel text back to stage ids; unknown entries are returned too. */
export function parseStageSequence(
  text: string,
  apis: API[]
): { ids: string[]; unknown: string[] } {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const ids: string[] = [];
  const unknown: string[] = [];
  for (const part of text.split(/\s*>\s*/).map((p) => p.trim()).filter(Boolean)) {
    const cut = part.lastIndexOf(":");
    const apiName = cut >= 0 ? norm(part.slice(0, cut)) : "";
    const stageName = norm(cut >= 0 ? part.slice(cut + 1) : part);
    const api = apis.find((a) => norm(a.name) === apiName || norm(a.id) === apiName);
    const stage = api?.stages.find(
      (s) => norm(s.stageName) === stageName || `s${s.stageNo}` === stageName
    );
    if (stage && !ids.includes(stage.id)) ids.push(stage.id);
    else if (!stage) unknown.push(part);
  }
  return { ids, unknown };
}
