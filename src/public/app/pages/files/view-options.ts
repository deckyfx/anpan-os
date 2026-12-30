/**
 * How this browser shows a folder: the list's columns (which, in what order, how wide), how
 * entries are sorted and grouped, and how high the rows are.
 *
 * Pure, so the list, its header, the options dialog and the tests share one set of rules.
 * The column model follows Hoard's (its listLayout.ts): the name always leads and takes the
 * room left; each other column can be shown, hidden, moved and resized; a resize moves the
 * edge at a column's start, the column before it taking what this one gives up.
 *
 * Sort and grouping apply to the icons view as well; the columns only to the list.
 */
import { ARCHIVE_EXTS, AUDIO_EXTS, CODE_BADGES, IMAGE_EXTS, VIDEO_EXTS } from "./constants";
import type { FileEntry } from "./types";

// ─── Columns ────────────────────────────────────────────────────────────────

/** A column that can be shown, moved and resized. Name is not one: it always leads. */
export type ColumnKey = "type" | "size" | "modified" | "created" | "mode" | "owner";

/** Every column, in the order a new browser has them. */
export const COLUMN_KEYS: readonly ColumnKey[] = ["type", "size", "modified", "created", "mode", "owner"];

/** The least and most a column may measure, in pixels at the usual text size. */
export const COLUMN_WIDTH = { min: 56, max: 640 } as const;

/** The least the name takes, whatever the other columns ask for. */
export const NAME_MIN_WIDTH = 200;

/** One column as laid out; `width` is null for the width it came with. */
export interface Column {
  key:   ColumnKey;
  shown: boolean;
  width: number | null;
}

/** What sorts a listing. */
export type SortKey = "name" | "type" | "size" | "modified" | "created";
export type SortDirection = "asc" | "desc";

/** What a column is called, how wide it is unless resized, and how it lines up. */
export interface ColumnInfo {
  label: string;
  /** A line under its name in the options dialog. */
  hint:  string;
  width: number;
  /** Clicking its header sorts by this. */
  sort?: SortKey;
  /** Numbers and dates line up at the end. */
  end?:  boolean;
  /** Not shown until chosen. */
  hidden?: boolean;
}

export const COLUMN_INFO: Readonly<Record<ColumnKey, ColumnInfo>> = {
  type:     { label: "Type",        hint: "Extension, or “folder”",  width: 96,  sort: "type" },
  size:     { label: "Size",        hint: "Folders show —",          width: 112, sort: "size", end: true },
  modified: { label: "Modified",    hint: "Last changed",            width: 136, sort: "modified", end: true },
  created:  { label: "Created",     hint: "When it was made, where the disk records it", width: 136, sort: "created", end: true, hidden: true },
  mode:     { label: "Permissions", hint: "Read, write and run, for owner, group and others", width: 120, hidden: true },
  owner:    { label: "Owner",       hint: "The user it belongs to",  width: 112, hidden: true },
};

const DEFAULT_COLUMNS: readonly Column[] = COLUMN_KEYS.map(key => ({ key, shown: COLUMN_INFO[key].hidden !== true, width: null }));

/** The columns as stored, each once, with those an older version did not have at the end. */
export function completeColumns(stored: readonly Column[]): Column[] {
  const kept = stored.filter(({ key }, i) => stored.findIndex(other => other.key === key) === i);
  return [...kept, ...DEFAULT_COLUMNS.filter(({ key }) => !kept.some(one => one.key === key))];
}

/** The columns the list has, in order. */
export const shownColumns = (columns: readonly Column[]): Column[] => columns.filter(c => c.shown);

/** How wide a column is, in pixels at the usual text size. */
export const widthOf = ({ key, width }: Column): number => width ?? COLUMN_INFO[key].width;

/** The CSS width of so many pixels, growing with the reader's text size. */
export const remOf = (pixels: number): string => `${pixels / 16}rem`;

/**
 * The list's grid columns: the checkbox, the name taking the room left, then each shown
 * column at its width.
 */
