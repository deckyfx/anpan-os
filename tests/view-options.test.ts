import { test, expect, describe, afterEach } from "bun:test";
import {
  COLUMN_INFO, COLUMN_KEYS, COLUMN_WIDTH, DEFAULT_VIEW_OPTIONS, NAME_MIN_WIDTH,
  arrange, completeColumns, displayOrder, dropSide, foldedGroups, startOfDay, gridTemplate, isDefault, kindOf, listMinWidth, moveColumn, moveEdge,
  parseViewOptions, permissionsText, setWidth, showColumn, sortForView, sortFromHeader, stepColumn, widthOf,
  type Column, type ViewOptions,
} from "../src/public/app/pages/files/view-options";
import { formatDate, formatSize } from "../src/public/app/pages/files/helpers";
import type { FileEntry } from "../src/public/app/pages/files/types";

/**
 * The view options' rules: the column model (show, move, resize), how a folder is sorted and
 * grouped, and what is read back from storage. The list, its header, the options dialog and
 * the store all go by these.
 */

const DAY = 86_400_000;
/** Noon on a fixed day, so "today" and "yesterday" do not depend on when the test runs. */
const NOW = new Date(2026, 11, 30, 12, 0, 0).getTime();

const file = (name: string, size: number, ageDays: number, extra: Partial<FileEntry> = {}): FileEntry => {
  const dot = name.lastIndexOf(".");
  return {
    name, path: `/d/${name}`, isDir: false, size, modified: NOW - ageDays * DAY,
    ext: dot > 0 ? name.slice(dot + 1).toLowerCase() : "", mode: "644", uid: 1000, gid: 1000,
    created: NOW - (ageDays + 1) * DAY, owner: "decky", ...extra,
  };
};
const folder = (name: string, ageDays = 1): FileEntry => ({ ...file(name, 0, ageDays), isDir: true, ext: "" });
const opts = (patch: Partial<ViewOptions> = {}): ViewOptions => ({ ...DEFAULT_VIEW_OPTIONS, columns: [...DEFAULT_VIEW_OPTIONS.columns], ...patch });
const names = (list: readonly FileEntry[]) => list.map(e => e.name);
const cols = (patch: Partial<Record<Column["key"], Partial<Column>>> = {}): Column[] =>
  DEFAULT_VIEW_OPTIONS.columns.map(c => ({ ...c, ...patch[c.key] }));

