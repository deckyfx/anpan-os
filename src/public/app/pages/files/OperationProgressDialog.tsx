import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, Check, ChevronDown, CircleDashed, Copy, FolderInput, Loader2, Music, X } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { useFileStore } from "../../stores/fileStore";
import { FileIcon } from "./FileIcon";
import { itemCount } from "./helpers";
import { summarize, type TransferItem, type TransferProgress } from "./transfer-progress";
import type { FileEntry } from "./types";

/**
 * The progress of a copy, a move or a conversion, from the file store's `opProgress`.
 *
 * A copy or move lists its sources, each with where it is (waiting, under way, done, or
 * failed and why), under a bar that counts them through and the file being copied now. The
 * raw output of rsync or cp is behind "Details". A conversion has a real percentage and its
 * own log lines, so it shows those. The dialog cannot be closed while the operation runs:
 * closing the tab would stop a copy or move, and the dialog is how the result is learnt.
 */
export function OperationProgressDialog() {
  const { opProgress, setOpProgress } = useFileStore();
  if (!opProgress) return null;
  const { title, logs, done, error, percent, onReplace, transfer } = opProgress;
  const close = () => { if (done) setOpProgress(null); };

  const footer = done ? (
    <div className="flex justify-end gap-2 w-full">
      {onReplace && (
        <button onClick={onReplace} className="px-4 py-2 rounded-lg text-sm font-medium bg-amber-600 hover:bg-amber-500 text-white transition-colors">
          Replace existing file
        </button>
      )}
      <button onClick={close} autoFocus className="px-4 py-2 rounded-lg text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white transition-colors">
        {onReplace ? "Cancel" : "Close"}
      </button>
    </div>
  ) : (
    <p className="text-xs text-gray-500 mr-auto">
      {transfer ? "Keep this page open until it finishes: closing it stops the copy." : "Working…"}
    </p>
  );

  return (
    <Dialog open title={transfer ? transferTitle(transfer, done, error) : title} onClose={close} disableBackdropClose footer={footer} size="lg">
      {transfer
        ? <TransferBody transfer={transfer} logs={logs} done={done} error={error} />
        : <ConversionBody title={title} logs={logs} done={done} error={error} percent={percent} />}
    </Dialog>
  );
}

/** "Copying 3 items", then "Copied 3 items" or "Copy finished with problems". */
function transferTitle(t: TransferProgress, done: boolean, error: string): string {
  const n = itemCount(t.items.length);
  const s = summarize(t);
  if (!done) return t.op === "copy" ? `Copying ${n}` : `Moving ${n}`;
  if (!error && s.failed === 0) return t.op === "copy" ? `Copied ${n}` : `Moved ${n}`;
  return t.op === "copy" ? "Copy finished with problems" : "Move finished with problems";
}

function TransferBody({ transfer, logs, done, error }: { transfer: TransferProgress; logs: string[]; done: boolean; error: string }) {
  const s = summarize(transfer);
  const destName = transfer.destination.slice(transfer.destination.lastIndexOf("/") + 1) || "/";
  const ok = done && !error && s.failed === 0;
  const pct = s.total === 0 ? 0 : Math.round((ok ? s.total : s.through) / s.total * 100);
  const bar = !done ? "bg-blue-500" : ok ? "bg-green-500" : s.done > 0 ? "bg-amber-500" : "bg-red-500";
  const Icon = transfer.op === "copy" ? Copy : FolderInput;

  // The line under the bar: what is happening now, or how it ended.
  let status: string;
  if (!done) {
    status = s.active
      ? `${s.through + 1} of ${s.total} · ${s.active.name}${transfer.current && transfer.current !== s.active.name ? ` — ${transfer.current}` : ""}`
      : `${s.through} of ${s.total}`;
  } else if (ok) {
    status = `All ${itemCount(s.total)} ${transfer.op === "copy" ? "copied" : "moved"}`;
  } else {
    const verb = transfer.op === "copy" ? "copied" : "moved";
    // As the rows say: one still running when it ended was reached, and may be part done.
    const unknown = s.total - s.through - s.waiting;
    status = [
      `${s.done} ${verb}`, s.failed ? `${s.failed} failed` : "",
      unknown ? `${unknown} unknown` : "", s.waiting ? `${s.waiting} not reached` : "",
    ].filter(Boolean).join(" · ");
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-lg border border-gray-800 bg-gray-800/40 px-3 py-2.5">
        <Icon size={18} className="text-blue-400 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="min-w-0 text-sm">
          <span className="text-gray-400">{transfer.op === "copy" ? "Copying into" : "Moving into"}</span>{" "}
          <span className="font-semibold text-gray-100 break-words">{destName}</span>
          <p className="text-xs text-gray-500 font-mono break-all">{transfer.destination}</p>
        </div>
      </div>

      <div>
        <div className="h-2 w-full rounded-full bg-gray-800 overflow-hidden" role="progressbar"
          aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Items through">
          <div className={`h-full rounded-full transition-all duration-300 ${bar}`} style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-1.5 text-xs text-gray-400 truncate" aria-live="polite">{status}</p>
      </div>

      <ul aria-label="Items" className="rounded-lg border border-gray-700 divide-y divide-gray-800 max-h-64 overflow-y-auto">
        {transfer.items.map(item => <ItemRow key={item.path} item={item} done={done} />)}
      </ul>

      {error && (
        <p role="alert" className="flex gap-2 items-start text-sm text-red-400 bg-red-950/30 border border-red-500/30 rounded-lg px-3 py-2">
          <AlertTriangle size={15} className="shrink-0 mt-0.5" aria-hidden="true" /> <span className="break-words">{error}</span>
        </p>
      )}

      <Details logs={logs} running={!done} />
    </div>
  );
}

