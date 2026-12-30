import { test, expect, describe, beforeEach } from "bun:test";
import {
  autoScrollStep, baseName, boxFrom, copyModifier, dropTargetProblem, marqueeMayStart, listedEntries,
  pastThreshold, rectSelection, sameSelection, touches, type Box, type PressTarget,
} from "../src/public/app/pages/files/drag";
import { useEntryDragStore } from "../src/public/app/stores/entryDragStore";

/**
 * Rectangle selection and drag-to-move in Files: a box drawn with the mouse selects what it
 * touches, and dragged entries drop only on a folder that can take them, after a confirmation.
 */

describe("boxFrom and pastThreshold", () => {
  test("the box is the same whichever way the pointer went", () => {
    const expected: Box = { left: 10, top: 20, right: 50, bottom: 80 };
    expect(boxFrom({ x: 10, y: 20 }, { x: 50, y: 80 })).toEqual(expected);
    expect(boxFrom({ x: 50, y: 80 }, { x: 10, y: 20 })).toEqual(expected);
    expect(boxFrom({ x: 50, y: 20 }, { x: 10, y: 80 })).toEqual(expected);
  });

  test("a press is a drag only once it moves more than 4 pixels", () => {
    const at = { x: 100, y: 100 };
    expect(pastThreshold(at, at)).toBe(false);
    expect(pastThreshold(at, { x: 104, y: 100 })).toBe(false);
    expect(pastThreshold(at, { x: 103, y: 102 })).toBe(false);
    expect(pastThreshold(at, { x: 105, y: 100 })).toBe(true);
    expect(pastThreshold(at, { x: 100, y: 95 })).toBe(true);
    expect(pastThreshold(at, { x: 104, y: 104 })).toBe(true);
  });
});

describe("touches", () => {
  const row: Box = { left: 0, top: 100, right: 500, bottom: 130 };

  test("overlapping boxes touch; separate ones do not", () => {
    expect(touches(row, { left: 10, top: 90, right: 40, bottom: 110 })).toBe(true);
    expect(touches(row, { left: 10, top: 131, right: 40, bottom: 200 })).toBe(false);
    expect(touches(row, { left: 501, top: 100, right: 600, bottom: 130 })).toBe(false);
    expect(touches(row, { left: 10, top: 0, right: 40, bottom: 99 })).toBe(false);
  });

  test("a box with no width, dragged straight down, still touches the rows it crosses", () => {
    expect(touches(row, { left: 20, top: 50, right: 20, bottom: 200 })).toBe(true);
  });

  test("edges count: a box reaching just to a row's edge touches it", () => {
    expect(touches(row, { left: 10, top: 40, right: 40, bottom: 100 })).toBe(true);
    expect(touches(row, { left: 10, top: 130, right: 40, bottom: 160 })).toBe(true);
    expect(touches(row, { left: 500, top: 110, right: 520, bottom: 120 })).toBe(true);
  });

  test("a box inside a row touches it, and so does a row inside the box", () => {
    expect(touches(row, { left: 20, top: 110, right: 30, bottom: 120 })).toBe(true);
    expect(touches(row, { left: -10, top: 0, right: 900, bottom: 900 })).toBe(true);
  });
});

describe("rectSelection", () => {
  // Three rows of a list, 30 pixels apart.
  const items = ["a", "b", "c"].map((name, i) => ({ path: `/d/${name}`, rect: { left: 0, top: i * 30, right: 400, bottom: i * 30 + 29 } }));
  const sorted = (set: Set<string>) => [...set].sort();

  test("selects every row the box touches, and only those", () => {
    expect(sorted(rectSelection(items, { left: 50, top: 10, right: 60, bottom: 40 }, new Set(), false))).toEqual(["/d/a", "/d/b"]);
    expect(sorted(rectSelection(items, { left: 50, top: 65, right: 60, bottom: 200 }, new Set(), false))).toEqual(["/d/c"]);
    expect(sorted(rectSelection(items, { left: 450, top: 0, right: 500, bottom: 100 }, new Set(), false))).toEqual([]);
  });

  test("without a modifier the box replaces the selection", () => {
    const base = new Set(["/d/c", "/elsewhere"]);
    expect(sorted(rectSelection(items, { left: 50, top: 0, right: 60, bottom: 5 }, base, false))).toEqual(["/d/a"]);
  });

  test("with Ctrl, Cmd or Shift it adds to the selection, keeping what it no longer touches", () => {
    const base = new Set(["/d/c"]);
    expect(sorted(rectSelection(items, { left: 50, top: 0, right: 60, bottom: 5 }, base, true))).toEqual(["/d/a", "/d/c"]);
    // The base is not changed in place: a box shrinking back gives it up again.
    expect(sorted(base)).toEqual(["/d/c"]);
  });
});

