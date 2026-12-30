import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { useFileStore } from "../../stores/fileStore";
import { useToastStore } from "../../stores/toastStore";
import { DEFAULT_FOLDER_NAME, firstFreeName, folderNameProblem } from "./wrap-folder";
import { normalizePath } from "./helpers";

const INPUT = "w-full min-w-0 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-blue-500 transition-colors aria-invalid:border-red-500/70";
const CANCEL = "px-4 py-2 rounded-lg text-sm text-gray-400 hover:text-white transition-colors min-h-11 sm:min-h-0";
const CREATE = "px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed min-h-11 sm:min-h-0";

/**
 * The New folder dialog, while the store says it is open. Mounted per opening, so nothing of a
 * previous one carries over, and closed if the page moves to another folder meanwhile: the
 * names it checks against are the old folder's.
 */
export function NewFolderDialogs() {
  const open = useFileStore(s => s.newFolderOpen);
  const currentPath = useFileStore(s => s.currentPath);
  const setOpen = useFileStore(s => s.setNewFolderOpen);
  const [openedIn, setOpenedIn] = useState<string | null>(null);

  useEffect(() => {
    if (!open) { setOpenedIn(null); return; }
    if (openedIn === null) setOpenedIn(currentPath);
    else if (openedIn !== currentPath) setOpen(false);
  }, [open, currentPath, openedIn, setOpen]);

  if (!open || openedIn === null || openedIn !== currentPath) return null;
  return <NewFolderDialog key={openedIn} folder={openedIn} onClose={() => setOpen(false)} />;
}

/**
 * Name the new folder: "New folder" (or "New folder (2)" when that is taken), all of it
 * selected so typing replaces it; what is wrong with a name shown as it is typed; Enter or
 * Create to make it. A refusal from the server is shown here and the dialog stays open.
 */
export function NewFolderDialog({ folder, onClose }: { folder: string; onClose: () => void }) {
  const createFolder = useFileStore(s => s.createFolder);
  const entries = useFileStore(s => s.entries);
  const taken = useMemo(() => entries.map(e => e.name), [entries]);
  const [name, setName] = useState(() => firstFreeName(DEFAULT_FOLDER_NAME, taken));
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const stillOpen = useRef(true);
  useEffect(() => { stillOpen.current = true; return () => { stillOpen.current = false; }; }, []);
  const formId = useId();
  const problemId = useId();

  const problem = folderNameProblem(name, taken);
  const where = normalizePath(folder).split("/").filter(Boolean).at(-1) ?? "/";

  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, []);

  const create = async () => {
    if (problem || busy) return;
    setBusy(true);
    setServerError(null);
    const failure = await createFolder(name);
    if (!stillOpen.current) {
      // Closed while it ran: what went wrong is still said.
      if (failure) useToastStore.getState().push(failure, "error");
      return;
    }
    setBusy(false);
    if (failure) setServerError(failure);
    else onClose();
  };

  return (
    <Dialog
      open
      title={where === "/" ? "New folder" : `New folder in “${where}”`}
      onClose={onClose}
      disableBackdropClose
      notification={serverError && <p role="alert" className="text-sm text-red-400 break-words">{serverError}</p>}
      footer={
        <>
          <button type="button" onClick={onClose} className={CANCEL}>Cancel</button>
          <button type="submit" form={formId} disabled={!!problem || busy} className={CREATE}>
            {busy ? "Creating…" : "Create"}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => { e.preventDefault(); void create(); }} noValidate>
        <label htmlFor={`${formId}-name`} className="block text-sm font-medium text-gray-200 mb-1.5">Name</label>
        <input
          id={`${formId}-name`}
          ref={inputRef}
          value={name}
          onChange={(e) => { setName(e.target.value); setServerError(null); }}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          enterKeyHint="done"
          aria-invalid={problem ? true : undefined}
          aria-describedby={problemId}
          className={INPUT}
        />
        <p id={problemId} aria-live="polite" className="mt-1.5 min-h-4 text-xs text-red-400">{problem ?? ""}</p>
        <p className="text-xs text-gray-500 font-mono break-all">{normalizePath(folder)}</p>
      </form>
    </Dialog>
  );
}
