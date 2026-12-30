import { useState, useEffect, useId, useMemo, useRef } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, FolderOpen, GripVertical, Info, LayoutGrid, List } from "lucide-react";
import { Dialog }        from "../../components/Dialog";
import { useFileStore, visibleEntries } from "../../stores/fileStore";
import { useViewOptionsStore } from "../../stores/viewOptionsStore";
import { ListingTable } from "./ListingTable";
import { GridView } from "./GridView";
import {
  COLUMN_INFO, COLUMN_WIDTH, DEFAULT_VIEW_OPTIONS, GROUP_INFO, GROUP_KEYS, SORT_INFO, SORT_KEYS,
  arrange, displayOrder, dropSide, moveColumn, setWidth, showColumn, stepColumn, widthOf,
  type ColumnKey, type ViewOptions,
} from "./view-options";
import type { ViewMode } from "./types";

interface Props {
  open:    boolean;
  onClose: () => void;
}

type TabId = "general" | "fields" | "sort" | "group";
const TABS: { id: TabId; label: string; scope?: string }[] = [
  { id: "general", label: "General" },
  { id: "fields",  label: "Fields", scope: "List" },
  { id: "sort",    label: "Sort",   scope: "List + Icons" },
  { id: "group",   label: "Group",  scope: "List + Icons" },
];

/** How many of the folder's entries the preview shows. */
const PREVIEW_ENTRIES = 40;

/** What the dialog changes live, kept from when it opened so Cancel can put it back. */
interface Snapshot { options: ViewOptions; collapsed: ReadonlySet<string>; viewMode: ViewMode; showHidden: boolean }

/**
 * The file browser's options: where it starts (kept on the server), and how this browser shows
 * a folder (kept in this browser): its columns, sort and grouping. Every view change shows at
 * once, in the preview and the listing behind; Cancel, Escape or the close button put them all
 * back, and Save keeps them.
 */
