import { useCallback, useEffect, useRef } from "react";
import { useFileStore } from "../../stores/fileStore";
import { autoScrollStep, boxFrom, marqueeMayStart, pastThreshold, rectSelection, sameSelection, type Box, type Point } from "./drag";
import { entryElement } from "./drag-events";

/** What a press on these keeps for itself: it is never the start of a rectangle. */
const CONTROLS = "input, button, label, a, select, textarea, [role='columnheader'], [role='separator']";

/** One press in the listing, from the press until the button is let go. */
export interface Session {
  pointerId: number;
  /** Where the press was, in the listing's content (scrolling moves the content, not this). */
  start: Point;
  /** Where the pointer is now, on screen. */
  client: Point;
  /** Ctrl, Cmd or Shift held, as of the last pointer event: the rectangle adds to `base`. */
  add: boolean;
  /** The selection at the press. */
  base: ReadonlySet<string>;
  /** The Shift+click anchor at the press: put back with `base` when the rectangle is cancelled. */
  baseAnchor: string | null;
  /** Past the threshold: a rectangle is being drawn. */
  active: boolean;
  /** Escape was pressed: the selection is back as it was, and the release does nothing. */
  cancelled: boolean;
  /** Something moved (the pointer, the scroll) since the selection was last worked out. */
  dirty: boolean;
  lastScroll: number;
  frame: number;
  stop: () => void;
}

/** A point on screen as a point in `el`'s scrolled content. */
function toContent(el: HTMLElement, p: Point): Point {
  const r = el.getBoundingClientRect();
  return { x: p.x - r.left + el.scrollLeft, y: p.y - r.top + el.scrollTop };
}

/** A rectangle in `el`'s scrolled content as one on screen. */
function toClient(el: HTMLElement, b: Box): Box {
  const r = el.getBoundingClientRect();
  const dx = r.left - el.scrollLeft, dy = r.top - el.scrollTop;
  return { left: b.left + dx, top: b.top + dy, right: b.right + dx, bottom: b.bottom + dy };
}

/** Swallow the click that follows a drawn rectangle: it is no click on a row or on empty space. */
function swallowNextClick(): void {
  const swallow = (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); };
  // The window the listener went on, not whatever `window` is when the timer runs.
  const win = window;
  win.addEventListener("click", swallow, { capture: true, once: true });
  // The click, if one comes, is dispatched with the release; one that does not come is not waited for.
  setTimeout(() => win.removeEventListener("click", swallow, { capture: true }), 0);
}

/**
 * Rectangle selection in the Files listing, as in Explorer: a mouse or pen press on empty
 * space or on an entry that is not selected, once it moves past a few pixels, draws a box,
 * and the rows or tiles it touches are selected (added to the selection with Ctrl, Cmd or
 * Shift held). Near the listing's top or bottom edge the listing scrolls. A press that does
 * not move stays a click, handled as before; touch is left to scroll.
 *
 * `scroller` is the listing's scroll container, `box` the element drawn as the rectangle.
 * Returns the handler for the container's pointerdown.
 */
export function useMarquee(scroller: React.RefObject<HTMLElement | null>, box: React.RefObject<HTMLElement | null>) {
  const session = useRef<Session | null>(null);
  useEffect(() => () => session.current?.stop(), []);
  return useCallback((e: React.PointerEvent<HTMLElement>) => beginMarquee(e, scroller.current, box, session), [scroller, box]);
}

/** What beginMarquee reads of the press. */
export type MarqueePress = Pick<PointerEvent, "pointerId" | "pointerType" | "button" | "clientX" | "clientY" | "ctrlKey" | "metaKey" | "shiftKey" | "target">;

/**
 * One press in the listing `el`: if a rectangle may start there, follow the pointer until it
 * is let go (see useMarquee). `session` holds the press being followed, so a new one ends it.
 * Apart from the hook so the release, Escape and cancel paths can be tested without React.
 */
