import { Dialog } from "../../components/Dialog";
import { useEntryDragStore, type PendingDrop } from "../../stores/entryDragStore";
import { useFileStore } from "../../stores/fileStore";
import { ArrowDown, Folder } from "lucide-react";
import { baseName } from "./drag";
import { EntryList } from "./EntryList";
import { itemCount } from "./helpers";
import type { FileEntry } from "./types";

const CANCEL    = "px-4 py-2 rounded-lg text-sm text-gray-400 hover:text-white transition-colors min-h-11 sm:min-h-0";
const PRIMARY   = "px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 hover:bg-blue-700 text-white transition-colors min-h-11 sm:min-h-0";
const SECONDARY = "px-4 py-2 rounded-lg text-sm font-medium bg-gray-700 hover:bg-gray-600 text-white transition-colors min-h-11 sm:min-h-0";

/**
 * The confirmation every drop of dragged entries opens, while the drag store holds one.
 * Mounted per drop, so the default button takes the focus each time.
 */
export function DropConfirmDialogs() {
  const drop = useEntryDragStore(s => s.pendingDrop);
  const close = useEntryDragStore(s => s.closeDrop);
  const transfer = useFileStore(s => s.transfer);
  if (!drop) return null;
  return (
    <DropConfirmDialog
      key={`${drop.destination}\n${drop.paths.join("\n")}`}
      drop={drop}
      onClose={close}
      // The copy or move runs as any paste does: the progress dialog, the one-operation guard
      // and the refresh afterwards are all the store's.
      onConfirm={(op) => { close(); void transfer(op, drop.paths, drop.destination); }}
    />
  );
}

/**
 * Ask before dropped entries go anywhere: a drag can end on a folder by accident. Names the
 * entries and the folder, with its full path; Move is the default, or Copy when the copy key
 * was held at the drop. Escape or Cancel leaves everything where it was.
 */
export function DropConfirmDialog({ drop, onClose, onConfirm }: {
  drop: PendingDrop;
  onClose: () => void;
  onConfirm: (op: "copy" | "move") => void;
}) {
  // The entries as listed now, for their icons; a name alone where one has gone meanwhile.
  const entries = useFileStore(s => s.entries);
  const byPath = new Map(entries.map(e => [e.path, e]));
  const items = drop.paths.map(path => byPath.get(path) ?? ({ name: baseName(path), path, isDir: false, ext: "" } as FileEntry));
  const folder = baseName(drop.destination);
  return (
    <Dialog
      open
      title={`${drop.copy ? "Copy" : "Move"} ${itemCount(drop.paths.length)}?`}
      onClose={onClose}
      disableBackdropClose
      footer={
        <>
          <button type="button" onClick={onClose} className={CANCEL}>Cancel</button>
          <button type="button" autoFocus={drop.copy} onClick={() => onConfirm("copy")} className={drop.copy ? PRIMARY : SECONDARY}>Copy</button>
          <button type="button" autoFocus={!drop.copy} onClick={() => onConfirm("move")} className={drop.copy ? SECONDARY : PRIMARY}>Move</button>
        </>
      }
    >
      <EntryList entries={items} max={2} />
      <p className="flex items-center gap-1.5 my-2 pl-3 text-xs text-gray-500">
        <ArrowDown size={13} aria-hidden="true" /> into
      </p>
      <div className="flex items-start gap-2.5 rounded-lg border border-blue-500/50 bg-blue-950/40 px-3 py-2">
        <Folder size={16} className="text-blue-400 shrink-0 mt-0.5" aria-hidden="true" />
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-gray-100 break-words">{folder}</span>
          <span className="block text-xs text-gray-500 font-mono break-all">{drop.destination}</span>
        </span>
      </div>
    </Dialog>
  );
}
