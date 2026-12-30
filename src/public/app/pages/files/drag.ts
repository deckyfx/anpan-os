/**
 * Rectangle selection and drag-to-move in the Files listing: the geometry, and which folders
 * a drag may drop on. Pure, so it is tested without a DOM (tests/files-drag.test.ts); the
 * events that use it are in drag-events.ts and useMarquee.ts.
 */

import { normalizePath, transferProblem } from "./helpers";

/** The drag type entries carry when dragged, so nothing else dropped on a folder counts. */
export const ENTRY_DRAG_TYPE = "application/x-anpan-entries";

/** How far, in CSS pixels, a press must move before it is a drag rather than a click. */
export const DRAG_THRESHOLD = 4;

/** A point, in whatever coordinates its caller uses. */
export interface Point { x: number; y: number }

/** A rectangle by its edges: the shape of a DOMRect, so one can be passed as it is. */
export interface Box { left: number; top: number; right: number; bottom: number }

/** The rectangle with `a` and `b` at opposite corners, whichever way the pointer went. */
export function boxFrom(a: Point, b: Point): Box {
  return { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
}

/** Whether the pointer has moved from `from` to `to` by more than `threshold` pixels. */
export function pastThreshold(from: Point, to: Point, threshold = DRAG_THRESHOLD): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) > threshold;
}

/**
 * Whether two rectangles touch. Edges count: a box whose edge reaches a row's edge, and no
 * further, touches it, as a box only one pixel into a row does.
 */
export function touches(a: Box, b: Box): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

/**
 * The selection while a rectangle is drawn: every item it touches, added to `base` when
 * `add` (Ctrl, Cmd or Shift held), else in its place. `items` are the entries on screen, with
 * their rectangles in the same coordinates as `box`.
 */
export function rectSelection(
  items: readonly { path: string; rect: Box }[],
  box: Box,
  base: ReadonlySet<string>,
  add: boolean,
): Set<string> {
  const touched = items.filter(item => touches(item.rect, box)).map(item => item.path);
  return add ? new Set([...base, ...touched]) : new Set(touched);
}

/** Whether two selections hold the same paths. */
export function sameSelection(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every(p => b.has(p));
}

/** What a press in the listing lands on, as far as a rectangle selection cares. */
export interface PressTarget {
  /** "mouse", "pen" or "touch"; "" where the browser does not say. */
  pointerType: string;
  /** The button pressed: 0 is the main one. */
  button: number;
  /** A checkbox, a button, a column header or another control, which keeps its own press. */
  onControl: boolean;
  /** The entry under the press, and whether it is selected; "none" on empty space. */
  entry: "selected" | "unselected" | "none";
}

/**
 * Whether a press may start a rectangle selection: the main button of a mouse or a pen, on
 * empty space or an entry that is not selected. On a selected entry the press drags the
 * selection instead, and on touch a drag scrolls, as it always has.
 */
export function marqueeMayStart(press: PressTarget): boolean {
  if (press.pointerType === "touch" || press.button !== 0 || press.onControl) return false;
  return press.entry !== "selected";
}

/**
 * How far to scroll the listing this frame while a rectangle is drawn, from where the pointer
 * is against the listing's top and bottom: none in the middle, more the nearer it is to an
 * edge, and the most at the edge or past it. Negative scrolls up.
 */
export function autoScrollStep(y: number, top: number, bottom: number, edge = 40, max = 24): number {
  const zone = Math.min(edge, (bottom - top) / 3);
  if (zone <= 0) return 0;
  if (y < top + zone) return -Math.ceil(max * Math.min(1, (top + zone - y) / zone));
  if (y > bottom - zone) return Math.ceil(max * Math.min(1, (y - (bottom - zone)) / zone));
  return 0;
}

/** A place entries may be dropped on: a folder row or tile, a breadcrumb, a bookmark, a drive. */
export interface DropTarget { path: string; isDir: boolean }

/**
 * Why the dragged entries may not drop on `target`, or null when they may: it must be a
 * folder, not one of them nor inside one of them, and not the folder they are already in.
 * The server checks again; this is what the highlight and the drop go by.
 */
export function dropTargetProblem(dragged: readonly string[], target: DropTarget): string | null {
  if (dragged.length === 0) return "Nothing is being dragged";
  if (!target.isDir) return "Not a folder";
  return transferProblem("move", dragged, target.path);
}

/**
 * Whether a drop should copy rather than move: Ctrl held, as in Explorer and Nautilus, and on
 * a Mac Option as well, as in Finder. Elsewhere Alt is left alone: some Linux desktops take
 * Alt+drag to move the window.
 */
export function copyModifier(keys: { ctrlKey: boolean; altKey: boolean }, mac: boolean): boolean {
  return keys.ctrlKey || (mac && keys.altKey);
}

/** The last part of a path: what the confirmation calls a folder. "/" for the root. */
export function baseName(path: string): string {
  const clean = normalizePath(path);
  return clean === "/" ? "/" : clean.slice(clean.lastIndexOf("/") + 1);
}

/**
 * The dragged entries the confirmation lists one per row, and how many more it only counts.
 * All of them when they fit in `limit` rows; otherwise one row fewer, so the last row can say
 * "+ N more" (never "+ 1 more" where that one name would have fitted).
 */
export function listedEntries<T>(items: readonly T[], limit = 3): { listed: T[]; more: number } {
  if (items.length <= limit) return { listed: [...items], more: 0 };
  const listed = items.slice(0, Math.max(1, limit - 1));
  return { listed, more: items.length - listed.length };
}
