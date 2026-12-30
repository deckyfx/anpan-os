import { create } from "zustand";
import {
  DEFAULT_VIEW_OPTIONS, isDefault, parseViewOptions, sortFromHeader, startOfDay,
  type SortKey, type ViewOptions,
} from "../pages/files/view-options";

/** Where this browser keeps its view options: one JSON value, per browser, never on the server. */
export const VIEW_OPTIONS_KEY = "anpan.files.view";

/** The stored options, or the defaults when there are none, they do not parse, or storage is blocked. */
function readStored(): ViewOptions {
  try {
    const text = globalThis.localStorage?.getItem(VIEW_OPTIONS_KEY);
    return parseViewOptions(text ? JSON.parse(text) : null);
  } catch {
    return parseViewOptions(null);
  }
}

/** Keep `options`; the defaults clear the entry instead. A full or blocked storage is ignored. */
function writeStored(options: ViewOptions): void {
  try {
    if (isDefault(options)) globalThis.localStorage?.removeItem(VIEW_OPTIONS_KEY);
    else globalThis.localStorage?.setItem(VIEW_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // Private browsing or a full quota: the options still apply until the page reloads.
  }
}

interface ViewOptionsState {
  options:   ViewOptions;
  /** Group headings folded away, by key. For this page only: not kept. */
  collapsed: ReadonlySet<string>;
  /**
   * The start of today: what date groups are worked out against, by the listing and by the
   * selection alike, so both put an entry in the same group. Moves on with `refreshDay`.
   */
  today:     number;
  /** Move `today` on if the day has changed (a page left open past midnight). */
  refreshDay:  () => void;
  /** Change some options, and keep them. */
  update:      (patch: Partial<ViewOptions>) => void;
  /** Put back options as they were (the dialog's Cancel). */
  replace:     (options: ViewOptions) => void;
  /** A click on a column header: sort by it, or the other way if it already sorts. */
  sortBy:      (key: SortKey) => void;
  toggleGroup: (key: string) => void;
}

export const useViewOptionsStore = create<ViewOptionsState>((set, get) => ({
  options:   readStored(),
  collapsed: new Set<string>(),
  today:     startOfDay(Date.now()),

  refreshDay: () => {
    const today = startOfDay(Date.now());
    if (today !== get().today) set({ today });
  },

  update: (patch) => {
    const prev = get().options;
    const options = { ...prev, ...patch };
    writeStored(options);
    // Another grouping has other headings: none of the old ones is folded.
    set(patch.group !== undefined && patch.group !== prev.group ? { options, collapsed: new Set() } : { options });
  },

  replace: (options) => {
    writeStored(options);
    set(s => (s.options.group !== options.group ? { options, collapsed: new Set() } : { options }));
  },

  sortBy: (key) => get().update(sortFromHeader(get().options, key)),

  toggleGroup: (key) => set(s => {
    const collapsed = new Set(s.collapsed);
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    return { collapsed };
  }),
}));

export { DEFAULT_VIEW_OPTIONS };
