import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";

/**
 * The rectangle selection's press, release, Escape and cancel, driven without a browser: a
 * fake listing with three rows, a fake window to send pointer and key events through, and
 * animation frames that run only when a test says so (so a release can come before one).
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
const rect = (top: number, bottom: number): Rect => ({ left: 0, right: 500, top, bottom, width: 500, height: bottom - top });

const saved: Record<string, unknown> = {};
let frames: FrameRequestCallback[] = [];

class FakeElement extends EventTarget {
  closest(): null { return null; }
}

/** The listing: 500 × 500, not scrolled, holding rows a (0–30), b (30–60) and c (60–90). */
const rows = [["/d/a", 0, 30], ["/d/b", 30, 60], ["/d/c", 60, 90]].map(([path, top, bottom]) => ({
  dataset: { entry: path as string },
  getBoundingClientRect: () => rect(top as number, bottom as number),
}));
const listing = {
  getBoundingClientRect: () => rect(0, 500),
  scrollTop: 0, scrollLeft: 0, clientLeft: 0, clientTop: 0, clientWidth: 500, clientHeight: 500,
  style: {} as Record<string, string>,
  setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false,
  querySelectorAll: () => rows,
} as unknown as HTMLElement;
const box = { current: null };

beforeAll(() => {
  for (const k of ["window", "Element", "requestAnimationFrame", "cancelAnimationFrame"]) saved[k] = (globalThis as Record<string, unknown>)[k];
  const win = Object.assign(new EventTarget(), { getSelection: () => null, location: { origin: "http://localhost" } });
  Object.assign(globalThis, {
    window: win,
    Element: FakeElement,
    requestAnimationFrame: (cb: FrameRequestCallback) => frames.push(cb),
    cancelAnimationFrame: () => {},
  });
});

/** Let the timers a release schedules (swallowNextClick's clean-up, which uses `window`) run. */
const drainTimers = () => new Promise<void>(resolve => setTimeout(resolve, 5));

afterAll(async () => {
  // While the fake window is still installed: a timer left over would find no window after.
  await drainTimers();
  Object.assign(globalThis, saved);
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState(useFileStore.getInitialState(), true);
});

beforeEach(() => { frames = []; });
afterEach(drainTimers);

/** A pointer event through the fake window. */
function send(type: string, x: number, y: number, keys: Partial<Record<"ctrlKey" | "shiftKey" | "metaKey", boolean>> = {}) {
  globalThis.window.dispatchEvent(Object.assign(new Event(type), { pointerId: 1, clientX: x, clientY: y, ctrlKey: false, metaKey: false, shiftKey: false, ...keys }));
}

/** A mouse press at (x, y) on the listing's empty space. */
async function press(x: number, y: number) {
  const { beginMarquee } = await import("../src/public/app/pages/files/useMarquee");
  const session = { current: null };
  beginMarquee({ pointerId: 1, pointerType: "mouse", button: 0, clientX: x, clientY: y, ctrlKey: false, metaKey: false, shiftKey: false, target: new FakeElement() }, listing, box, session);
  return session;
}

test("a release before any frame has run still selects what the rectangle reached", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ selectedPaths: new Set(), selectionAnchor: null });
  await press(400, 45);
  send("pointermove", 410, 55);
  // Let go further down, over c, with no animation frame in between.
  send("pointerup", 420, 75);
  expect([...useFileStore.getState().selectedPaths].sort()).toEqual(["/d/b", "/d/c"]);
  expect(useFileStore.getState().selectionAnchor).toBe("/d/b");
});

test("Escape puts back the selection and the anchor a Shift+click extends from", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ selectedPaths: new Set(["/d/a"]), selectionAnchor: "/d/a" });
  await press(400, 45);
  send("pointermove", 420, 75, { ctrlKey: true });
  for (const f of frames.splice(0)) f(0);
  expect([...useFileStore.getState().selectedPaths].sort()).toEqual(["/d/a", "/d/b", "/d/c"]);
  globalThis.window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  expect([...useFileStore.getState().selectedPaths]).toEqual(["/d/a"]);
  expect(useFileStore.getState().selectionAnchor).toBe("/d/a");
  // The release after Escape changes nothing.
  send("pointerup", 420, 75);
  expect([...useFileStore.getState().selectedPaths]).toEqual(["/d/a"]);
});

test("a pointer the browser takes over undoes the rectangle", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ selectedPaths: new Set(["/d/a"]), selectionAnchor: "/d/a" });
  await press(400, 45);
  send("pointermove", 420, 75);
  for (const f of frames.splice(0)) f(0);
  expect([...useFileStore.getState().selectedPaths].sort()).toEqual(["/d/b", "/d/c"]);
  send("pointercancel", 420, 75);
  expect([...useFileStore.getState().selectedPaths]).toEqual(["/d/a"]);
  expect(useFileStore.getState().selectionAnchor).toBe("/d/a");
});

test("a press that does not move past the threshold selects nothing: it stays a click", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ selectedPaths: new Set(["/d/a"]), selectionAnchor: "/d/a" });
  await press(400, 45);
  send("pointermove", 402, 46);
  send("pointerup", 402, 46);
  expect([...useFileStore.getState().selectedPaths]).toEqual(["/d/a"]);
});

test("the clean-up after a rectangle does not need `window` to still be there when it runs", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ selectedPaths: new Set(), selectionAnchor: null });
  await press(400, 45);
  send("pointermove", 420, 75);
  send("pointerup", 420, 75);
  // The page going away (or a test restoring its globals) before the timer runs.
  const fake = globalThis.window;
  Object.assign(globalThis, { window: undefined });
  try {
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  } finally {
    Object.assign(globalThis, { window: fake });
  }
  expect(useFileStore.getState().selectedPaths.size).toBe(2);
});