describe("columns", () => {
  test("a new browser shows Type, Size and Modified; Created, Permissions and Owner wait to be chosen", () => {
    expect(DEFAULT_VIEW_OPTIONS.columns.filter(c => c.shown).map(c => c.key)).toEqual(["type", "size", "modified"]);
    expect(DEFAULT_VIEW_OPTIONS.columns.map(c => c.key)).toEqual([...COLUMN_KEYS]);
  });

  test("a stored layout keeps its order, drops repeats, and gains the columns a later version added at the end", () => {
    const stored: Column[] = [
      { key: "size", shown: true, width: 150 }, { key: "type", shown: false, width: null }, { key: "size", shown: false, width: 99 },
    ];
    const complete = completeColumns(stored);
    expect(complete.map(c => c.key)).toEqual(["size", "type", "modified", "created", "mode", "owner"]);
    expect(complete[0]).toEqual({ key: "size", shown: true, width: 150 });
    expect(complete.find(c => c.key === "created")).toEqual({ key: "created", shown: false, width: null });
  });

  test("show, move one place, move onto another, and which side a drop lands on", () => {
    expect(showColumn(cols(), "owner", true).find(c => c.key === "owner")?.shown).toBe(true);
    expect(stepColumn(cols(), "size", -1).map(c => c.key).slice(0, 3)).toEqual(["size", "type", "modified"]);
    // The first and last cannot go further.
    expect(stepColumn(cols(), "type", -1).map(c => c.key)).toEqual([...COLUMN_KEYS]);
    expect(stepColumn(cols(), "owner", 1).map(c => c.key)).toEqual([...COLUMN_KEYS]);
    // Moved onto a later column: it lands after it, and the others close up.
    expect(moveColumn(cols(), "type", "modified").map(c => c.key).slice(0, 3)).toEqual(["size", "modified", "type"]);
    expect(dropSide(cols(), "type", "modified")).toBe("after");
    expect(dropSide(cols(), "modified", "type")).toBe("before");
  });

  test("a resize moves the edge at a column's start: the column before takes what this one gives", () => {
    // Size's start edge 20 px left: Size widens, Type (before it) narrows by as much.
    const moved = moveEdge(cols(), "size", -20);
    expect(widthOf(moved.find(c => c.key === "size")!)).toBe(COLUMN_INFO.size.width + 20);
    expect(widthOf(moved.find(c => c.key === "type")!)).toBe(COLUMN_INFO.type.width - 20);
    expect(widthOf(moved.find(c => c.key === "modified")!)).toBe(COLUMN_INFO.modified.width);
    // The first column has the name before it, which takes the room by itself.
    const first = moveEdge(cols(), "type", -30);
    expect(widthOf(first.find(c => c.key === "type")!)).toBe(COLUMN_INFO.type.width + 30);
  });

  test("a resize stops at the limits on both sides, and widths are whole pixels", () => {
    const squeezed = moveEdge(cols(), "size", 10_000);
    expect(widthOf(squeezed.find(c => c.key === "size")!)).toBe(COLUMN_WIDTH.min);
    // Type grows by exactly what Size gave up.
    expect(widthOf(squeezed.find(c => c.key === "type")!)).toBe(COLUMN_INFO.type.width + COLUMN_INFO.size.width - COLUMN_WIDTH.min);
    const stretched = moveEdge(cols(), "size", -10_000);
    // Type cannot go under the minimum, so Size gets only what Type can give.
    expect(widthOf(stretched.find(c => c.key === "type")!)).toBe(COLUMN_WIDTH.min);
    expect(widthOf(moveEdge(cols(), "type", -3.6).find(c => c.key === "type")!)).toBe(COLUMN_INFO.type.width + 4);
    // A hidden column, or the edge going nowhere, changes nothing.
    expect(moveEdge(cols(), "owner", -40)).toEqual(cols());
    expect(setWidth(cols(), "size", 9999).find(c => c.key === "size")?.width).toBe(COLUMN_WIDTH.max);
    expect(setWidth(cols(), "size", 10.4).find(c => c.key === "size")?.width).toBe(COLUMN_WIDTH.min);
  });

  test("the grid: checkbox, a name that takes the rest, then each shown column in rem", () => {
    expect(gridTemplate(cols(), "2rem")).toBe(`2rem minmax(${NAME_MIN_WIDTH / 16}rem, 1fr) 6rem 7rem 8.5rem`);
    expect(listMinWidth(cols())).toBe(NAME_MIN_WIDTH + 96 + 112 + 136);
    expect(gridTemplate(cols({ size: { shown: false } }), "2rem")).not.toContain("7rem");
  });
});

describe("stored options", () => {
  test("nothing stored, or something that is not options, is the defaults", () => {
    for (const raw of [null, undefined, 42, "x", [], { columns: "no" }]) {
      expect(parseViewOptions(raw)).toEqual(DEFAULT_VIEW_OPTIONS);
    }
  });

  test("each bad field falls back alone; widths are kept in bounds and whole; unknown columns are dropped", () => {
    const parsed = parseViewOptions({
      sort: "size", dir: "sideways", group: "kind", rows: "huge", natural: "yes", foldersFirst: false,
      columns: [{ key: "owner", shown: true, width: 9000 }, { key: "bogus", shown: true }, { key: "size", width: 12.7 }],
    });
    expect(parsed.sort).toBe("size");
    expect(parsed.dir).toBe("asc");
    expect(parsed.group).toBe("kind");
    expect(parsed.rows).toBe("comfortable");
    expect(parsed.natural).toBe(true);
    expect(parsed.foldersFirst).toBe(false);
    expect(parsed.columns[0]).toEqual({ key: "owner", shown: true, width: COLUMN_WIDTH.max });
    // `shown` missing: the column's own default (Size is shown by default).
    expect(parsed.columns[1]).toEqual({ key: "size", shown: true, width: COLUMN_WIDTH.min });
    expect(parsed.columns.map(c => c.key)).toEqual(["owner", "size", "type", "modified", "created", "mode"]);
  });

  test("the defaults are recognised, so storage can be cleared for them", () => {
    expect(isDefault(parseViewOptions(null))).toBe(true);
    expect(isDefault(opts({ sort: "size" }))).toBe(false);
  });

  test("a header click sorts by its column, names A to Z and sizes and dates largest and newest first; again reverses", () => {
    expect(sortFromHeader(opts(), "size")).toEqual({ sort: "size", dir: "desc" });
    expect(sortFromHeader(opts(), "modified")).toEqual({ sort: "modified", dir: "desc" });
    expect(sortFromHeader(opts({ sort: "size", dir: "desc" }), "size")).toEqual({ sort: "size", dir: "asc" });
    expect(sortFromHeader(opts({ sort: "size" }), "name")).toEqual({ sort: "name", dir: "asc" });
  });
});