export function gridTemplate(columns: readonly Column[], checkbox: string): string {
  return [checkbox, `minmax(${remOf(NAME_MIN_WIDTH)}, 1fr)`, ...shownColumns(columns).map(c => remOf(widthOf(c)))].join(" ");
}

/** The least the list measures before it scrolls sideways, in pixels, the checkbox aside. */
export function listMinWidth(columns: readonly Column[]): number {
  return shownColumns(columns).reduce((sum, c) => sum + widthOf(c), NAME_MIN_WIDTH);
}

/** The columns with `key` shown or hidden. */
export const showColumn = (columns: readonly Column[], key: ColumnKey, shown: boolean): Column[] =>
  columns.map(c => (c.key === key ? { ...c, shown } : c));

/** The columns with `key` moved to where `over` is, pushing `over` towards where `key` was. */
export function moveColumn(columns: readonly Column[], key: ColumnKey, over: ColumnKey): Column[] {
  const moved = columns.find(c => c.key === key);
  const to = columns.findIndex(c => c.key === over);
  if (moved === undefined || to === -1 || key === over) return [...columns];
  return columns.filter(c => c !== moved).toSpliced(to, 0, moved);
}

/** The columns with `key` one place earlier or later. */
export function stepColumn(columns: readonly Column[], key: ColumnKey, by: -1 | 1): Column[] {
  const over = columns[columns.findIndex(c => c.key === key) + by];
  return over === undefined ? [...columns] : moveColumn(columns, key, over.key);
}

/** Which side of `over` a drop of `key` lands on: the side away from where `key` is now. */
export function dropSide(columns: readonly Column[], key: ColumnKey, over: ColumnKey): "before" | "after" {
  return columns.findIndex(c => c.key === key) < columns.findIndex(c => c.key === over) ? "after" : "before";
}

/** The columns with `key` set to `width`, within the limits, a whole number of pixels. */
export function setWidth(columns: readonly Column[], key: ColumnKey, width: number): Column[] {
  const w = Math.round(Math.min(COLUMN_WIDTH.max, Math.max(COLUMN_WIDTH.min, width)));
  return columns.map(c => (c.key === key ? { ...c, width: w } : c));
}

/**
 * The columns after the edge at the start of `key` moved `by` pixels towards the end. The
 * column before it takes what this one gives, so the edge stays under the pointer and no
 * other column moves. Before the first column is the name, which takes the room by itself.
 */
export function moveEdge(columns: readonly Column[], key: ColumnKey, by: number): Column[] {
  const shown = shownColumns(columns);
  const at = shown.findIndex(c => c.key === key);
  const column = shown[at];
  if (column === undefined) return [...columns];
  const before = shown[at - 1];
  const { min, max } = COLUMN_WIDTH;
  const width = widthOf(column);
  const least = Math.max(width - max, before === undefined ? -Infinity : min - widthOf(before));
  const most = Math.min(width - min, before === undefined ? Infinity : max - widthOf(before));
  const moved = Math.round(Math.min(most, Math.max(least, by)));
  if (moved === 0) return [...columns];
  return columns.map(c =>
    c.key === column.key ? { ...c, width: width - moved }
    : before !== undefined && c.key === before.key ? { ...c, width: widthOf(before) + moved }
    : c);
}

// ─── Options ────────────────────────────────────────────────────────────────

export type GroupBy = "none" | "kind" | "modified" | "created" | "size" | "letter";
export type RowSize = "comfortable" | "compact";

/** Everything the options dialog changes for the listing. */
export interface ViewOptions {
  columns:      Column[];
  rows:         RowSize;
  sort:         SortKey;
  dir:          SortDirection;
  /** Folders above files whatever the sort. */
  foldersFirst: boolean;
  /** "Episode 2" before "Episode 10". */
  natural:      boolean;
  group:        GroupBy;
  /** A group's heading folds it away. */
  collapsible:  boolean;
  /** Each heading says how many entries it has. */
  counts:       boolean;
}

