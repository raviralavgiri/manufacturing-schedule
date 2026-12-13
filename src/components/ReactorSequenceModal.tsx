import { useEffect, useMemo, useState } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ListOrdered,
  Minus,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import { useStore } from "../store";
import type { API, Reactor, ScheduleResult, StageMaster } from "../types";
import { fmtDate } from "../utils/dates";
import { sequenceProblems, stagesUsingReactor } from "../utils/stageSequence";

interface Item {
  id: string;
  api: API;
  stage: StageMaster;
  /** Reactor is one of the stage's main reactors (not only a substitute). */
  primary: boolean;
  batchesHere: number;
  firstHereMs: number | null;
}

/**
 * Pop-up to set the strict run order of the product stages that share one
 * reactor. Opened from the reactor rows of the Gantt chart and from the
 * Dashboard's multi-stage equipment panel. Saving recomputes the schedule.
 *
 *   • "Run order" — numbered; a stage uses this reactor only after every
 *     stage above it has finished all its batches here.
 *   • "Not in the order" — stages scheduled automatically on this reactor.
 */
export default function ReactorSequenceModal({
  reactor,
  apis,
  schedule,
  onClose,
}: {
  reactor: Reactor;
  apis: API[];
  schedule: ScheduleResult;
  onClose: () => void;
}) {
  const setReactorStageSequence = useStore((s) => s.setReactorStageSequence);

  const items = useMemo(() => {
    const here = new Map<string, { n: number; first: number }>();
    for (const b of schedule.batches) {
      if (!b.reactorIds.includes(reactor.id)) continue;
      const h = here.get(b.stageId) ?? { n: 0, first: Infinity };
      h.n++;
      h.first = Math.min(h.first, b.startMs);
      here.set(b.stageId, h);
    }
    const map = new Map<string, Item>();
    for (const { api, stage } of stagesUsingReactor(reactor.id, apis)) {
      const h = here.get(stage.id);
      map.set(stage.id, {
        id: stage.id,
        api,
        stage,
        primary: stage.reactorPool.includes(reactor.id),
        batchesHere: h?.n ?? 0,
        firstHereMs: h ? h.first : null,
      });
    }
    return map;
  }, [reactor.id, apis, schedule]);

  /** Today's automatic order: main-reactor stages by first start here. */
  const automaticOrder = useMemo(
    () =>
      [...items.values()]
        .filter((it) => it.primary)
        .sort(
          (a, b) =>
            (a.firstHereMs ?? Infinity) - (b.firstHereMs ?? Infinity) ||
            a.api.name.localeCompare(b.api.name) ||
            a.stage.stageNo - b.stage.stageNo
        )
        .map((it) => it.id),
    [items]
  );

  const saved = (reactor.stageSequence ?? []).filter((id) => items.has(id));
  const [order, setOrder] = useState<string[]>(saved.length ? saved : automaticOrder);
  const free = [...items.keys()].filter((id) => !order.includes(id));
  const problems = useMemo(() => sequenceProblems(order, apis), [order, apis]);
  const badIds = new Set(problems.flatMap((p) => [p.earlierId, p.laterId]));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const move = (i: number, d: -1 | 1) =>
    setOrder((o) => {
      const j = i + d;
      if (j < 0 || j >= o.length) return o;
      const next = [...o];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });

  const label = (id: string) => {
    const it = items.get(id);
    return it ? `${it.api.name} · ${it.stage.stageName}` : id;
  };

  const save = () => {
    setReactorStageSequence(reactor.id, order);
    onClose();
  };
  const clear = () => {
    setReactorStageSequence(reactor.id, []);
    onClose();
  };

  const row = (id: string, idx: number | null) => {
    const it = items.get(id)!;
    return (
      <div
        key={id}
        className={clsx(
          "flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[12px]",
          badIds.has(id)
            ? "border-amber-300/50 bg-amber-300/10"
            : "border-white/10 bg-white/[0.03]"
        )}
      >
        {idx !== null && (
          <span className="w-5 shrink-0 text-center font-mono text-[11px] font-bold text-cyan-300">
            {idx + 1}
          </span>
        )}
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ background: it.api.color }}
        />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-semibold text-white">{it.api.name}</span>
          <span className="text-ink-300"> · S{it.stage.stageNo} {it.stage.stageName}</span>
          {!it.primary && (
            <span className="ml-1.5 rounded border border-white/10 px-1 text-[9px] uppercase text-ink-400">
              substitute
            </span>
          )}
        </span>
        <span className="shrink-0 text-[10px] text-ink-400 tabular-nums">
          {it.batchesHere > 0
            ? `${it.batchesHere} batch${it.batchesHere === 1 ? "" : "es"} · from ${fmtDate(it.firstHereMs!)}`
            : "not scheduled here"}
        </span>
        {idx !== null ? (
          <span className="flex shrink-0 items-center gap-0.5">
            <IconBtn title="Move up" disabled={idx === 0} onClick={() => move(idx, -1)}>
              <ArrowUp size={12} />
            </IconBtn>
            <IconBtn title="Move down" disabled={idx === order.length - 1} onClick={() => move(idx, 1)}>
              <ArrowDown size={12} />
            </IconBtn>
            <IconBtn
              title="Take out of the order (schedule automatically)"
              onClick={() => setOrder((o) => o.filter((x) => x !== id))}
            >
              <Minus size={12} />
            </IconBtn>
          </span>
        ) : (
          <IconBtn title="Add to the end of the order" onClick={() => setOrder((o) => [...o, id])}>
            <Plus size={12} />
          </IconBtn>
        )}
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: "rgba(4,8,26,0.75)" }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-label={`Run order on ${reactor.name}`}
        className="relative flex w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-ink-900 shadow-2xl shadow-black/70 ring-1 ring-cyan-300/10"
        style={{ maxHeight: "90vh" }}
      >
        <div className="flex items-center justify-between border-b border-white/8 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <ListOrdered size={16} className="text-cyan-300" />
            <span className="text-sm font-bold text-white">Run order on {reactor.name}</span>
            {reactor.productionBlock && (
              <span className="text-[11px] text-ink-400">· {reactor.productionBlock}</span>
            )}
          </div>
          <button onClick={onClose} className="rounded-lg p-1 text-ink-400 hover:text-ink-200" aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <p className="text-[11px] leading-relaxed text-ink-300">
            Stages run on this reactor in the order below. A stage starts here only after every
            stage above it has <b className="text-ink-100">finished all its batches here</b>.
            Stages left out are scheduled automatically.
          </p>

          <section className="space-y-1.5">
            <h3 className="text-[10px] font-bold uppercase tracking-wider text-ink-400">Run order</h3>
            {order.length === 0 && (
              <p className="text-[11px] text-ink-400">Nothing ordered — the scheduler decides.</p>
            )}
            {order.map((id, i) => row(id, i))}
          </section>

          {problems.length > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-300/40 bg-amber-300/10 p-2.5 text-[11px] text-amber-100">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-300" />
              <div className="space-y-0.5">
                {problems.map((p) => (
                  <div key={p.earlierId + p.laterId}>
                    <b>{label(p.earlierId)}</b> is placed before <b>{label(p.laterId)}</b>, which
                    feeds it — it can't finish first. This pair will be ignored; move{" "}
                    {label(p.laterId)} up.
                  </div>
                ))}
              </div>
            </div>
          )}

          {free.length > 0 && (
            <section className="space-y-1.5">
              <h3 className="text-[10px] font-bold uppercase tracking-wider text-ink-400">
                Not in the order
              </h3>
              {free.map((id) => row(id, null))}
            </section>
          )}
        </div>

        <div className="flex items-center gap-2 border-t border-white/8 px-5 py-3">
          <button
            onClick={() => setOrder(automaticOrder)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-[11px] text-ink-200 hover:bg-white/[0.06]"
            title="Fill the list in the order the current schedule runs them"
          >
            <RotateCcw size={12} /> Current schedule order
          </button>
          {(reactor.stageSequence?.length ?? 0) > 0 && (
            <button
              onClick={clear}
              className="rounded-lg border border-white/10 px-2.5 py-1.5 text-[11px] text-ink-200 hover:bg-white/[0.06]"
              title="Remove the saved order; the scheduler decides again"
            >
              Clear saved order
            </button>
          )}
          <span className="flex-1" />
          <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-[11px] text-ink-300 hover:text-white">
            Cancel
          </button>
          <button
            onClick={save}
            className="rounded-lg border border-cyan-300/50 bg-cyan-300/15 px-3 py-1.5 text-[11px] font-bold text-cyan-200 hover:bg-cyan-300/25"
          >
            Save &amp; recompute
          </button>
        </div>
      </div>
    </div>
  );
}

function IconBtn({
  children,
  title,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  title: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className="rounded p-1 text-ink-300 hover:bg-white/10 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}