export function FileBrowserConfigDialog({ open, onClose }: Props) {
  const { fileBrowserConfig, saveFileBrowserConfig, currentPath, homePath, entries, viewMode, setViewMode, showHidden, toggleShowHidden } = useFileStore();
  const { options, update, replace, today } = useViewOptionsStore();
  const id = useId();
  const startPathId = useId();
  const startHintId = useId();

  const [tab, setTab] = useState<TabId>("general");
  const [startPath,       setStartPath]       = useState(fileBrowserConfig.startPath);
  /** Whether the field holds text typed now, which is trimmed; a loaded value, or one "Use current" filled, is a folder's exact name. */
  const [typed,           setTyped]           = useState(false);
  const [persistLastPath, setPersistLastPath] = useState(fileBrowserConfig.persistLastPath);
  const [previewView,     setPreviewView]     = useState<ViewMode>(viewMode);
  const snapshot = useRef<Snapshot | null>(null);
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});

  // Taken each time the dialog opens: what Cancel goes back to.
  useEffect(() => {
    if (!open) return;
    const fs = useFileStore.getState();
    const vs = useViewOptionsStore.getState();
    snapshot.current = { options: vs.options, collapsed: vs.collapsed, viewMode: fs.viewMode, showHidden: fs.showHidden };
    setStartPath(fileBrowserConfig.startPath);
    setTyped(false);
    setPersistLastPath(fileBrowserConfig.persistLastPath);
    // The tab stays as it was; on Fields the preview is the list, whatever the view.
    setPreviewView(tab === "fields" ? "list" : fs.viewMode);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [open]);

  /** Put back every view change made since the dialog opened, then close. */
  function cancel() {
    const was = snapshot.current;
    if (was) {
      replace(was.options);
      // Another grouping unfolds every heading: the folded ones come back with the grouping.
      useViewOptionsStore.setState({ collapsed: was.collapsed });
      const fs = useFileStore.getState();
      if (fs.viewMode !== was.viewMode) fs.setViewMode(was.viewMode);
      if (fs.showHidden !== was.showHidden) fs.toggleShowHidden();
    }
    onClose();
  }

  function handleSave() {
    // Bookmarks are left out: they are saved as they change, from the side panel.
    // Typed text is trimmed; a saved value left as it was, or filled by "Use current", is a
    // folder's exact name, which may end in a space, and saving only the other setting must
    // not change it. The view options are kept already: they were stored as they changed.
    void saveFileBrowserConfig({ startPath: typed ? startPath.trim() : startPath, persistLastPath });
    snapshot.current = null;
    onClose();
  }

  const selectTab = (t: TabId) => {
    setTab(t);
    // The columns only matter in the list: show the list while they are being chosen.
    if (t === "fields") setPreviewView("list");
  };
  const onTabKey = (e: React.KeyboardEvent) => {
    const at = TABS.findIndex(t => t.id === tab);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: TABS.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const t = TABS[(next + TABS.length) % TABS.length]!.id;
    selectTab(t);
    tabRefs.current[t]?.focus();
  };

  // The preview: this folder's first entries, arranged as the options now say.
  const previewGroups = useMemo(() => {
    const sample = arrange(visibleEntries(entries, showHidden), options, today)
      .flatMap(g => g.entries).slice(0, PREVIEW_ENTRIES);
    return arrange(sample, options, today);
  }, [entries, showHidden, options, today]);
  const noop = () => {};

  const footer = (
    <div className="flex items-center justify-between gap-3 w-full">
      <span className="text-xs text-gray-500 hidden sm:block">Changes show as you make them. Cancel puts them back.</span>
      <div className="flex gap-2 ml-auto">
        <button onClick={cancel}
          className="px-4 py-2 rounded-lg text-sm text-gray-300 hover:text-white hover:bg-gray-800 transition-colors">
          Cancel
        </button>
        <button onClick={handleSave}
          className="px-4 py-2 rounded-lg text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white transition-colors">
          Save
        </button>
      </div>
    </div>
  );

  return (
    <Dialog open={open} title="File browser options" onClose={cancel} disableBackdropClose footer={footer} size="xl" height="fill">
      <div role="tablist" aria-label="File browser options" onKeyDown={onTabKey}
        className="flex gap-1 -mt-1 mb-4 border-b border-gray-800 shrink-0 overflow-x-auto">
        {TABS.map(t => (
          <button key={t.id} ref={(el) => { tabRefs.current[t.id] = el; }}
            type="button" role="tab" id={`${id}-tab-${t.id}`} aria-selected={tab === t.id}
            tabIndex={tab === t.id ? 0 : -1} onClick={() => selectTab(t.id)}
            className={`shrink-0 inline-flex items-center gap-2 px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors pointer-coarse:min-h-11 ${
              tab === t.id ? "border-blue-500 text-blue-400" : "border-transparent text-gray-500 hover:text-gray-200"
            }`}>
            {t.label}
            {t.scope && <span className="text-[10px] font-normal border border-gray-700 text-gray-500 rounded-full px-1.5">{t.scope}</span>}
          </button>
        ))}
      </div>

      <div className="flex-1 min-h-0 grid grid-rows-[minmax(0,1fr)_14rem] lg:grid-rows-1 lg:grid-cols-[minmax(0,1fr)_26rem] gap-4">
        <div className="min-h-0 overflow-y-auto pr-1">
          {TABS.map(t => (
            <div key={t.id} role="tabpanel" aria-labelledby={`${id}-tab-${t.id}`} hidden={tab !== t.id}>
              <div className="space-y-6 max-w-xl pb-2">
                {t.id === "general" && (
                  <>
                    <div className="space-y-2">
                      <label htmlFor={startPathId} className="block text-sm font-medium text-gray-200">Start / Home path</label>
                      <p id={startHintId} className="text-xs text-gray-500">
                        Files opens here, and the Home button returns here. Leave empty to use your home folder ({homePath}).
                      </p>
                      <div className="flex gap-2">
                        <input id={startPathId} aria-describedby={startHintId} value={startPath}
                          onChange={(e) => { setStartPath(e.target.value); setTyped(true); }}
                          placeholder={homePath} spellCheck={false}
                          className="flex-1 min-w-0 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm font-mono text-white outline-none focus:border-blue-500 transition-colors placeholder-gray-600" />
                        <button onClick={() => { setStartPath(currentPath); setTyped(false); }} title="Use current path"
                          className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-gray-700 hover:bg-gray-600 text-gray-300 hover:text-white transition-colors shrink-0">
                          <FolderOpen size={13} /> Use current
                        </button>
                      </div>
                    </div>
                    <SwitchRow label="Remember last visited path" hint="Open where you left off on the next visit. Kept on the server, with the start path."
                      checked={persistLastPath} onChange={setPersistLastPath} />
                    <SwitchRow label="Show hidden files" hint="Names starting with a dot. Same as the eye button in the toolbar."
                      checked={showHidden} onChange={() => toggleShowHidden()} />
                    <Segmented label="View" hint="The toolbar button switches it too."
                      value={viewMode} onChange={(v) => { setViewMode(v); setPreviewView(v); }}
                      choices={[{ value: "list", label: "List", icon: <List size={14} /> }, { value: "grid", label: "Icons", icon: <LayoutGrid size={14} /> }]} />
                    <Segmented label="Row height" hint="List view only."
                      value={options.rows} onChange={(rows) => update({ rows })}
                      choices={[{ value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" }]} />
                  </>
                )}

                {t.id === "fields" && (
                  <>
                    <Callout>
                      These apply to the <b>list view</b> only. In the list you can also drag a header's left edge to resize
                      it, and drag its name to move it.
                    </Callout>
                    <ColumnsEditor options={options} onChange={(columns) => update({ columns })} />
                  </>
                )}

                {t.id === "sort" && (
                  <>
                    <Callout>Applies to the list and the icons view. Clicking a column header sorts too; clicking it again reverses.</Callout>
                    <fieldset className="space-y-2">
                      <legend className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Sort by</legend>
                      <div className="grid sm:grid-cols-2 gap-2">
                        {SORT_KEYS.map(key => (
                          <RadioCard key={key} name={`${id}-sort`} checked={options.sort === key}
                            onChange={() => update({ sort: key })} label={SORT_INFO[key].label} />
                        ))}
                      </div>
                    </fieldset>
                    <Segmented label="Order" value={options.dir} onChange={(dir) => update({ dir })}
                      choices={[
                        { value: "asc", label: SORT_INFO[options.sort].asc, icon: <ArrowUp size={14} /> },
                        { value: "desc", label: SORT_INFO[options.sort].desc, icon: <ArrowDown size={14} /> },
                      ]} />
                    <SwitchRow label="Folders first" hint="Keep folders above files whatever the sort."
                      checked={options.foldersFirst} onChange={(foldersFirst) => update({ foldersFirst })} />
                    <SwitchRow label="Numbers in names sort as numbers" hint="“Episode 2” comes before “Episode 10”."
                      checked={options.natural} onChange={(natural) => update({ natural })} />
                  </>
                )}

                {t.id === "group" && (
                  <>
                    <Callout>Applies to the list and the icons view. Entries keep the sort inside each group.</Callout>
                    <fieldset className="space-y-2">
                      <legend className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Group by</legend>
                      {GROUP_KEYS.map(key => (
                        <RadioCard key={key} name={`${id}-group`} checked={options.group === key}
                          onChange={() => update({ group: key })} label={GROUP_INFO[key].label} hint={GROUP_INFO[key].hint} />
                      ))}
                    </fieldset>
                    <SwitchRow label="Groups can be folded" hint="Click a group's heading to fold it away."
                      checked={options.collapsible} onChange={(collapsible) => update({ collapsible })} />
                    <SwitchRow label="Show counts in headings"
                      checked={options.counts} onChange={(counts) => update({ counts })} />
                  </>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* The preview: what the folder will look like, at three quarters of its size. */}
        <section aria-label="Preview" className="min-h-0 flex flex-col gap-2 border-t lg:border-t-0 lg:border-l border-gray-800 pt-3 lg:pt-0 lg:pl-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">Preview</span>
            <div role="group" aria-label="Preview as" className="inline-flex rounded-lg border border-gray-700 overflow-hidden text-xs">
              {(["list", "grid"] as const).map(v => (
                <button key={v} type="button" aria-pressed={previewView === v} onClick={() => setPreviewView(v)}
                  className={`px-3 py-1 transition-colors ${previewView === v ? "bg-blue-600 text-white" : "text-gray-400 hover:text-white hover:bg-gray-800"}`}>
                  {v === "list" ? "List" : "Icons"}
                </button>
              ))}
            </div>
          </div>
          <div inert className="flex-1 min-h-0 overflow-auto rounded-lg border border-gray-800 bg-gray-950 px-2 pb-2" style={{ zoom: 0.75 }}>
            {previewGroups.every(g => g.entries.length === 0)
              ? <p className="py-6 text-center text-gray-600 text-xs">This folder is empty: open one with files to see them here.</p>
              : previewView === "list"
                ? <ListingTable {...previewProps(previewGroups, options)} />
                : <GridView {...previewProps(previewGroups, options)} />}
          </div>
        </section>
      </div>
    </Dialog>
  );

  /** What the preview's list or tiles get: the arranged sample, nothing selected, nothing it can do. */
  function previewProps(groups: ReturnType<typeof arrange>, opts: ViewOptions) {
    return {
      entries: displayOrder(groups, new Set()), groups, options: opts, collapsed: new Set<string>(), onToggleGroup: noop,
      selectedPaths: new Set<string>(),
      onRowClick: noop, onRowOpen: noop, onRowCtx: noop, onToggleSelect: noop, onToggleSelectAll: noop,
    };
  }
}

// ─── Columns editor ───────────────────────────────────────────────────────────

/**
 * The list's columns: tick to show, a width, and the order, by the arrows or by dragging a row.
 * Name is listed first and fixed: it always leads and takes the room left.
 */
function ColumnsEditor({ options, onChange }: { options: ViewOptions; onChange: (columns: ViewOptions["columns"]) => void }) {
  const columns = options.columns;
  const [moving, setMoving] = useState<ColumnKey | null>(null);
  const [dropAt, setDropAt] = useState<{ key: ColumnKey; side: "before" | "after" } | null>(null);
  const [announce, setAnnounce] = useState("");

  const move = (next: ViewOptions["columns"], key: ColumnKey) => {
    onChange(next);
    const at = next.findIndex(c => c.key === key);
    setAnnounce(`${COLUMN_INFO[key].label}, column ${at + 2} of ${next.length + 1}.`);
  };

  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Columns</p>
      <p className="text-xs text-gray-500">Tick to show; drag a row or use the arrows to reorder. Widths are in pixels at the usual text size.</p>
      <ul className="rounded-lg border border-gray-700 divide-y divide-gray-800 overflow-hidden">
        <li className="grid grid-cols-[1.25rem_1.25rem_minmax(0,1fr)_auto] sm:grid-cols-[1.25rem_1.25rem_minmax(0,1fr)_8rem_4.5rem] items-center gap-3 px-3 py-2 bg-gray-800/40">
          <span />
          <input type="checkbox" checked disabled aria-label="Show Name (always shown)" className="w-4 h-4 accent-blue-500" />
          <span className="min-w-0"><span className="block text-sm font-medium text-gray-200">Name</span><span className="block text-xs text-gray-500">Always first, takes the room left</span></span>
          <span className="hidden sm:block text-xs text-gray-500">fills the rest</span>
          <span />
        </li>
        {columns.map((c, i) => {
          const info = COLUMN_INFO[c.key];
          const drop = dropAt?.key === c.key ? (dropAt.side === "before" ? "shadow-[inset_0_2px_0] shadow-blue-500" : "shadow-[inset_0_-2px_0] shadow-blue-500") : "";
          return (
            <li key={c.key}
              onDragOver={(e) => {
                if (!moving || moving === c.key) return;
                e.preventDefault();
                const side = dropSide(columns, moving, c.key);
                if (dropAt?.key !== c.key || dropAt.side !== side) setDropAt({ key: c.key, side });
              }}
              onDrop={(e) => { e.preventDefault(); if (moving && moving !== c.key) move(moveColumn(columns, moving, c.key), moving); setMoving(null); setDropAt(null); }}
              className={`grid grid-cols-[1.25rem_1.25rem_minmax(0,1fr)_auto] sm:grid-cols-[1.25rem_1.25rem_minmax(0,1fr)_8rem_4.5rem] items-center gap-3 px-3 py-2 ${moving === c.key ? "opacity-40" : ""} ${drop}`}>
              <span draggable onDragStart={(e) => { e.dataTransfer.setData("text/plain", c.key); e.dataTransfer.effectAllowed = "move"; setMoving(c.key); }}
                onDragEnd={() => { setMoving(null); setDropAt(null); }}
                title="Drag to reorder" className="text-gray-500 cursor-grab active:cursor-grabbing">
                <GripVertical size={16} aria-hidden="true" />
              </span>
              <input type="checkbox" checked={c.shown} onChange={(e) => onChange(showColumn(columns, c.key, e.target.checked))}
                aria-label={`Show ${info.label}`} className="w-4 h-4 accent-blue-500 cursor-pointer" />
              <span className="min-w-0"><span className="block text-sm font-medium text-gray-200">{info.label}</span><span className="block text-xs text-gray-500 truncate">{info.hint}</span></span>
              <label className="hidden sm:flex items-center gap-1.5 text-xs text-gray-500">
                <WidthInput value={widthOf(c)} label={`${info.label} width in pixels`} onCommit={(w) => onChange(setWidth(columns, c.key, w))} />
                px
              </label>
              <span className="flex justify-end gap-0.5">
                <button type="button" disabled={i === 0} onClick={() => move(stepColumn(columns, c.key, -1), c.key)}
                  aria-label={`Move ${info.label} up`} className="p-1 rounded text-gray-400 hover:text-white hover:bg-gray-800 disabled:opacity-30 disabled:hover:bg-transparent">
                  <ChevronUp size={15} />
                </button>
                <button type="button" disabled={i === columns.length - 1} onClick={() => move(stepColumn(columns, c.key, 1), c.key)}
                  aria-label={`Move ${info.label} down`} className="p-1 rounded text-gray-400 hover:text-white hover:bg-gray-800 disabled:opacity-30 disabled:hover:bg-transparent">
                  <ChevronDown size={15} />
                </button>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="flex justify-end">
        <button type="button" onClick={() => { onChange(DEFAULT_VIEW_OPTIONS.columns); setAnnounce("Columns reset."); }}
          className="text-xs text-blue-400 hover:text-blue-300">Reset columns</button>
      </div>
      <p aria-live="polite" className="sr-only">{announce}</p>
    </div>
  );
}

/** A width typed in: applied on Enter or leaving the field, within the limits. */
function WidthInput({ value, label, onCommit }: { value: number; label: string; onCommit: (w: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => {
    const n = Number(text);
    // Only an edit is kept: leaving the field as it was must not turn a column's own width
    // into a chosen one (which ends the default layout).
    if (Number.isFinite(n) && n > 0 && Math.round(n) !== value) onCommit(n);
    else setText(String(value));
  };
  return (
    <input type="number" inputMode="numeric" min={COLUMN_WIDTH.min} max={COLUMN_WIDTH.max} step={8}
      value={text} aria-label={label}
      onChange={(e) => setText(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } }}
      className="w-16 bg-gray-800 border border-gray-700 rounded px-1.5 py-1 text-right tabular-nums text-gray-200 outline-none focus:border-blue-500" />
  );
}

// ─── Small parts ──────────────────────────────────────────────────────────────

function Callout({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex gap-2 items-start text-xs text-gray-400 bg-gray-800/40 border border-gray-800 rounded-lg px-3 py-2">
      <Info size={14} className="text-blue-400 shrink-0 mt-px" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function SwitchRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  const labelId = useId();
  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <p id={labelId} className="text-sm font-medium text-gray-200">{label}</p>
        {hint && <p className="text-xs text-gray-500 mt-0.5">{hint}</p>}
      </div>
      <button type="button" role="switch" aria-checked={checked} aria-labelledby={labelId} onClick={() => onChange(!checked)}
        className={`relative inline-flex w-11 h-6 shrink-0 rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${checked ? "bg-blue-600" : "bg-switch-off"}`}>
        <span className={`inline-block w-4 h-4 rounded-full bg-white shadow transition-transform mt-1 ${checked ? "translate-x-6" : "translate-x-1"}`} />
      </button>
    </div>
  );
}

function Segmented<T extends string>({ label, hint, value, onChange, choices }: {
  label: string; hint?: string; value: T; onChange: (v: T) => void;
  choices: { value: T; label: string; icon?: React.ReactNode }[];
}) {
  const labelId = useId();
  return (
    <div className="space-y-2">
      <div>
        <p id={labelId} className="text-sm font-medium text-gray-200">{label}</p>
        {hint && <p className="text-xs text-gray-500 mt-0.5">{hint}</p>}
      </div>
      <div role="group" aria-labelledby={labelId} className="inline-flex rounded-lg border border-gray-700 overflow-hidden">
        {choices.map(c => (
          <button key={c.value} type="button" aria-pressed={value === c.value} onClick={() => onChange(c.value)}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm border-l border-gray-700 first:border-l-0 transition-colors pointer-coarse:min-h-11 ${
              value === c.value ? "bg-blue-600 text-white" : "text-gray-300 hover:bg-gray-800"
            }`}>
            {c.icon}{c.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function RadioCard({ name, checked, onChange, label, hint }: { name: string; checked: boolean; onChange: () => void; label: string; hint?: string }) {
  return (
    <label className={`flex gap-3 items-start rounded-lg border px-3 py-2.5 cursor-pointer transition-colors ${
      checked ? "border-blue-500 bg-blue-950/50" : "border-gray-700 hover:border-gray-600"
    }`}>
      <input type="radio" name={name} checked={checked} onChange={onChange} className="mt-1 accent-blue-500" />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-gray-200">{label}</span>
        {hint && <span className="block text-xs text-gray-500">{hint}</span>}
      </span>
    </label>
  );
}
