import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown } from "lucide-react";
import { FileIcon } from "./FileIcon";
import { formatSize, formatDate } from "./helpers";
import type { FileEntry } from "./types";
import {
  COLUMN_INFO, COLUMN_KEYS, COLUMN_WIDTH, DEFAULT_VIEW_OPTIONS, dropSide, gridTemplate, listMinWidth, moveColumn, moveEdge,
  permissionsText, shownColumns, widthOf,
  type Column, type ColumnKey, type EntryGroup, type SortKey, type ViewOptions,
} from "./view-options";

// ─── Shared row-editing props ─────────────────────────────────────────────────

export interface RowProps {
  /** The entries on screen, in their order: what select-all and the counts go by. */
  entries:           FileEntry[];
  /** The same entries sorted and under their headings, as the view options arrange them. */
  groups:            EntryGroup[];
  options:           ViewOptions;
  /** Group headings folded away. */
  collapsed:         ReadonlySet<string>;
  onToggleGroup:     (key: string) => void;
  creatingFolder:    boolean;
  newFolderName:     string;
  selectedPaths:     Set<string>;
  sharedPaths?:      Set<string>;
  clipboard?:        { op: "copy" | "cut"; paths: string[] } | null;
  /** A click on an entry: select, toggle, extend, or (a tap on a touch screen) open. */
  onRowClick:        (e: React.MouseEvent, entry: FileEntry) => void;
  /** Open an entry: a double-click, or Enter on its row. */
  onRowOpen:         (entry: FileEntry) => void;
  onRowCtx:          (e: React.MouseEvent, entry: FileEntry) => void;
  onFolderNameChange: (v: string) => void;
  onFolderCommit:    () => void;
  onFolderCancel:    () => void;
  onToggleSelect:    (path: string) => void;
  onToggleSelectAll: () => void;
}

export interface ListingProps extends RowProps {
  /** A header click. Without it the header does not sort (the options dialog's preview). */
  onSort?:          (key: SortKey) => void;
  /** New column widths or order, once a resize or a move ends. Without it they are fixed. */
  onColumnsChange?: (columns: Column[]) => void;
}

// ─── List view ────────────────────────────────────────────────────────────────

/**
 * Rows from this one on are laid out and painted only when scrolled near (CSS
 * `content-visibility: auto`), with an estimated height kept meanwhile so the scrollbar does
 * not jump. The first screenful renders as usual: deferring what is in view only delays it.
 */
export const DEFER_ROWS_FROM = 60;
/** The deferred rows' style: the estimate is one row (its padding around a 20 px line, and its border). */
const DEFERRED_ROW = {
  comfortable: "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_37px]",
  compact:     "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_29px]",
} as const;

/** The checkbox column: wider on a touch screen, where it is the way to select. */
const CHECK = "[--check:2rem] pointer-coarse:[--check:2.75rem]";

/** The drag type a header carries when it is moved, so nothing else dropped there counts. */
const COLUMN_DRAG_TYPE = "application/x-anpan-column";

/**
 * Whether the columns are the ones a new browser has, at their own widths. Those step aside
 * on a narrow window as before (Type and Modified hide); columns the user chose stay, and the
 * list scrolls sideways instead, or the choice would look ignored.
 */
function isDefaultLayout(columns: readonly Column[]): boolean {
  return columns.every(c => c.width === null && c.shown === (COLUMN_INFO[c.key].hidden !== true))
    && columns.map(c => c.key).join() === COLUMN_KEYS.join();
}
/** In the default layout these hide below the `sm` width. */
const NARROW_HIDDEN: ReadonlySet<ColumnKey> = new Set(["type", "modified"]);

/**
 * The grid templates: one from `sm` up, one below it. In the default layout the narrow one
 * leaves out the columns that step aside; otherwise both are the same.
 */
function templates(columns: readonly Column[], stepAside = isDefaultLayout(columns)): { wide: string; narrow: string } {
  const wide = gridTemplate(columns, "var(--check)");
  if (!stepAside) return { wide, narrow: wide };
  return { wide, narrow: gridTemplate(columns.map(c => (NARROW_HIDDEN.has(c.key) ? { ...c, shown: false } : c)), "var(--check)") };
}