describe("sorting", () => {
  const entries = [file("Episode 10.mp4", 300, 1), file("episode 2.mp4", 500, 3), folder("Zeta"), file("notes.txt", 10, 0), folder("alpha")];

  test("folders first, then names in the reader's language, numbers as numbers", () => {
    expect(names(sortForView(entries, opts()))).toEqual(["alpha", "Zeta", "episode 2.mp4", "Episode 10.mp4", "notes.txt"]);
  });

  test("numbers as text when asked; folders mixed in when not kept first", () => {
    expect(names(sortForView(entries, opts({ natural: false }))).slice(2, 4)).toEqual(["Episode 10.mp4", "episode 2.mp4"]);
    expect(names(sortForView(entries, opts({ foldersFirst: false })))).toEqual(["alpha", "episode 2.mp4", "Episode 10.mp4", "notes.txt", "Zeta"]);
  });

  test("by size, by date, either way, ties by name", () => {
    expect(names(sortForView(entries, opts({ sort: "size", dir: "desc" }))).slice(2)).toEqual(["episode 2.mp4", "Episode 10.mp4", "notes.txt"]);
    expect(names(sortForView(entries, opts({ sort: "modified", dir: "desc", foldersFirst: false })))).toEqual(["notes.txt", "alpha", "Episode 10.mp4", "Zeta", "episode 2.mp4"]);
    expect(names(sortForView(entries, opts({ sort: "type" }))).slice(2)).toEqual(["episode 2.mp4", "Episode 10.mp4", "notes.txt"]);
  });

  test("a creation time the disk did not keep goes last, whichever way the sort runs", () => {
    const list = [file("a", 1, 5), file("b", 1, 2, { created: null }), file("c", 1, 1)];
    expect(names(sortForView(list, opts({ sort: "created", dir: "desc" })))).toEqual(["c", "a", "b"]);
    expect(names(sortForView(list, opts({ sort: "created", dir: "asc" })))).toEqual(["a", "c", "b"]);
  });

  test("a time of 0 or before (a file stamped 1970) is a real time, not an unknown one", () => {
    const list = [file("new", 1, 0), file("epoch", 1, 0, { modified: 0 }), file("before", 1, 0, { modified: -86_400_000 })];
    expect(names(sortForView(list, opts({ sort: "modified", dir: "asc" })))).toEqual(["before", "epoch", "new"]);
    const groups = arrange(list, opts({ group: "modified" }), NOW);
    expect(groups.find(g => g.title === "Older")?.entries.map(e => e.name).sort()).toEqual(["before", "epoch"]);
    expect(groups.some(g => g.title === "Unknown")).toBe(false);
  });

  test("the input is left as it was", () => {
    const copy = [...entries];
    sortForView(entries, opts({ sort: "size" }));
    expect(entries).toEqual(copy);
  });
});