export const DEFAULT_VIEW_OPTIONS: ViewOptions = {
  columns:      [...DEFAULT_COLUMNS],
  rows:         "comfortable",
  sort:         "name",
  dir:          "asc",
  foldersFirst: true,
  natural:      true,
  group:        "none",
  collapsible:  true,
  counts:       true,
};

export const SORT_KEYS: readonly SortKey[] = ["name", "type", "size", "modified", "created"];
export const GROUP_KEYS: readonly GroupBy[] = ["none", "kind", "modified", "created", "size", "letter"];

/** Each sort's name, and how each direction reads for it. */
export const SORT_INFO: Readonly<Record<SortKey, { label: string; asc: string; desc: string }>> = {
  name:     { label: "Name",          asc: "A → Z",          desc: "Z → A" },
  type:     { label: "Type",          asc: "A → Z",          desc: "Z → A" },
  size:     { label: "Size",          asc: "Smallest first", desc: "Largest first" },
  modified: { label: "Date modified", asc: "Oldest first",   desc: "Newest first" },
  created:  { label: "Date created",  asc: "Oldest first",   desc: "Newest first" },
};

/** Which way a header click first sorts: names A to Z, sizes and dates largest and newest first. */
export const FIRST_DIRECTION: Readonly<Record<SortKey, SortDirection>> = {
  name: "asc", type: "asc", size: "desc", modified: "desc", created: "desc",
};

export const GROUP_INFO: Readonly<Record<GroupBy, { label: string; hint: string }>> = {
  none:     { label: "No grouping",   hint: "One list" },
  kind:     { label: "Kind",          hint: "Folders, Videos, Audio, Images, Documents, Code, Archives, Other" },
  modified: { label: "Date modified", hint: "Today, Yesterday, Last 7 days, Last 30 days, Older" },
  created:  { label: "Date created",  hint: "Today, Yesterday, Last 7 days, Last 30 days, Older" },
  size:     { label: "Size",          hint: "Under 1 MB, Up to 100 MB, Up to 1 GB, Over 1 GB" },
  letter:   { label: "First letter",  hint: "A, B, C … and # for digits and symbols" },
};

/** The sort after a click on `key`'s header: that column, or the other way if it already sorts. */
export function sortFromHeader(options: ViewOptions, key: SortKey): Pick<ViewOptions, "sort" | "dir"> {
  if (options.sort === key) return { sort: key, dir: options.dir === "asc" ? "desc" : "asc" };
  return { sort: key, dir: FIRST_DIRECTION[key] };
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : fallback;
const bool = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);

/**
 * Options read back from storage: anything missing or not what it should be takes the
 * default, a column a later version added is appended, and nothing throws.
 */
export function parseViewOptions(raw: unknown): ViewOptions {
  const d = DEFAULT_VIEW_OPTIONS;
  if (typeof raw !== "object" || raw === null) return { ...d, columns: [...d.columns] };
  const o = raw as Record<string, unknown>;
  const columns: Column[] = [];
  if (Array.isArray(o.columns)) {
    for (const c of o.columns as unknown[]) {
      if (typeof c !== "object" || c === null) continue;
      const { key, shown, width } = c as Record<string, unknown>;
      if (!(COLUMN_KEYS as readonly unknown[]).includes(key)) continue;
      const w = typeof width === "number" && Number.isFinite(width)
        ? Math.round(Math.min(COLUMN_WIDTH.max, Math.max(COLUMN_WIDTH.min, width)))
        : null;
      columns.push({ key: key as ColumnKey, shown: bool(shown, COLUMN_INFO[key as ColumnKey].hidden !== true), width: w });
    }
  }
  return {
    columns:      completeColumns(columns),
    rows:         oneOf(o.rows, ["comfortable", "compact"] as const, d.rows),
    sort:         oneOf(o.sort, SORT_KEYS, d.sort),
    dir:          oneOf(o.dir, ["asc", "desc"] as const, d.dir),
    foldersFirst: bool(o.foldersFirst, d.foldersFirst),
    natural:      bool(o.natural, d.natural),
    group:        oneOf(o.group, GROUP_KEYS, d.group),
    collapsible:  bool(o.collapsible, d.collapsible),
    counts:       bool(o.counts, d.counts),
  };
}

