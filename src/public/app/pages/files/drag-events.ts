/**
 * The browser side of drag-to-move in Files: starting a drag of the selected entries, and the
 * handlers that make a folder (a row or tile, a breadcrumb, a bookmark, a drive) take the drop.
 * What may drop where is decided in drag.ts; the drop itself opens a confirm dialog
 * (DropConfirmDialog), and nothing moves before it is answered.
 */

import { useEntryDragStore } from "../../stores/entryDragStore";
import { copyModifier, dropTargetProblem, ENTRY_DRAG_TYPE, type DropTarget } from "./drag";
import { itemCount } from "./helpers";

/**
 * The look of a folder a drag may drop on, while it is over it. Set as an attribute rather
 * than through React state: a drag passing over a long list re-renders none of it.
 */
export const DROP_OVER_CLASS =
  "data-[drop-over]:ring-2 data-[drop-over]:ring-inset data-[drop-over]:ring-blue-500 data-[drop-over]:bg-blue-500/20";

const DROP_OVER_ATTR = "data-drop-over";

/** The one element lit up as the drop target, if any. */
let marked: HTMLElement | null = null;

/** Light up `el` as where the drop would land, and only it; null lights up nothing. */
function markDropTarget(el: HTMLElement | null): void {
  if (marked === el) return;
  marked?.removeAttribute(DROP_OVER_ATTR);
  marked = el;
  el?.setAttribute(DROP_OVER_ATTR, "");
}

/** Whether this is a Mac, where Option is the copy key while dragging. */
function isMac(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

/** Whether the drag over this event should copy: the copy key is held. */
function wantsCopy(e: React.DragEvent): boolean {
  return copyModifier(e, isMac());
}

/**
 * Whether the drag over this event may drop on `target`: it carries entries from this page,
 * and the folder can take them. Other drags (a column header, files from the desktop) are
 * not ours to take.
 */
function dropAllowed(e: React.DragEvent, target: DropTarget | null): boolean {
  if (!target || !e.dataTransfer.types.includes(ENTRY_DRAG_TYPE)) return false;
  const dragging = useEntryDragStore.getState().dragging;
  return dragging !== null && dropTargetProblem(dragging, target) === null;
}

/** Accept the drag over `el` for `target`, or leave it refused (no highlight, no drop). */
function over(e: React.DragEvent, el: HTMLElement, target: DropTarget | null): void {
  if (!dropAllowed(e, target)) {
    if (marked === el) markDropTarget(null);
    return;
  }
  e.preventDefault();
  e.dataTransfer.dropEffect = wantsCopy(e) ? "copy" : "move";
  markDropTarget(el);
}

/** The drag left `el` for somewhere outside it: it is no longer the target. */
function leave(e: React.DragEvent, el: HTMLElement): void {
  if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return;
  if (marked === el) markDropTarget(null);
}

/** Drop on `target`: the confirm dialog opens, and that is all. */
function drop(e: React.DragEvent, target: DropTarget | null): void {
  markDropTarget(null);
  if (!target || !dropAllowed(e, target)) return;
  e.preventDefault();
  e.stopPropagation();
  // The drop event carries the keys held; the effect chosen while over the target is the
  // fallback, for a browser that leaves them out.
  useEntryDragStore.getState().requestDrop(target.path, wantsCopy(e) || e.dataTransfer.dropEffect === "copy");
}

/** The handlers that make one element (a breadcrumb, a bookmark, a drive) a drop target for `folder`. */
export function entryDropHandlers(folder: string) {
  const target: DropTarget = { path: folder, isDir: true };
  return {
    onDragEnter: (e: React.DragEvent<HTMLElement>) => over(e, e.currentTarget, target),
    onDragOver:  (e: React.DragEvent<HTMLElement>) => over(e, e.currentTarget, target),
    onDragLeave: (e: React.DragEvent<HTMLElement>) => leave(e, e.currentTarget),
    onDrop:      (e: React.DragEvent<HTMLElement>) => drop(e, target),
  };
}

/** The entry row or tile an event happened in, if any. */
export function entryElement(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>("[data-entry]") : null;
}

/**
 * The handlers for the whole listing, which find the row or tile under the pointer
 * themselves: one set for thousands of rows. `entry` looks a path up among the entries on
 * screen.
 */
export function listingDropHandlers(entry: (path: string) => DropTarget | undefined) {
  const targetOf = (e: React.DragEvent) => {
    const el = entryElement(e.target);
    const path = el?.dataset.entry;
    const found = path ? entry(path) : undefined;
    return el && found ? { el, found } : null;
  };
  const onOver = (e: React.DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.types.includes(ENTRY_DRAG_TYPE)) return;
    const hit = targetOf(e);
    if (hit) over(e, hit.el, hit.found);
    else markDropTarget(null);
  };
  return {
    onDragEnter: onOver,
    onDragOver:  onOver,
    onDragLeave: (e: React.DragEvent<HTMLElement>) => leave(e, marked ?? e.currentTarget),
    onDrop:      (e: React.DragEvent<HTMLElement>) => drop(e, targetOf(e)?.found ?? null),
  };
}

/**
 * Start dragging `paths`: they go with the drag under their own type, and a badge saying how
 * many follows the pointer in place of a picture of the row.
 */
export function startEntryDrag(e: React.DragEvent, paths: string[]): void {
  e.dataTransfer.setData(ENTRY_DRAG_TYPE, JSON.stringify(paths));
  e.dataTransfer.effectAllowed = "copyMove";
  const badge = document.createElement("div");
  badge.textContent = itemCount(paths.length);
  // Off screen but rendered: the browser takes a picture of it when the drag starts.
  Object.assign(badge.style, {
    position: "fixed", top: "-1000px", left: "-1000px", padding: "4px 10px", borderRadius: "9999px",
    background: "#2563eb", color: "#fff", font: "600 12px system-ui, sans-serif", whiteSpace: "nowrap",
  });
  document.body.appendChild(badge);
  e.dataTransfer.setDragImage(badge, -8, -8);
  setTimeout(() => badge.remove(), 0);
  useEntryDragStore.getState().startDrag(paths);
}

/** The drag ended, dropped or not: nothing stays lit, and no drag is under way. */
export function endEntryDrag(): void {
  markDropTarget(null);
  useEntryDragStore.getState().endDrag();
}