/** One cell's text. */
function cellText(entry: FileEntry, key: ColumnKey): string {
  switch (key) {
    case "type":     return entry.isDir ? "folder" : (entry.ext || "—");
    case "size":     return entry.isDir ? "—" : formatSize(entry.size);
    case "modified": return formatDate(entry.modified);
    case "created":  return entry.created ? formatDate(entry.created) : "—";
    case "mode":     return permissionsText(entry.mode, entry.isDir);
    case "owner":    return entry.owner ?? String(entry.uid);
  }
}

/**
 * The folder as a list. A grid of rows with table roles rather than a <table>: table rows
 * cannot use `content-visibility`, which lets a folder of thousands of entries skip laying out
 * the rows that are off screen. Every row reads its columns from one CSS variable on the list,
 * so a resize changes that variable while dragging and redraws no row.
 */
export function ListingTable(props: ListingProps) {
  const { entries, groups, options, collapsed, onToggleGroup, creatingFolder, newFolderName, selectedPaths, sharedPaths,
          clipboard, onRowClick, onRowOpen, onRowCtx,
          onFolderNameChange, onFolderCommit, onFolderCancel,
          onToggleSelect, onToggleSelectAll, onSort, onColumnsChange } = props;
  const listRef = useRef<HTMLDivElement>(null);

  const allSelected  = entries.length > 0 && entries.every(e => selectedPaths.has(e.path));
  const someSelected = entries.some(e => selectedPaths.has(e.path));
  const anySelected  = selectedPaths.size > 0;
  const cutPaths     = clipboard?.op === "cut" ? new Set(clipboard.paths) : null;

  const columns  = options.columns;
  const shown    = shownColumns(columns);
  const narrow   = isDefaultLayout(columns);
  const { wide: template, narrow: narrowTemplate } = templates(columns);
  const hideNarrow = (key: ColumnKey) => (narrow && NARROW_HIDDEN.has(key) ? " hidden sm:block" : "");
  const rowPad   = options.rows === "compact" ? "py-1" : "py-2";
  const gridRow  = "grid grid-cols-[var(--cols-narrow)] sm:grid-cols-[var(--cols)] items-center";

  let index = 0;

  return (
    <div ref={listRef} role="table" aria-label="Files" className={`w-full text-sm ${CHECK}`}
      style={{
        "--cols": template, "--cols-narrow": narrowTemplate,
        // Chosen columns keep their width: past what fits, the list scrolls sideways.
        minWidth: narrow ? undefined : `calc(var(--check) + ${listMinWidth(columns) / 16}rem)`,
      } as React.CSSProperties}>
      {/* Stays at the top of the listing while it scrolls (the listing scrolls on its own, below
          the toolbar), opaque in the page's color so rows pass under it. */}
      <div role="rowgroup" className="sticky top-0 z-10 bg-gray-950 border-b border-gray-800">
        <ListingHeader
          shown={shown} columns={columns} options={options} gridRow={gridRow} hideNarrow={hideNarrow}
          listRef={listRef} narrow={narrow}
          allSelected={allSelected} someSelected={someSelected} onToggleSelectAll={onToggleSelectAll}
          onSort={onSort} onColumnsChange={onColumnsChange}
        />
      </div>
      <div role="rowgroup">
        {creatingFolder && (
          <div role="row" className="py-1">
            <span role="cell">
              <input autoFocus value={newFolderName} onChange={(e) => onFolderNameChange(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") onFolderCommit(); if (e.key === "Escape") onFolderCancel(); }}
                onBlur={onFolderCommit} placeholder="Folder name…" aria-label="New folder name"
                className="bg-gray-800 border border-gray-600 rounded px-2 py-1 text-sm text-white outline-none w-48" />
            </span>
          </div>
        )}
        {entries.length === 0 && !creatingFolder && groups.every(g => g.entries.length === 0) && (
          <div role="row"><span role="cell" className="block py-6 text-center text-gray-600 text-xs">Empty directory</span></div>
        )}
        {groups.map(group => {
          const folded = group.title !== null && options.collapsible && collapsed.has(group.key);
          return (
            <div role="presentation" key={group.key}>
              {group.title !== null && (
                <div role="row">
                  <span role="rowheader" className="block">
                    <GroupHeading group={group} options={options} folded={folded} onToggle={onToggleGroup} />
                  </span>
                </div>
              )}
              {!folded && group.entries.map(entry => {
                const i = index++;
                const isSelected = selectedPaths.has(entry.path);
                const isCut = cutPaths?.has(entry.path) ?? false;
                return (
                  <div key={entry.path}
                    role="row"
                    aria-selected={isSelected}
                    data-entry
                    onClick={(e) => onRowClick(e, entry)}
                    onDoubleClick={() => onRowOpen(entry)}
                    // Enter on the row (from its checkbox, the one part of it the keyboard reaches) opens it.
                    onKeyDown={(e) => { if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); onRowOpen(entry); } }}
                    onContextMenu={(e) => onRowCtx(e, entry)}
                    className={`${gridRow} group border-t border-gray-900 transition-colors cursor-pointer select-none ${
                      isSelected ? "bg-blue-950 hover:bg-blue-900" : "hover:bg-gray-900"
                    } ${isCut ? "opacity-40" : ""} ${i >= DEFER_ROWS_FROM ? DEFERRED_ROW[options.rows] : ""}`}
                  >
                    {/* The whole cell toggles the checkbox: on a touch screen, where a tap on the row
                        opens it, this is how an entry is selected, and the checkbox alone is small. */}
                    <label role="cell" className={`self-stretch ${rowPad} pr-3 flex items-center cursor-pointer`} onClick={(e) => e.stopPropagation()}
                      // A double-click is its own event: stopping the click does not stop it from opening the entry.
                      onDoubleClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={isSelected}
                        onChange={() => onToggleSelect(entry.path)}
                        aria-label={`Select ${entry.name}`}
                        className={`w-3.5 h-3.5 pointer-coarse:w-5 pointer-coarse:h-5 rounded accent-blue-500 cursor-pointer transition-opacity ${
                          anySelected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 no-hover:opacity-100 focus-visible:opacity-100"
                        }`}
                      />
                    </label>
                    <span role="cell" className={`${rowPad} pr-4 min-w-0`}>
                      <span className="flex items-center gap-2 min-w-0">
                        <FileIcon entry={entry} shared={sharedPaths?.has(entry.path)} />
                        <span className="min-w-0 text-gray-200 break-words">{entry.name}</span>
                      </span>
                    </span>
                    {shown.map(c => (
                      // One line each: a size or a date that wraps reads as two values.
                      <span key={c.key} role="cell"
                        className={`${rowPad} px-3 text-gray-500 whitespace-nowrap truncate ${COLUMN_INFO[c.key].end ? "text-right tabular-nums" : ""}${hideNarrow(c.key)}`}>
                        {cellText(entry, c.key)}
                      </span>
                    ))}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Header ───────────────────────────────────────────────────────────────────

interface HeaderProps {
  shown:        Column[];
  columns:      Column[];
  options:      ViewOptions;
  gridRow:      string;
  hideNarrow:   (key: ColumnKey) => string;
  listRef:      React.RefObject<HTMLDivElement | null>;
  narrow:       boolean;
  allSelected:  boolean;
  someSelected: boolean;
  onToggleSelectAll: () => void;
  onSort?:          (key: SortKey) => void;
  onColumnsChange?: (columns: Column[]) => void;
}

/** Pixels at the usual text size per CSS pixel now: widths are kept at a 16 px root. */
function rootScale(): number {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;
}

function ListingHeader({ shown, columns, options, gridRow, hideNarrow, listRef, narrow, allSelected, someSelected,
                         onToggleSelectAll, onSort, onColumnsChange }: HeaderProps) {
  /** The columns while a resize is under way; they are kept only when it ends. */
  const drag = useRef<{ key: ColumnKey; x: number; start: Column[]; now: Column[]; scale: number; pointer: number } | null>(null);
  const [resizing, setResizing] = useState<ColumnKey | null>(null);
  const [dropAt, setDropAt] = useState<{ key: ColumnKey; side: "before" | "after" } | null>(null);
  const [moving, setMoving] = useState<ColumnKey | null>(null);
  const editable = onColumnsChange !== undefined;

  /** Show `next` widths at once, without redrawing a row: the list reads them from a variable. */
  const preview = (next: Column[]) => {
    const list = listRef.current;
    if (!list) return;
    // Both templates: below `sm` the rows read the narrow one. While dragging, the columns
    // that step aside stay hidden as the cells are (the layout changes when the resize ends).
    const t = templates(next, narrow);
    list.style.setProperty("--cols", t.wide);
    list.style.setProperty("--cols-narrow", t.narrow);
    if (!narrow) list.style.setProperty("min-width", `calc(var(--check) + ${listMinWidth(next) / 16}rem)`);
  };

  const onPointerDown = (e: React.PointerEvent, key: ColumnKey) => {
    if (!editable || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { key, x: e.clientX, start: columns, now: columns, scale: rootScale(), pointer: e.pointerId };
    setResizing(key);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    d.now = moveEdge(d.start, d.key, (e.clientX - d.x) / d.scale);
    preview(d.now);
  };
  const endDrag = (keep: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    setResizing(null);
    if (keep && d.now !== d.start) onColumnsChange?.(d.now);
    else preview(d.start);
  };

  const onEdgeKey = (e: React.KeyboardEvent, key: ColumnKey) => {
    if (!editable || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    // Left moves the edge left, which widens this column.
    onColumnsChange?.(moveEdge(columns, key, e.key === "ArrowLeft" ? -16 : 16));
  };

  const onDragOver = (e: React.DragEvent, key: ColumnKey) => {
    if (!moving || !e.dataTransfer.types.includes(COLUMN_DRAG_TYPE) || moving === key) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const side = dropSide(columns, moving, key);
    if (dropAt?.key !== key || dropAt.side !== side) setDropAt({ key, side });
  };
  const onDrop = (e: React.DragEvent, key: ColumnKey) => {
    const from = e.dataTransfer.getData(COLUMN_DRAG_TYPE) as ColumnKey;
    setDropAt(null);
    setMoving(null);
    if (!from || from === key) return;
    e.preventDefault();
    onColumnsChange?.(moveColumn(columns, from, key));
  };

  const sortButton = (key: SortKey, label: string, end: boolean, draggableKey?: ColumnKey) => {
    const active = options.sort === key;
    const Arrow = options.dir === "asc" ? ArrowUp : ArrowDown;
    const content = <>{label}{active && <Arrow size={12} aria-hidden="true" />}</>;
    const cls = `inline-flex items-center gap-1 rounded px-1 -mx-1 uppercase tracking-wide font-medium ${active ? "text-blue-400" : ""} ${end ? "flex-row-reverse" : ""}`;
    if (!onSort) return <span className={cls}>{content}</span>;
    return (
      <button type="button" onClick={() => onSort(key)}
        draggable={editable && draggableKey !== undefined}
        onDragStart={draggableKey ? (e) => {
          e.dataTransfer.setData(COLUMN_DRAG_TYPE, draggableKey);
          e.dataTransfer.effectAllowed = "move";
          setMoving(draggableKey);
        } : undefined}
        onDragEnd={() => { setMoving(null); setDropAt(null); }}
        title={editable && draggableKey ? `Sort by ${label} · drag to move the column` : `Sort by ${label}`}
        className={`${cls} hover:text-gray-200 hover:bg-gray-800 transition-colors ${editable && draggableKey ? "cursor-grab active:cursor-grabbing" : ""}`}>
        {content}
      </button>
    );
  };

  const ariaSort = (key: SortKey) => (options.sort === key ? (options.dir === "asc" ? "ascending" : "descending") : undefined);

  return (
    // The cells, not the row, carry the padding: each is the header's full height, so a
    // column's resize line can be as tall as the header.
    <div role="row" className={`${gridRow} group/hdr !items-stretch text-left text-gray-600 text-xs uppercase tracking-wide`}>
      <span role="columnheader" className="pr-3 pt-4 pb-2 flex items-center">
        <input
          ref={(el) => { if (el) el.indeterminate = someSelected && !allSelected; }}
          type="checkbox" checked={allSelected} onChange={onToggleSelectAll}
          aria-label="Select all"
          className="w-3.5 h-3.5 rounded accent-blue-500 cursor-pointer"
        />
      </span>
      <span role="columnheader" aria-sort={ariaSort("name")} aria-label="Name" className="pr-4 pt-4 pb-2 flex items-center">
        {sortButton("name", "Name", false)}
      </span>
      {shown.map(c => {
        const info = COLUMN_INFO[c.key];
        const width = widthOf(c);
        const drop = dropAt?.key === c.key ? (dropAt.side === "before" ? "shadow-[inset_2px_0_0] shadow-blue-500" : "shadow-[inset_-2px_0_0] shadow-blue-500") : "";
        return (
          <span key={c.key} role="columnheader" aria-label={info.label} aria-sort={info.sort ? ariaSort(info.sort) : undefined}
            onDragOver={(e) => onDragOver(e, c.key)} onDragLeave={() => setDropAt(d => (d?.key === c.key ? null : d))}
            onDrop={(e) => onDrop(e, c.key)}
            className={`group/head relative flex items-center min-w-0 px-3 pt-4 pb-2 ${info.end ? "justify-end" : ""} ${moving === c.key ? "opacity-40" : ""} ${drop}${hideNarrow(c.key)}`}>
            {editable && (
              // At the column's start: the column before gives up what this one takes, so the
              // edge stays under the pointer. Always faintly visible, so it can be found.
              <span role="separator" tabIndex={0} aria-orientation="vertical"
                aria-label={`Resize ${info.label}`} aria-valuemin={COLUMN_WIDTH.min} aria-valuemax={COLUMN_WIDTH.max}
                aria-valuenow={width} aria-valuetext={`${width} pixels`}
                onPointerDown={(e) => onPointerDown(e, c.key)} onPointerMove={onPointerMove}
                onPointerUp={() => endDrag(true)} onPointerCancel={() => endDrag(false)}
                onLostPointerCapture={() => endDrag(true)}
                onKeyDown={(e) => onEdgeKey(e, c.key)}
                className="absolute inset-y-0 -left-1.5 w-3 cursor-col-resize touch-none z-10 outline-none group/edge">
                <span aria-hidden="true" className={`absolute left-1/2 -translate-x-1/2 rounded-full transition-all ${
                  resizing === c.key
                    ? "top-0 bottom-0 w-1 bg-blue-500"
                    // Mid grey at rest, which shows in both themes (gray-700 is near white in
                    // the light one); darker while the pointer is over the header; blue on its own.
                    : "top-3 bottom-1.5 w-0.5 bg-gray-500 group-hover/hdr:bg-gray-400 group-hover/edge:w-1 group-hover/edge:bg-blue-500 group-focus-visible/edge:w-1 group-focus-visible/edge:bg-blue-500"
                }`} />
              </span>
            )}
            {info.sort ? sortButton(info.sort, info.label, info.end === true, c.key) : (
              <span draggable={editable}
                onDragStart={(e) => { e.dataTransfer.setData(COLUMN_DRAG_TYPE, c.key); e.dataTransfer.effectAllowed = "move"; setMoving(c.key); }}
                onDragEnd={() => { setMoving(null); setDropAt(null); }}
                title={editable ? "Drag to move the column" : undefined}
                className={`font-medium truncate ${editable ? "cursor-grab" : ""}`}>{info.label}</span>
            )}
          </span>
        );
      })}
    </div>
  );
}

// ─── Group heading ────────────────────────────────────────────────────────────

/** A group's heading, in the list and the icons view: a button that folds it, when groups fold. */
export function GroupHeading({ group, options, folded, onToggle }: {
  group:    EntryGroup;
  options:  ViewOptions;
  folded:   boolean;
  onToggle: (key: string) => void;
}) {
  const label = (
    <>
      {group.title}
      {options.counts && <span className="font-normal normal-case tracking-normal text-gray-500">{group.entries.length}</span>}
    </>
  );
  const cls = "flex items-center gap-2 pt-5 pb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-400 border-b border-gray-800";
  if (!options.collapsible) return <div className={cls}>{label}</div>;
  return (
    <button type="button" aria-expanded={!folded} onClick={() => onToggle(group.key)}
      className={`${cls} w-full text-left hover:text-gray-200 transition-colors`}>
      <ChevronDown size={14} aria-hidden="true" className={`transition-transform ${folded ? "-rotate-90" : ""}`} />
      {label}
    </button>
  );
}

export { DEFAULT_VIEW_OPTIONS };
