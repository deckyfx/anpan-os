import { useEffect, useId, useRef, useState } from "react";
import { Eye, EyeOff, KeyRound, Lock } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { useFileStore } from "../../stores/fileStore";
import { EntryList } from "./EntryList";
import { itemCount } from "./helpers";
import type { FileEntry } from "./types";

const INPUT = "w-full min-w-0 bg-gray-800 border border-gray-700 rounded-lg pl-3 pr-10 py-2 text-sm text-white outline-none focus:border-blue-500 transition-colors aria-invalid:border-red-500/70";
const CANCEL = "px-4 py-2 rounded-lg text-sm text-gray-400 hover:text-white transition-colors min-h-11 sm:min-h-0";
const PRIMARY = "px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed min-h-11 sm:min-h-0";

/** A password field with a button that shows what was typed. */
function PasswordField({ id, value, onChange, label, invalid, describedBy, autoFocus, inputRef }: {
  id: string; value: string; onChange: (v: string) => void; label: string; invalid?: boolean; describedBy?: string;
  autoFocus?: boolean; inputRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-gray-200 mb-1.5">{label}</label>
      <div className="relative">
        <input id={id} ref={inputRef} type={shown ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)}
          autoFocus={autoFocus} autoComplete="new-password" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          aria-invalid={invalid ? true : undefined} aria-describedby={describedBy} className={INPUT} />
        <button type="button" onClick={() => setShown(v => !v)} aria-label={shown ? "Hide password" : "Show password"} aria-pressed={shown}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 rounded text-gray-400 hover:text-white">
          {shown ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>
      </div>
    </div>
  );
}

// ─── Unlock: an archive that needs its password ───────────────────────────────

/** The unlock dialog, while an archive waits for its password (see requestExtract). */
export function ArchivePasswordDialogs() {
  const pending = useFileStore(s => s.archivePassword);
  const close = useFileStore(s => s.setArchivePassword);
  if (!pending) return null;
  return <ArchivePasswordDialog key={pending.entry.path} entry={pending.entry} dest={pending.dest} onClose={() => close(null)} />;
}

/**
 * Ask for an archive's password. The server checks it before anything is extracted, so a
 * wrong one is said here at once and the dialog stays open; the right one starts the extract.
 */
export function ArchivePasswordDialog({ entry, dest, onClose }: { entry: FileEntry; dest: string; onClose: () => void }) {
  const unlock = useFileStore(s => s.unlockArchive);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const problemId = useId();

  const submit = async () => {
    if (!password || busy) return;
    setBusy(true);
    setProblem(null);
    const failure = await unlock(password);
    setBusy(false);
    if (failure) {
      setProblem(failure);
      inputRef.current?.select();
    }
  };

  return (
    <Dialog open title="Password needed" onClose={onClose} disableBackdropClose
      footer={
        <>
          <button type="button" onClick={onClose} className={CANCEL}>Cancel</button>
          <button type="submit" form={formId} disabled={!password || busy} className={PRIMARY}>{busy ? "Checking…" : "Extract"}</button>
        </>
      }>
      <form id={formId} onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate className="space-y-4">
        <div className="flex items-start gap-3 rounded-lg border border-gray-700 bg-gray-800/40 px-3 py-2.5">
          <Lock size={18} className="text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="min-w-0 text-sm">
            <span className="font-semibold text-gray-100 break-words">{entry.name}</span>
            <p className="text-xs text-gray-500">is password-protected. It goes into <span className="font-mono break-all">{dest}</span>.</p>
          </div>
        </div>
        <PasswordField id={`${formId}-pw`} label="Password" value={password} inputRef={inputRef} autoFocus
          onChange={(v) => { setPassword(v); setProblem(null); }} invalid={!!problem} describedBy={problemId} />
        <p id={problemId} role={problem ? "alert" : undefined} className="min-h-4 text-xs text-red-400">{problem ?? ""}</p>
      </form>
    </Dialog>
  );
}

// ─── Set: compress with a password ────────────────────────────────────────────