describe("grouping", () => {
  const entries = [
    file("clip.mp4", 5 * 1024 * 1024 * 1024, 0), file("song.flac", 30 * 1024 * 1024, 1), folder("Extras", 40),
    file("cover.jpg", 300_000, 3), file("notes.txt", 2_000, 10), file("app.ts", 900, 100), file("season.zip", 2 * 1024 * 1024 * 1024, 400),
    file("mystery.qqq", 1, 2),
  ];

  test("no grouping is one untitled group in the sort", () => {
    const groups = arrange(entries, opts(), NOW);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.title).toBeNull();
  });

  test("by kind, in a fixed order, each group keeping the sort", () => {
    const groups = arrange(entries, opts({ group: "kind" }), NOW);
    expect(groups.map(g => g.title)).toEqual(["Folders", "Videos", "Audio", "Images", "Documents", "Code", "Archives", "Other"]);
    expect(kindOf(file("x.MKV".toLowerCase(), 1, 0))).toBe("Videos");
    // Only declared extensions are code: an inherited object key is not one.
    expect(kindOf(file("data.constructor", 1, 0))).toBe("Other");
    expect(kindOf(file("x.tostring", 1, 0))).toBe("Other");
  });

  test("by date modified, by calendar day; oldest first turns the groups round", () => {
    const groups = arrange(entries, opts({ group: "modified" }), NOW);
    expect(groups.map(g => g.title)).toEqual(["Today", "Yesterday", "Last 7 days", "Last 30 days", "Older"]);
    expect(names(groups[0]!.entries)).toEqual(["clip.mp4"]);
    const reversed = arrange(entries, opts({ group: "modified", sort: "modified", dir: "asc" }), NOW);
    expect(reversed.map(g => g.title)).toEqual(["Older", "Last 30 days", "Last 7 days", "Yesterday", "Today"]);
  });

  test("by date created, with entries the disk kept no time for under Unknown, last", () => {
    const list = [...entries, file("lost.bin", 1, 0, { created: null })];
    const groups = arrange(list, opts({ group: "created" }), NOW);
    expect(groups.at(-1)?.title).toBe("Unknown");
    expect(names(groups.at(-1)!.entries)).toEqual(["lost.bin"]);
  });

  test("by size, folders first; largest first turns the bands round", () => {
    expect(arrange(entries, opts({ group: "size" }), NOW).map(g => g.title))
      .toEqual(["Folders", "Under 1 MB", "Up to 100 MB", "Over 1 GB"]);
    expect(arrange(entries, opts({ group: "size", sort: "size", dir: "desc" }), NOW).map(g => g.title))
      .toEqual(["Folders", "Over 1 GB", "Up to 100 MB", "Under 1 MB"]);
  });

  test("a size band includes the size it is named after", () => {
    const MB = 1024 * 1024;
    const list = [file("hundred.bin", 100 * MB, 0), file("gig.bin", 1024 * MB, 0), file("one.bin", MB, 0), file("small.bin", MB - 1, 0)];
    const band = (name: string) => arrange(list, opts({ group: "size" }), NOW).find(g => g.entries.some(e => e.name === name))?.title;
    expect(band("hundred.bin")).toBe("Up to 100 MB");
    expect(band("gig.bin")).toBe("Up to 1 GB");
    expect(band("one.bin")).toBe("Up to 100 MB");
    expect(band("small.bin")).toBe("Under 1 MB");
  });

  test("a name starting with a letter outside the basic plane goes under that letter, not #", () => {
    const groups = arrange([file("𐐀rchive.txt", 1, 0)], opts({ group: "letter" }), NOW);
    expect(groups.map(g => g.title)).toEqual(["𐐀"]);
  });

  test("by first letter, digits and symbols under #; Z to A turns them round", () => {
    const list = [file("beta", 1, 0), file("Alpha", 1, 0), file("2nd", 1, 0), file("_x", 1, 0), file("ébène", 1, 0)];
    expect(arrange(list, opts({ group: "letter", foldersFirst: false }), NOW).map(g => g.title)).toEqual(["#", "A", "B", "É"]);
    expect(arrange(list, opts({ group: "letter", foldersFirst: false, dir: "desc" }), NOW).map(g => g.title)).toEqual(["É", "B", "A", "#"]);
  });

  test("while groups cannot fold, none counts as folded, whatever was folded before", () => {
    const folded = new Set(["Videos"]);
    expect([...foldedGroups(opts({ collapsible: true }), folded)]).toEqual(["Videos"]);
    expect(foldedGroups(opts({ collapsible: false }), folded).size).toBe(0);
    expect(startOfDay(NOW)).toBe(new Date(2026, 11, 30).getTime());
  });

  test("the order on screen leaves out folded groups", () => {
    const groups = arrange(entries, opts({ group: "kind" }), NOW);
    const order = displayOrder(groups, new Set(["Videos", "Other"]));
    expect(order.some(e => e.name === "clip.mp4" || e.name === "mystery.qqq")).toBe(false);
    expect(order).toHaveLength(entries.length - 2);
    // Without groups there is nothing to fold.
    expect(displayOrder(arrange(entries, opts(), NOW), new Set(["all"]))).toHaveLength(entries.length);
  });
});