test("sameSelection compares the paths, not the sets", () => {
  expect(sameSelection(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(true);
  expect(sameSelection(new Set(["a"]), new Set(["a", "b"]))).toBe(false);
  expect(sameSelection(new Set(["a", "c"]), new Set(["a", "b"]))).toBe(false);
  expect(sameSelection(new Set(), new Set())).toBe(true);
});

describe("marqueeMayStart", () => {
  const press = (p: Partial<PressTarget>): PressTarget => ({ pointerType: "mouse", button: 0, onControl: false, entry: "none", ...p });

  test("a mouse or pen press on empty space or an unselected entry draws a box", () => {
    expect(marqueeMayStart(press({}))).toBe(true);
    expect(marqueeMayStart(press({ entry: "unselected" }))).toBe(true);
    expect(marqueeMayStart(press({ pointerType: "pen" }))).toBe(true);
    // A browser that does not say what pressed.
    expect(marqueeMayStart(press({ pointerType: "" }))).toBe(true);
  });

  test("a press on a selected entry drags the selection instead", () => {
    expect(marqueeMayStart(press({ entry: "selected" }))).toBe(false);
  });

  test("touch scrolls; other buttons and controls keep their own press", () => {
    expect(marqueeMayStart(press({ pointerType: "touch" }))).toBe(false);
    expect(marqueeMayStart(press({ pointerType: "touch", entry: "unselected" }))).toBe(false);
    expect(marqueeMayStart(press({ button: 2 }))).toBe(false);
    expect(marqueeMayStart(press({ button: 1 }))).toBe(false);
    expect(marqueeMayStart(press({ onControl: true }))).toBe(false);
  });
});

describe("autoScrollStep", () => {
  // A listing from y=100 to y=700.
  test("no scrolling in the middle", () => {
    expect(autoScrollStep(400, 100, 700)).toBe(0);
    expect(autoScrollStep(141, 100, 700)).toBe(0);
    expect(autoScrollStep(659, 100, 700)).toBe(0);
  });

  test("near the top it scrolls up, near the bottom down, faster closer to the edge", () => {
    const nearTop = autoScrollStep(130, 100, 700), atTop = autoScrollStep(101, 100, 700);
    expect(nearTop).toBeLessThan(0);
    expect(atTop).toBeLessThan(nearTop);
    const nearBottom = autoScrollStep(670, 100, 700), atBottom = autoScrollStep(699, 100, 700);
    expect(nearBottom).toBeGreaterThan(0);
    expect(atBottom).toBeGreaterThan(nearBottom);
  });

  test("past an edge it scrolls at full speed, no faster", () => {
    expect(autoScrollStep(20, 100, 700)).toBe(-24);
    expect(autoScrollStep(-500, 100, 700)).toBe(-24);
    expect(autoScrollStep(900, 100, 700)).toBe(24);
  });

  test("a short listing keeps a middle where nothing scrolls", () => {
    expect(autoScrollStep(130, 100, 160)).toBe(0);
    expect(autoScrollStep(105, 100, 160)).toBeLessThan(0);
    expect(autoScrollStep(100, 100, 100)).toBe(0);
  });
});

describe("dropTargetProblem", () => {
  const folder = (path: string) => ({ path, isDir: true });
  const dragged = ["/data/media/a.mp4", "/data/media/b.srt", "/data/media/shows"];

  test("another folder takes them", () => {
    expect(dropTargetProblem(dragged, folder("/data/media/films"))).toBeNull();
    expect(dropTargetProblem(dragged, folder("/data"))).toBeNull();
    expect(dropTargetProblem(dragged, folder("/"))).toBeNull();
    // A sibling whose name starts with a dragged folder's name is not inside it.
    expect(dropTargetProblem(dragged, folder("/data/media/shows-old"))).toBeNull();
  });

  test("a file takes nothing", () => {
    expect(dropTargetProblem(dragged, { path: "/data/media/c.txt", isDir: false })).not.toBeNull();
  });

  test("nor one of the dragged entries itself", () => {
    expect(dropTargetProblem(dragged, folder("/data/media/shows"))).not.toBeNull();
    expect(dropTargetProblem(dragged, { path: "/data/media/a.mp4", isDir: false })).not.toBeNull();
  });

  test("nor a folder inside a dragged folder", () => {
    expect(dropTargetProblem(dragged, folder("/data/media/shows/season 1"))).not.toBeNull();
    expect(dropTargetProblem(dragged, folder("/data/media/shows/season 1/extras"))).not.toBeNull();
  });

  test("nor the folder they are already in, however it is spelled", () => {
    expect(dropTargetProblem(dragged, folder("/data/media"))).not.toBeNull();
    expect(dropTargetProblem(dragged, folder("/data/media/"))).not.toBeNull();
    expect(dropTargetProblem(dragged, folder("/data//media"))).not.toBeNull();
  });

  test("nothing dragged drops nowhere", () => {
    expect(dropTargetProblem([], folder("/data"))).not.toBeNull();
  });
});

describe("copyModifier", () => {
  const keys = (ctrlKey: boolean, altKey: boolean) => ({ ctrlKey, altKey });

  test("Ctrl copies everywhere", () => {
    expect(copyModifier(keys(true, false), false)).toBe(true);
    expect(copyModifier(keys(true, false), true)).toBe(true);
  });

  test("Option copies on a Mac, but Alt elsewhere does not", () => {
    expect(copyModifier(keys(false, true), true)).toBe(true);
    expect(copyModifier(keys(false, true), false)).toBe(false);
  });

  test("no key moves", () => {
    expect(copyModifier(keys(false, false), false)).toBe(false);
    expect(copyModifier(keys(false, false), true)).toBe(false);
  });
});

describe("the confirmation's words", () => {
  test("baseName is the folder's own name, and / for the root", () => {
    expect(baseName("/data/media/films")).toBe("films");
    expect(baseName("/data/media/films/")).toBe("films");
    expect(baseName("/")).toBe("/");
    expect(baseName("/mnt")).toBe("mnt");
  });

  test("listedEntries lists all that fit, or one row fewer and counts the rest", () => {
    expect(listedEntries([])).toEqual({ listed: [], more: 0 });
    expect(listedEntries(["a", "b", "c"])).toEqual({ listed: ["a", "b", "c"], more: 0 });
    expect(listedEntries(["a", "b", "c", "d"])).toEqual({ listed: ["a", "b"], more: 2 });
    expect(listedEntries(["a", "b", "c", "d", "e", "f", "g"])).toEqual({ listed: ["a", "b"], more: 5 });
    expect(listedEntries(["a", "b"], 1)).toEqual({ listed: ["a"], more: 1 });
  });
});

describe("the drag store", () => {
  beforeEach(() => useEntryDragStore.setState({ dragging: null, pendingDrop: null }));

  test("a drop opens the confirmation and ends the drag; nothing else happens", () => {
    const store = useEntryDragStore.getState();
    store.startDrag(["/data/a.mp4", "/data/b.srt"]);
    expect(store.requestDrop("/data/films", false)).toBe(true);
    const { dragging, pendingDrop } = useEntryDragStore.getState();
    expect(dragging).toBeNull();
    expect(pendingDrop).toEqual({ paths: ["/data/a.mp4", "/data/b.srt"], destination: "/data/films", copy: false });
  });

  test("the copy key held at the drop is kept for the dialog's default", () => {
    useEntryDragStore.getState().startDrag(["/data/a.mp4"]);
    useEntryDragStore.getState().requestDrop("/data/films", true);
    expect(useEntryDragStore.getState().pendingDrop?.copy).toBe(true);
  });

  test("a drop where the entries cannot go, or with no drag under way, is refused", () => {
    const store = useEntryDragStore.getState();
    expect(store.requestDrop("/data/films", false)).toBe(false);
    store.startDrag(["/data/shows"]);
    expect(store.requestDrop("/data", false)).toBe(false);
    expect(store.requestDrop("/data/shows/season 1", false)).toBe(false);
    expect(useEntryDragStore.getState().pendingDrop).toBeNull();
    // The drag is still under way: it can still drop somewhere that takes it.
    expect(useEntryDragStore.getState().dragging).toEqual(["/data/shows"]);
  });

  test("ending the drag and closing the dialog clear what they hold", () => {
    const store = useEntryDragStore.getState();
    store.startDrag(["/data/a.mp4"]);
    store.endDrag();
    expect(useEntryDragStore.getState().dragging).toBeNull();
    store.startDrag(["/data/a.mp4"]);
    store.requestDrop("/data/films", false);
    useEntryDragStore.getState().closeDrop();
    expect(useEntryDragStore.getState().pendingDrop).toBeNull();
  });

  test("the store keeps its own copy of the dragged paths", () => {
    const paths = ["/data/a.mp4"];
    useEntryDragStore.getState().startDrag(paths);
    paths.push("/data/b.srt");
    expect(useEntryDragStore.getState().dragging).toEqual(["/data/a.mp4"]);
  });
});