export function beginMarquee(e: MarqueePress, el: HTMLElement | null, box: { readonly current: HTMLElement | null }, session: { current: Session | null }): void {
  {
    // A press never let go of where this could see it (the window lost focus meanwhile) is over.
    session.current?.stop();
    if (!el || !(e.target instanceof Element)) return;
    // A press on the scrollbar is no press on the content.
    const r = el.getBoundingClientRect();
    if (e.clientX - r.left >= el.clientLeft + el.clientWidth || e.clientY - r.top >= el.clientTop + el.clientHeight) return;
    const row = entryElement(e.target);
    const { selectedPaths, selectionAnchor } = useFileStore.getState();
    const may = marqueeMayStart({
      pointerType: e.pointerType,
      button: e.button,
      onControl: e.target.closest(CONTROLS) !== null,
      entry: !row ? "none" : selectedPaths.has(row.dataset.entry ?? "") ? "selected" : "unselected",
    });
    if (!may) return;

    const s: Session = {
      pointerId: e.pointerId,
      start: toContent(el, { x: e.clientX, y: e.clientY }),
      client: { x: e.clientX, y: e.clientY },
      add: e.ctrlKey || e.metaKey || e.shiftKey,
      base: selectedPaths,
      baseAnchor: selectionAnchor,
      active: false,
      cancelled: false,
      dirty: true,
      lastScroll: el.scrollTop,
      frame: 0,
      stop: () => {},
    };

    /** Draw the rectangle, clipped to the listing, and select what it touches. */
    const update = () => {
      const now = toContent(el, s.client);
      const content = boxFrom(s.start, now);
      const onScreen = toClient(el, content);
      const view = el.getBoundingClientRect();
      const shape = box.current;
      if (shape) {
        const left = Math.max(onScreen.left, view.left), top = Math.max(onScreen.top, view.top);
        const right = Math.min(onScreen.right, view.right), bottom = Math.min(onScreen.bottom, view.bottom);
        Object.assign(shape.style, {
          left: `${left}px`, top: `${top}px`,
          width: `${Math.max(0, right - left)}px`, height: `${Math.max(0, bottom - top)}px`,
        });
        shape.hidden = false;
      }
      // Only the entries rendered are on screen (a folded group's are not); rows laid out
      // lazily have their estimated size, which is close enough to draw a box over.
      const items = [...el.querySelectorAll<HTMLElement>("[data-entry]")].map(item => ({
        path: item.dataset.entry ?? "", rect: item.getBoundingClientRect(),
      }));
      const next = rectSelection(items, onScreen, s.base, s.add);
      const store = useFileStore.getState();
      if (sameSelection(next, store.selectedPaths)) return;
      // The first entry touched, in the order on screen, anchors a later Shift+click.
      const first = items.find(item => next.has(item.path) && !s.base.has(item.path))?.path;
      useFileStore.setState({
        selectedPaths: next,
        selectionAnchor: first ?? (store.selectionAnchor !== null && next.has(store.selectionAnchor) ? store.selectionAnchor : null),
      });
    };

    /** Every frame while drawing: scroll near an edge, and catch up with what moved. */
    const tick = () => {
      s.frame = requestAnimationFrame(tick);
      if (s.cancelled) return;
      const view = el.getBoundingClientRect();
      const step = autoScrollStep(s.client.y, view.top, view.bottom);
      if (step !== 0) el.scrollTop += step;
      if (el.scrollTop !== s.lastScroll) { s.lastScroll = el.scrollTop; s.dirty = true; }
      if (s.dirty) { s.dirty = false; update(); }
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== s.pointerId) return;
      s.client = { x: ev.clientX, y: ev.clientY };
      s.add = ev.ctrlKey || ev.metaKey || ev.shiftKey;
      s.dirty = true;
      if (s.active || !pastThreshold(s.start, toContent(el, s.client))) return;
      s.active = true;
      // Nothing is text-selected along the way, and the pointer stays with the listing even
      // past its edge (where the scrolling happens) or outside the window.
      window.getSelection()?.removeAllRanges();
      el.style.userSelect = "none";
      try { el.setPointerCapture(s.pointerId); } catch { /* the pointer is already gone */ }
      s.frame = requestAnimationFrame(tick);
    };
    /** Put the selection, and the anchor a Shift+click extends from, back as they were at the press. */
    const restore = () => {
      s.cancelled = true;
      if (box.current) box.current.hidden = true;
      useFileStore.setState({ selectedPaths: new Set(s.base), selectionAnchor: s.baseAnchor });
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== s.pointerId) return;
      if (s.active && !s.cancelled) {
        // Where the button was let go is where the rectangle ends, even when no frame has run
        // since the last move: the update waiting for that frame is cancelled with the session.
        s.client = { x: ev.clientX, y: ev.clientY };
        s.add = ev.ctrlKey || ev.metaKey || ev.shiftKey;
        update();
      }
      if (s.active) swallowNextClick();
      s.stop();
    };
    /** The browser took the pointer over (a scroll, a system gesture): the rectangle is undone. */
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== s.pointerId) return;
      if (s.active && !s.cancelled) restore();
      s.stop();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !s.active || s.cancelled) return;
      ev.preventDefault();
      restore();
    };

    s.stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, { capture: true });
      cancelAnimationFrame(s.frame);
      if (box.current) box.current.hidden = true;
      el.style.userSelect = "";
      if (el.hasPointerCapture(s.pointerId)) el.releasePointerCapture(s.pointerId);
      session.current = null;
    };
    session.current = s;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, { capture: true });
  }
}
