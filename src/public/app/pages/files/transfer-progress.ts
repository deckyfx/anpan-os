/**
 * What the copy and move progress dialog shows, worked out from the stream: each source with
 * its state, how many are through, and the file the copy is on. Pure, so the store and the
 * tests share it.
 */
import type { FileEntry } from "./types";

/** Where one source of a copy or move is. */
export type ItemState = "waiting" | "active" | "done" | "failed";

export interface TransferItem {
  path:   string;
  name:   string;
  isDir:  boolean;
  ext:    string;
  state:  ItemState;
  /** Why it failed, when it did. */
  error?: string;
}

export interface TransferProgress {
  op:          "copy" | "move";
  destination: string;
  items:       TransferItem[];
  /** The file the copy is on, from its log; null between sources. */
  current:     string | null;
  /** The last error that named no source yet: it goes to the next source that fails. */
  pendingError: string | null;
}

/** One message of the copy or move stream, as far as the progress goes. */
export interface TransferMessage {
  log?:   string;
  error?: string;
  item?:  string;
  state?: "start" | "done" | "failed";
}

/** The progress at the start: every source waiting, described from the listing where it is there. */
export function startProgress(op: "copy" | "move", paths: readonly string[], destination: string, known: readonly FileEntry[]): TransferProgress {
  const byPath = new Map(known.map(e => [e.path, e]));
  return {
    op, destination, current: null, pendingError: null,
    items: paths.map(path => {
      const entry = byPath.get(path);
      const name = path.slice(path.lastIndexOf("/") + 1) || path;
      return { path, name, isDir: entry?.isDir ?? false, ext: entry?.ext ?? (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : ""), state: "waiting" };
    }),
  };
}

/**
 * Lines of rsync's and cp's output that are no file being copied: rsync's own headings and
 * totals, and cp's "a -> b" (whose file is its left side).
 */
const NOT_A_FILE = /^(sending incremental file list|sent [\d,.]+ bytes|total size is|created directory|building file list|\s*$)/;

/** The file a log line names, or null when the line is a heading or a total. */
export function fileOfLogLine(line: string): string | null {
  const text = line.trim();
  if (NOT_A_FILE.test(text)) return null;
  // cp -v prints 'src' -> 'dest', and mv -v the same after "renamed".
  const arrow = text.match(/^(?:renamed )?'(.+)' -> '(.+)'$/);
  if (arrow) return arrow[1]!.slice(arrow[1]!.lastIndexOf("/") + 1) || arrow[1]!;
  if (text.endsWith("/")) return null;
  return text;
}

/** The progress after one message of the stream. */
export function applyMessage(p: TransferProgress, m: TransferMessage): TransferProgress {
  let next = p;
  if (m.log !== undefined) {
    const file = fileOfLogLine(m.log);
    if (file !== null) next = { ...next, current: file };
  }
  if (m.error !== undefined) next = { ...next, pendingError: m.error };
  if (m.item !== undefined && m.state !== undefined) {
    const state: ItemState = m.state === "start" ? "active" : m.state;
    const error = state === "failed" ? next.pendingError ?? undefined : undefined;
    next = {
      ...next,
      items: next.items.map(i => (i.path === m.item ? { ...i, state, ...(error ? { error } : {}) } : i)),
      current: state === "active" ? null : next.current,
      pendingError: state === "failed" ? null : next.pendingError,
    };
  }
  return next;
}

/** How far it has got: sources through (done or failed) out of all, and each count. */
export function summarize(p: TransferProgress): {
  total: number; done: number; failed: number; through: number; waiting: number; active: TransferItem | null;
} {
  const done = p.items.filter(i => i.state === "done").length;
  const failed = p.items.filter(i => i.state === "failed").length;
  const waiting = p.items.filter(i => i.state === "waiting").length;
  return { total: p.items.length, done, failed, through: done + failed, waiting, active: p.items.find(i => i.state === "active") ?? null };
}