/** One source: its icon and name, and where it is. */
function ItemRow({ item, done }: { item: TransferItem; done: boolean }) {
  // Over with a source still waiting: it was never reached. One still under way: the stream
  // ended mid-way, and how much of it went is not known.
  const state = done && item.state === "waiting" ? "missed" : done && item.state === "active" ? "unknown" : item.state;
  const badge = {
    waiting: <span className="inline-flex items-center gap-1 text-xs text-gray-500"><CircleDashed size={13} aria-hidden="true" /> Waiting</span>,
    active:  <span className="inline-flex items-center gap-1 text-xs text-blue-400"><Loader2 size={13} className="animate-spin" aria-hidden="true" /> Working</span>,
    done:    <span className="inline-flex items-center gap-1 text-xs text-green-500"><Check size={13} aria-hidden="true" /> Done</span>,
    failed:  <span className="inline-flex items-center gap-1 text-xs text-red-400"><X size={13} aria-hidden="true" /> Failed</span>,
    missed:  <span className="inline-flex items-center gap-1 text-xs text-gray-500"><CircleDashed size={13} aria-hidden="true" /> Not reached</span>,
    unknown: <span className="inline-flex items-center gap-1 text-xs text-amber-400"><AlertTriangle size={13} aria-hidden="true" /> Unknown — check the folder</span>,
  }[state];
  return (
    <li className={`px-3 py-2 ${state === "active" ? "bg-blue-950/30" : state === "failed" ? "bg-red-950/20" : state === "unknown" ? "bg-amber-950/20" : ""}`}>
      <div className="flex items-center gap-2.5">
        <FileIcon entry={item as unknown as FileEntry} />
        <span className={`min-w-0 flex-1 text-sm break-words ${state === "waiting" || state === "missed" ? "text-gray-400" : "text-gray-100"}`}>{item.name}</span>
        <span className="shrink-0">{badge}</span>
      </div>
      {state === "failed" && item.error && <p className="mt-1 ml-7 text-xs text-red-400 break-words">{item.error}</p>}
    </li>
  );
}

/** The raw output behind a toggle, scrolled to its end as it grows. */
function Details({ logs, running }: { logs: string[]; running: boolean }) {
  const [open, setOpen] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (open && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [open, logs.length]);
  if (logs.length === 0 && !running) return null;
  return (
    <div>
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
        className="inline-flex items-center gap-1 text-xs text-gray-400 hover:text-gray-200 transition-colors">
        <ChevronDown size={14} className={`transition-transform ${open ? "" : "-rotate-90"}`} aria-hidden="true" />
        Details{logs.length ? ` (${logs.length} line${logs.length === 1 ? "" : "s"})` : ""}
      </button>
      {open && (
        <pre ref={logRef} className="mt-2 max-h-48 overflow-y-auto rounded-lg bg-gray-950 border border-gray-800 px-3 py-2 text-[11px] leading-relaxed text-gray-400 font-mono whitespace-pre-wrap break-all">
          {logs.join("\n")}
        </pre>
      )}
    </div>
  );
}

/** A conversion: its percentage, and its own lines, which say what it did. */
function ConversionBody({ title, logs, done, error, percent }: { title: string; logs: string[]; done: boolean; error: string; percent?: number }) {
  const logRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [logs.length]);
  return (
    <div className="space-y-4">
      {percent !== undefined && !error && (
        <div>
          <div className="flex items-center justify-between text-xs text-gray-400 mb-1.5">
            <span className="inline-flex items-center gap-1.5"><Music size={13} aria-hidden="true" />{done ? "Complete" : "Converting…"}</span>
            <span className="font-mono">{percent}%</span>
          </div>
          <div className="h-2 w-full rounded-full bg-gray-800 overflow-hidden" role="progressbar"
            aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={title}>
            <div className={`h-full rounded-full transition-all duration-300 ${done ? "bg-green-500" : "bg-blue-500"}`} style={{ width: `${percent}%` }} />
          </div>
        </div>
      )}
      {logs.length > 0 && (
        <div ref={logRef} className="max-h-56 overflow-y-auto rounded-lg border border-gray-800 divide-y divide-gray-800/60">
          {logs.map((line, i) => (
            <p key={i} className="flex items-center gap-2 px-3 py-1.5 text-sm text-gray-300 break-words">
              <ArrowRight size={12} className="text-gray-500 shrink-0" aria-hidden="true" />{line}
            </p>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="flex gap-2 items-start text-sm text-red-400 bg-red-950/30 border border-red-500/30 rounded-lg px-3 py-2">
          <AlertTriangle size={15} className="shrink-0 mt-0.5" aria-hidden="true" /> <span className="break-words">{error}</span>
        </p>
      )}
    </div>
  );
}
