/**
 * Shared-folder storage — keeps projects as JSON files in a folder on a
 * network share (e.g. the Neuland Laboratories common drive), so everyone who
 * opens the app and points it at the same folder sees the same data.
 *
 * How it works
 * ────────────
 * The app is a static web page, so it cannot open a \\server\share path on
 * its own. It uses the browser's File System Access API instead
 * (Chrome / Edge only): the user picks the folder once, the browser remembers
 * the folder handle in IndexedDB, and on later visits asks for permission
 * again with one click.
 *
 * Layout inside the chosen folder:
 *
 *   <folder>/scheduler-data/<projectId>.json   one file per project
 *
 * One file per project means two planners editing DIFFERENT projects never
 * overwrite each other. For the SAME project we detect a conflict: before
 * writing we check that the file has not changed since we last read it; if it
 * has, we refuse to write and tell the user to reload.
 */
import type { Project } from "../types";
import { projectToRow, rowToProject, setSyncStatus } from "./sync";

const DATA_DIR = "scheduler-data";
const DB_NAME = "pharma-shared-folder";
const STORE = "handles";
const HANDLE_KEY = "root";

// Minimal typings for the File System Access API bits we use (not all are in
// TypeScript's DOM lib yet).
type PermState = "granted" | "denied" | "prompt";
interface FsHandleWithPerm extends FileSystemDirectoryHandle {
  queryPermission(d: { mode: "readwrite" }): Promise<PermState>;
  requestPermission(d: { mode: "readwrite" }): Promise<PermState>;
  values(): AsyncIterableIterator<FileSystemHandle>;
}

export const isSharedFolderSupported =
  typeof window !== "undefined" && "showDirectoryPicker" in window;

// ─── IndexedDB handle storage ─────────────────────────────────────────────

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ─── Folder handle / permission ───────────────────────────────────────────

let root: FsHandleWithPerm | null = null;

export async function getSavedFolder(): Promise<FsHandleWithPerm | null> {
  if (!isSharedFolderSupported) return null;
  if (root) return root;
  try {
    root = ((await idbGet<FileSystemDirectoryHandle>(HANDLE_KEY)) ??
      null) as FsHandleWithPerm | null;
  } catch {
    root = null;
  }
  return root;
}

export function getFolderName(): string | null {
  return root?.name ?? null;
}

/** Ask the user to pick the shared folder. Must run inside a click handler. */
export async function pickFolder(): Promise<FsHandleWithPerm> {
  const picker = (window as any).showDirectoryPicker as (o: {
    id?: string;
    mode: "readwrite";
  }) => Promise<FsHandleWithPerm>;
  const handle = await picker({ id: "pharma-shared", mode: "readwrite" });
  root = handle;
  knownFiles.clear();
  lastBody.clear();
  await idbSet(HANDLE_KEY, handle);
  return handle;
}

/** "granted" without prompting, or "prompt" when a click is needed first. */
export async function folderPermission(): Promise<PermState | "none"> {
  const h = await getSavedFolder();
  if (!h) return "none";
  try {
    return await h.queryPermission({ mode: "readwrite" });
  } catch {
    return "prompt";
  }
}

/** Re-grant access to the remembered folder. Must run inside a click handler. */
export async function requestFolderPermission(): Promise<boolean> {
  const h = await getSavedFolder();
  if (!h) return false;
  const p = await h.requestPermission({ mode: "readwrite" });
  return p === "granted";
}

async function dataDir(): Promise<FileSystemDirectoryHandle> {
  const h = await getSavedFolder();
  if (!h) throw new Error("No shared folder chosen");
  return h.getDirectoryHandle(DATA_DIR, { create: true });
}

// ─── Read / write ─────────────────────────────────────────────────────────

/** lastModified of every project file as we last read or wrote it. */
const knownFiles = new Map<string, number>();
/** File body we last read or wrote, to skip rewriting unchanged projects. */
const lastBody = new Map<string, string>();

const fileName = (id: string) => `${id}.json`;