/** Whether `options` are the defaults, so storage can be cleared rather than written. */
export function isDefault(options: ViewOptions): boolean {
  return JSON.stringify(options) === JSON.stringify(DEFAULT_VIEW_OPTIONS);
}

// ─── Sorting and grouping ───────────────────────────────────────────────────

/**
 * Whether a time is known. Null (a creation time the filesystem keeps none of) is not; 0 and
 * earlier are real times (a file stamped 1970) and sort and group as such.
 */
const known = (t: number | null | undefined): t is number => typeof t === "number" && Number.isFinite(t);

/** `entries` in the order `options` sorts them; a new array. Unknown times go last both ways. */
export function sortForView<T extends FileEntry>(entries: readonly T[], options: ViewOptions): T[] {
  const collator = new Intl.Collator(undefined, { numeric: options.natural, sensitivity: "base" });
  const byName = (a: T, b: T) => collator.compare(a.name, b.name);
  const time = (key: "modified" | "created") => (a: T, b: T): number | null => {
    const x = a[key], y = b[key];
    if (!known(x) || !known(y)) return known(x) === known(y) ? 0 : null;
    return x - y;
  };
  const compare: (a: T, b: T) => number | null = {
    name: byName,
    type: (a: T, b: T) => collator.compare(a.isDir ? "" : a.ext, b.isDir ? "" : b.ext),
    size: (a: T, b: T) => a.size - b.size,
    modified: time("modified"),
    created: time("created"),
  }[options.sort];
  const factor = options.dir === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (options.foldersFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const c = compare(a, b);
    // null: one side has no value, and it goes last whichever way the sort runs.
    if (c === null) return known(options.sort === "created" ? a.created : a.modified) ? -1 : 1;
    return factor * c || byName(a, b);
  });
}

/** What kind of entry this is, by its extension. */
export function kindOf(entry: FileEntry): string {
  if (entry.isDir) return "Folders";
  const ext = entry.ext;
  if (VIDEO_EXTS.has(ext)) return "Videos";
  if (AUDIO_EXTS.has(ext)) return "Audio";
  if (IMAGE_EXTS.has(ext)) return "Images";
  if (ARCHIVE_EXTS.has(ext)) return "Archives";
  if (DOCUMENT_EXTS.has(ext)) return "Documents";
  // Own keys only: `in` would also take "constructor" and the other inherited names.
  if (Object.hasOwn(CODE_BADGES, ext)) return "Code";
  return "Other";
}
const DOCUMENT_EXTS = new Set(["pdf", "txt", "md", "doc", "docx", "odt", "rtf", "srt", "ass", "vtt", "csv", "xls", "xlsx", "ods", "ppt", "pptx", "epub"]);

const KIND_ORDER = ["Folders", "Videos", "Audio", "Images", "Documents", "Code", "Archives", "Other"];
const AGES = ["Today", "Yesterday", "Last 7 days", "Last 30 days", "Older"];
const SIZES = ["Folders", "Under 1 MB", "Up to 100 MB", "Up to 1 GB", "Over 1 GB"];
const MB = 1024 * 1024;

/** Which of AGES a time falls in, by the reader's own calendar days; unknown is "Unknown". */
function ageOf(time: number | null | undefined, now: number): string {
  if (!known(time)) return "Unknown";
  const today = new Date(now);
  const daysAgo = (days: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days).getTime();
  const at = [0, 1, 6, 29].findIndex(days => time >= daysAgo(days));
  return AGES[at === -1 ? AGES.length - 1 : at]!;
}

