import { FileIcon } from "./FileIcon";
import { itemCount, summarizeNames } from "./helpers";
import type { FileEntry } from "./types";

/**
 * The entries a confirmation acts on, one per row with its icon, so where one name ends and
 * the next starts is plain. Past `max` the rest are counted in a quieter last row ("+ 5 items
 * more"); one over `max` is listed rather than counted, as "+ 1 item more" saves no room.
 *
 * `danger` (a delete) says on each folder's row that what is inside goes with it.
 */
export function EntryList({ entries, max = 2, danger = false, label = "Items" }: {
  entries: readonly Pick<FileEntry, "name" | "path" | "isDir" | "ext">[];
  max?:    number;
  danger?: boolean;
  label?:  string;
}) {
  const { shown, more } = summarizeNames(entries, max);
  return (
    <ul aria-label={label}
      className={`rounded-lg border divide-y overflow-y-auto max-h-64 ${danger ? "border-red-500/40 divide-red-500/20" : "border-gray-700 divide-gray-800"}`}>
      {shown.map(entry => (
        <li key={entry.path} className={`flex items-center gap-2.5 px-3 py-2 ${danger ? "bg-red-950/30" : "bg-gray-800/40"}`}>
          <FileIcon entry={entry as FileEntry} />
          <span className="min-w-0 flex-1 text-sm font-medium text-gray-100 break-words">{entry.name}</span>
          {danger && entry.isDir && <span className="shrink-0 text-xs text-red-400">folder and all inside</span>}
        </li>
      ))}
      {more > 0 && <li className="px-3 py-2 text-xs text-gray-500">+ {itemCount(more)} more</li>}
    </ul>
  );
}
