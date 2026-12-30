import { Dialog } from "../../components/Dialog";
import { useEntryDragStore, type PendingDrop } from "../../stores/entryDragStore";
import { useFileStore } from "../../stores/fileStore";
import { baseName, namesSummary } from "./drag";
import { itemCount } from "./helpers";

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
  const names = drop.paths.map(baseName);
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
      <p className="text-sm text-gray-300 break-words">
        <span className="text-white font-medium">{namesSummary(names)}</span>
        {" "}to the folder <span className="text-white font-medium">“{folder}”</span>
      </p>
      <p className="mt-1.5 text-xs text-gray-500 font-mono break-all">{drop.destination}</p>
    </Dialog>
  );
}