/** The heading an entry goes under, and its place among the headings. */
function headingOf(entry: FileEntry, group: GroupBy, now: number): { title: string; rank: number } {
  switch (group) {
    case "kind": {
      const title = kindOf(entry);
      return { title, rank: KIND_ORDER.indexOf(title) };
    }
    case "modified":
    case "created": {
      const title = ageOf(entry[group], now);
      return { title, rank: title === "Unknown" ? AGES.length : AGES.indexOf(title) };
    }
    case "size": {
      // "Up to" includes the size it names; "Under 1 MB" does not reach 1 MB.
      const title = entry.isDir ? "Folders" : entry.size < MB ? "Under 1 MB" : entry.size <= 100 * MB ? "Up to 100 MB" : entry.size <= 1024 * MB ? "Up to 1 GB" : "Over 1 GB";
      return { title, rank: SIZES.indexOf(title) };
    }
    default: {
      // The first code point, not the first UTF-16 unit: a letter outside the basic plane is two.
      const first = (Array.from(entry.name)[0] ?? "").toLocaleUpperCase();
      // A letter of any script heads its own group; digits and symbols share "#", which leads.
      return /\p{L}/u.test(first) ? { title: first, rank: 1 } : { title: "#", rank: 0 };
    }
  }
}

/** Entries under one heading; `title` is null for a list without groups. */
export interface EntryGroup<T extends FileEntry = FileEntry> {
  key:     string;
  title:   string | null;
  entries: T[];
}

/**
 * The entries as the listing shows them, top to bottom: sorted, then split under headings, so
 * each group keeps the sort. Sorting a date or a size the other way turns its groups round, and
 * so does sorting names Z to A when grouped by first letter.
 */
export function arrange<T extends FileEntry>(entries: readonly T[], options: ViewOptions, now: number): EntryGroup<T>[] {
  const sorted = sortForView(entries, options);
  if (options.group === "none") return [{ key: "all", title: null, entries: sorted }];
  const groups = new Map<string, { rank: number; entries: T[] }>();
  for (const entry of sorted) {
    const { title, rank } = headingOf(entry, options.group, now);
    const found = groups.get(title);
    if (found) found.entries.push(entry);
    else groups.set(title, { rank, entries: [entry] });
  }
  const reversed =
    ((options.group === "modified" || options.group === "created") && options.sort === options.group && options.dir === "asc") ||
    (options.group === "size" && options.sort === "size" && options.dir === "desc") ||
    (options.group === "letter" && options.sort === "name" && options.dir === "desc");
  const collator = new Intl.Collator(undefined, { sensitivity: "base" });
  return [...groups]
    .sort(([ta, a], [tb, b]) => {
      // Folders stay first, and Unknown last, whichever way the groups run.
      const pin = (t: string) => (t === "Folders" ? -1 : t === "Unknown" ? 1 : 0);
      return pin(ta) - pin(tb) || (reversed ? -1 : 1) * ((a.rank - b.rank) || collator.compare(ta, tb));
    })
    .map(([title, { entries: under }]) => ({ key: title, title, entries: under }));
}

/** The groups folded now: none while groups cannot fold, whatever was folded before. */
export function foldedGroups(options: ViewOptions, collapsed: ReadonlySet<string>): ReadonlySet<string> {
  return options.collapsible ? collapsed : new Set<string>();
}

/** The entries in the order they are on screen, folded groups left out: what a Shift+click range runs over. */
export function displayOrder<T extends FileEntry>(groups: readonly EntryGroup<T>[], collapsed: ReadonlySet<string>): T[] {
  return groups.flatMap(g => (g.title !== null && collapsed.has(g.key) ? [] : g.entries));
}

/** The start of the reader's day containing `time`: the "now" date groups are worked out against. */
export function startOfDay(time: number): number {
  const d = new Date(time);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// ─── Cells ──────────────────────────────────────────────────────────────────

/** Permission bits ("755") as read, write and run letters ("rwxr-xr-x"), with a d for a folder. */
export function permissionsText(mode: string, isDir: boolean): string {
  const bits = Number.parseInt(mode, 8);
  if (!Number.isFinite(bits)) return "—";
  const flags = "rwxrwxrwx".split("").map((ch, i) => (bits & (1 << (8 - i)) ? ch : "-")).join("");
  return (isDir ? "d" : "-") + flags;
}
