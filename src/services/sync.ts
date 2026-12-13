/**
 * Project (de)serialisation for the shared-folder files, plus the save-status
 * signal that drives the storage badge in the top bar.
 */
import type { Project } from "../types";
import {
  migrateAgitator,
  migrateMoc,
  normalizeApiTopology,
  normalizeCascadePolicy,
  normalizeStageDagInputs,
} from "../utils/storage";

export type SyncStatus =
  | "disabled"
  | "idle"
  | "syncing"
  | "synced"
  | "error"
  | "loading";

// ─── Stored project shape ───────────────────────────────────────────────────
//
// One file per project in the shared folder. Active-project preference is
// per-browser and NOT stored here.
export interface ProjectRow {
  id: string;
  name: string;
  created_at?: number;
  apis: any;
  reactors: any;
  window: any;
  updated_at?: string;
}

export function rowToProject(row: ProjectRow): Project {
  // Defensive — strip the legacy `shared` flag and migrate class names if
  // they survived from the old workspace shape.
  const reactors = Array.isArray(row.reactors)
    ? row.reactors.map((r: any) => {
        // Strip legacy fields (`shared`, `reactorClass`) and rebuild with
        // the current schema: { id, name, moc, agitatorType, capacityKg }.
        const {
          shared: _shared,
          reactorClass: legacyClass,
          ...rest
        } = r;
        void _shared;
        return {
          ...rest,
          name: r.name ?? r.id,
          // `reactorClass` is now the CL / INT classification. Older data
          // used the same key for the material of construction, so only a
          // non-CL/INT value is treated as a legacy MOC.
          ...(legacyClass === "CL" || legacyClass === "INT"
            ? { reactorClass: legacyClass }
            : {}),
          moc: migrateMoc(
            r.moc ??
              (legacyClass === "CL" || legacyClass === "INT" ? undefined : legacyClass)
          ),
          agitatorType: migrateAgitator(r.agitatorType),
        };
      })
    : [];
  // Project-level window — used as the per-API window fallback when an API
  // was stored before the per-API `window` field existed.
  const projectWindow =
    row.window &&
    typeof row.window === "object" &&
    typeof row.window.startMs === "number" &&
    typeof row.window.endMs === "number"
      ? row.window
      : { startMs: 0, endMs: 0 };

  // Normalize each API: drop legacy `priority`; ensure `window` exists.
  // Without this, saved projects written before per-API windows crash the UI
  // with "Cannot read properties of undefined (reading 'startMs')".
  const apis = Array.isArray(row.apis)
    ? row.apis.map((a: any) => {
        const { priority: _legacyPriority, ...rest } = a;
        void _legacyPriority;
        const apiWindow =
          a.window &&
          typeof a.window === "object" &&
          typeof a.window.startMs === "number" &&
          typeof a.window.endMs === "number"
            ? a.window
            : { ...projectWindow };
        // Apply the same DAG-predecessor normalization as the local
        // hydrator so saved projects written before `inputStageIds` existed
        // collapse to the linear-chain default and don't crash the
        // cascade / scheduler.
        const stages = Array.isArray(rest.stages)
          ? rest.stages.map((s: any) => ({
              ...s,
              cascadePolicy: normalizeCascadePolicy(s.cascadePolicy),
            }))
          : [];
        normalizeStageDagInputs(stages);
        return {
          ...rest,
          stages,
          window: apiWindow,
          topology: normalizeApiTopology(a.topology),
        };
      })
    : [];

  return {
    id: row.id,
    name: row.name,
    createdAt:
      typeof row.created_at === "number" && row.created_at > 0
        ? row.created_at
        : Date.now(),
    apis,
    reactors,
    window: projectWindow,
  };
}

export function projectToRow(p: Project): ProjectRow {
  return {
    id: p.id,
    name: p.name,
    created_at: p.createdAt,
    apis: p.apis,
    reactors: p.reactors,
    window: p.window,
    updated_at: new Date().toISOString(),
  };
}

// ─── Save status (shown by the storage badge) ───────────────────────────────

type Listener = (s: SyncStatus, lastSyncedAt: number | null) => void;
const listeners = new Set<Listener>();
let lastSyncedAt: number | null = null;
let lastStatus: SyncStatus = "idle";

function emit(s: SyncStatus) {
  lastStatus = s;
  listeners.forEach((l) => l(s, lastSyncedAt));
}

export function subscribeSyncStatus(fn: Listener): () => void {
  listeners.add(fn);
  fn(lastStatus, lastSyncedAt);
  return () => listeners.delete(fn);
}

export function getSyncStatus(): SyncStatus {
  return lastStatus;
}

/** Set by the shared-folder backend as it reads and writes. */
export function setSyncStatus(s: SyncStatus, syncedAt?: number): void {
  if (syncedAt !== undefined) lastSyncedAt = syncedAt;
  emit(s);
}

export function setLoadingStatus(): void {
  emit("loading");
}
export function setIdleStatus(): void {
  emit("idle");
}