export async function loadAllProjectsFromFolder(): Promise<Project[]> {
  const dir = (await dataDir()) as FsHandleWithPerm;
  const projects: Project[] = [];
  knownFiles.clear();
  lastBody.clear();
  for await (const entry of dir.values()) {
    if (entry.kind !== "file" || !entry.name.endsWith(".json")) continue;
    const file = await (entry as FileSystemFileHandle).getFile();
    try {
      const text = await file.text();
      const row = JSON.parse(text);
      if (!row || typeof row.id !== "string") continue;
      projects.push(rowToProject(row));
      knownFiles.set(row.id, file.lastModified);
      lastBody.set(row.id, text);
    } catch (e) {
      console.warn(`[shared-folder] skipped unreadable ${entry.name}`, e);
    }
  }
  projects.sort((a, b) => a.createdAt - b.createdAt);
  return projects;
}

export class FolderConflictError extends Error {}

/**
 * Write the full local set: one file per project, and remove files of
 * projects that were deleted here. Files we have never seen (a project another
 * user just created) are left alone.
 */
export async function syncAllProjectsToFolder(local: Project[]): Promise<void> {
  const dir = await dataDir();
  const localIds = new Set(local.map((p) => p.id));

  for (const p of local) {
    const body = JSON.stringify(projectToRowStable(p), null, 1);
    const known = knownFiles.get(p.id);
    const fh = await dir.getFileHandle(fileName(p.id), { create: true });
    const current = await fh.getFile();
    const unchangedOnDisk = known !== undefined && current.lastModified === known;
    if (unchangedOnDisk && lastBody.get(p.id) === body) continue; // nothing to do
    if (known !== undefined && !unchangedOnDisk && current.size > 0) {
      // Someone else saved this project after we loaded it. If their content
      // equals ours there is nothing to do; otherwise refuse to overwrite.
      const theirs = await current.text();
      if (theirs !== body) {
        throw new FolderConflictError(
          `"${p.name}" was changed by another user. Reload the page to get the latest version before editing.`
        );
      }
      knownFiles.set(p.id, current.lastModified);
      lastBody.set(p.id, body);
      continue;
    }
    const w = await fh.createWritable();
    await w.write(body);
    await w.close();
    knownFiles.set(p.id, (await fh.getFile()).lastModified);
    lastBody.set(p.id, body);
  }

  for (const id of [...knownFiles.keys()]) {
    if (localIds.has(id)) continue;
    try {
      await dir.removeEntry(fileName(id));
    } catch {
      // already gone
    }
    knownFiles.delete(id);
    lastBody.delete(id);
  }
}

/** Row without the volatile updated_at, so identical data → identical file. */
function projectToRowStable(p: Project) {
  const { updated_at: _u, ...rest } = projectToRow(p);
  void _u;
  return rest;
}

// ─── Debounced background save ────────────────────────────────────────────

let pending: Project[] | null = null;
let inflight = false;
let timer: number | undefined;
let onError: ((msg: string | null) => void) | null = null;

export function setFolderErrorHandler(fn: (msg: string | null) => void) {
  onError = fn;
}

export function queueFolderSave(projects: Project[], debounceMs = 800): void {
  pending = projects;
  if (timer) window.clearTimeout(timer);
  timer = window.setTimeout(flush, debounceMs);
}

async function flush() {
  if (!pending || inflight) return;
  const snapshot = pending;
  pending = null;
  inflight = true;
  setSyncStatus("syncing");
  try {
    if ((await folderPermission()) !== "granted") {
      throw new Error(
        "No access to the shared folder. Open the storage menu and click Reconnect."
      );
    }
    await syncAllProjectsToFolder(snapshot);
    setSyncStatus("synced", Date.now());
    onError?.(null);
    if (pending) window.setTimeout(flush, 0);
  } catch (err) {
    console.error("[shared-folder] save failed:", err);
    setSyncStatus("error");
    onError?.(err instanceof Error ? err.message : String(err));
  } finally {
    inflight = false;
  }
}