describe("cells", () => {
  test("permissions read as letters, with d for a folder", () => {
    expect(permissionsText("755", true)).toBe("drwxr-xr-x");
    expect(permissionsText("640", false)).toBe("-rw-r-----");
    expect(permissionsText("zz", false)).toBe("—");
  });

  test("sizes go up to GB and TB rather than thousands of MB", () => {
    expect(formatSize(514_001_715)).toBe("490.2 MB");
    expect(formatSize(1_288_490_188)).toBe("1.2 GB");
    expect(formatSize(3 * 1024 ** 4)).toBe("3.0 TB");
    expect(formatSize(512)).toBe("512 B");
  });

  test("a date shows the time today, day and month this year, and the year before that", () => {
    const today = formatDate(NOW - 3_600_000, NOW);
    expect(today).toMatch(/\d/);
    expect(today).not.toMatch(/2026/);
    expect(formatDate(new Date(2026, 5, 13).getTime(), NOW)).not.toMatch(/2026/);
    expect(formatDate(new Date(2025, 5, 13).getTime(), NOW)).toMatch(/2025/);
  });
});

describe("the store", () => {
  const real = globalThis.localStorage;
  afterEach(async () => {
    Object.defineProperty(globalThis, "localStorage", { value: real, configurable: true, writable: true });
    const { useViewOptionsStore } = await import("../src/public/app/stores/viewOptionsStore");
    useViewOptionsStore.setState({ options: parseViewOptions(null), collapsed: new Set() });
  });

  /** A localStorage that remembers in a Map, or throws on every call when `blocked`. */
  function fakeStorage(blocked = false) {
    const map = new Map<string, string>();
    const guard = () => { if (blocked) throw new Error("SecurityError"); };
    const storage = {
      getItem: (k: string) => { guard(); return map.get(k) ?? null; },
      setItem: (k: string, v: string) => { guard(); map.set(k, v); },
      removeItem: (k: string) => { guard(); map.delete(k); },
    };
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
    return map;
  }

  test("a change is kept in this browser, and the defaults clear the entry instead", async () => {
    const map = fakeStorage();
    const { useViewOptionsStore, VIEW_OPTIONS_KEY } = await import("../src/public/app/stores/viewOptionsStore");
    useViewOptionsStore.getState().update({ sort: "size", dir: "desc" });
    expect(JSON.parse(map.get(VIEW_OPTIONS_KEY)!)).toMatchObject({ sort: "size", dir: "desc" });
    useViewOptionsStore.getState().replace(parseViewOptions(null));
    expect(map.has(VIEW_OPTIONS_KEY)).toBe(false);
  });

  test("a header click sorts, and another grouping unfolds every heading", async () => {
    fakeStorage();
    const { useViewOptionsStore } = await import("../src/public/app/stores/viewOptionsStore");
    const s = useViewOptionsStore.getState;
    s().sortBy("modified");
    expect(s().options).toMatchObject({ sort: "modified", dir: "desc" });
    s().sortBy("modified");
    expect(s().options.dir).toBe("asc");
    s().update({ group: "kind" });
    s().toggleGroup("Videos");
    expect(s().collapsed.has("Videos")).toBe(true);
    s().update({ counts: false });
    expect(s().collapsed.has("Videos")).toBe(true);
    s().update({ group: "size" });
    expect(s().collapsed.size).toBe(0);
  });

  test("the day groups are worked out against moves on when the day changes, not before", async () => {
    fakeStorage();
    const { useViewOptionsStore } = await import("../src/public/app/stores/viewOptionsStore");
    const today = startOfDay(Date.now());
    useViewOptionsStore.setState({ today });
    const before = useViewOptionsStore.getState();
    useViewOptionsStore.getState().refreshDay();
    expect(useViewOptionsStore.getState()).toBe(before);
    useViewOptionsStore.setState({ today: today - DAY });
    useViewOptionsStore.getState().refreshDay();
    expect(useViewOptionsStore.getState().today).toBe(today);
  });

  test("blocked storage never throws; the change still applies", async () => {
    fakeStorage(true);
    const { useViewOptionsStore } = await import("../src/public/app/stores/viewOptionsStore");
    expect(() => useViewOptionsStore.getState().update({ rows: "compact" })).not.toThrow();
    expect(useViewOptionsStore.getState().options.rows).toBe("compact");
  });
});