/** The dialog that compresses entries with a password, while some wait for it. */
export function CompressPasswordDialogs() {
  const pending = useFileStore(s => s.compressWithPassword);
  const close = useFileStore(s => s.setCompressWithPassword);
  if (!pending) return null;
  // Closes only the dialog it was opened as: a slow answer to one cancelled meanwhile must not
  // close another opened since, with what was typed in it.
  const closeThis = () => { if (useFileStore.getState().compressWithPassword === pending) close(null); };
  return <CompressPasswordDialog key={pending.paths.join("\n")} paths={pending.paths} dest={pending.dest} onClose={closeThis} />;
}

/**
 * Compress the entries into a zip or a 7z with a password, typed twice, in `dest` (the folder
 * the dialog was opened in, wherever the browser has gone since). A 7z hides even the names
 * inside it; a zip (AES-256) opens in most tools, but anyone can still list its names.
 * It closes once the server has started the job; refused, it stays, with what was chosen.
 */
export function CompressPasswordDialog({ paths, dest, onClose }: { paths: string[]; dest: string; onClose: () => void }) {
  const compress = useFileStore(s => s.compress);
  const entries = useFileStore(s => s.entries);
  const [format, setFormat] = useState<"7z" | "zip">("7z");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const formId = useId();
  const problemId = useId();
  useEffect(() => { document.getElementById(`${formId}-pw`)?.focus(); }, [formId]);

  const byPath = new Map(entries.map(e => [e.path, e]));
  const items = paths.map(p => byPath.get(p) ?? ({ name: p.slice(p.lastIndexOf("/") + 1), path: p, isDir: false, ext: "" } as FileEntry));
  const mismatch = again.length > 0 && again !== password;
  const ready = password.length > 0 && password === again && !busy;

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setRefused(null);
    const why = await compress(paths, format, password, dest);
    setBusy(false);
    if (why === null) onClose();
    else setRefused(why);
  };

  return (
    <Dialog open title={`Compress ${paths.length === 1 ? `“${items[0]!.name}”` : itemCount(paths.length)} with a password`} onClose={onClose} disableBackdropClose
      footer={
        <>
          <button type="button" onClick={onClose} className={CANCEL}>Cancel</button>
          <button type="submit" form={formId} disabled={!ready} className={PRIMARY}>Compress</button>
        </>
      }>
      <form id={formId} onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate className="space-y-4">
        <EntryList entries={items} max={3} label="To compress" />
        <fieldset>
          <legend className="text-sm font-medium text-gray-200 mb-1.5">Format</legend>
          <div className="grid sm:grid-cols-2 gap-2">
            {([
              { value: "7z", label: "7z", hint: "Hides the names inside too" },
              { value: "zip", label: "zip (AES-256)", hint: "Opens in most tools; names stay visible" },
            ] as const).map(o => (
              <label key={o.value} className={`flex gap-3 items-start rounded-lg border px-3 py-2.5 cursor-pointer transition-colors ${
                format === o.value ? "border-blue-500 bg-blue-950/50" : "border-gray-700 hover:border-gray-600"}`}>
                <input type="radio" name={`${formId}-format`} checked={format === o.value} onChange={() => setFormat(o.value)} className="mt-1 accent-blue-500" />
                <span><span className="block text-sm font-medium text-gray-200">{o.label}</span><span className="block text-xs text-gray-500">{o.hint}</span></span>
              </label>
            ))}
          </div>
        </fieldset>
        <PasswordField id={`${formId}-pw`} label="Password" value={password} onChange={setPassword} />
        <PasswordField id={`${formId}-again`} label="Password again" value={again} onChange={setAgain} invalid={mismatch} describedBy={problemId} />
        <p id={problemId} aria-live="polite" className="min-h-4 text-xs text-red-400">{mismatch ? "The passwords are not the same" : refused ?? ""}</p>
        <p className="flex items-start gap-2 text-xs text-gray-500">
          <KeyRound size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
          Keep the password somewhere safe: without it the archive cannot be opened, and anpan-os does not keep it.
        </p>
      </form>
    </Dialog>
  );
}
