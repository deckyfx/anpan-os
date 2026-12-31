/**
 * Compress to zip and extract zip, tar and tar.gz for the file manager, with Bun.Archive.
 *
 * Both run as jobs: a large archive takes longer than a reverse proxy holds a request open,
 * and Bun.Archive works off the main thread, so the server keeps answering meanwhile.
 *
 * Who runs this code depends on whose folder the result goes into (see file-worker/as-owner):
 * in another user's folder, a file worker running as that user, so the kernel holds every
 * read and write to that user's rights; in a folder of root's, the server itself, as root.
 * The checks below are written for the second case and kept in the first, where they cost
 * little and still keep an archive's contents from surprising the user it lands with.
 *
 * Run as root, an archive is untrusted input that could write anywhere. What
 * Bun 1.5 does on its own, tried by hand when this was written: it rewrites `../x` and `/x`
 * entries to land inside the target, drops symlinks that are absolute or lead out of it, never
 * writes through such a link, skips hard links, devices and FIFOs, clears setuid and setgid,
 * refuses a zip entry that inflates past its declared size, and refuses zip entries that
 * inflate past 1,032 times the archive's size. This module does not rely on any of that:
 *
 *  - The archive's index is read first (the zip central directory, or every tar header), and
 *    an archive with an entry named outside the target, too many entries, more bytes than the
 *    limit or the free space, a password, or sparse files is refused before anything is written.
 *  - The archive is opened once, and that open file is what is both checked and extracted,
 *    so a file renamed over it meanwhile changes nothing. One rewritten in place while it is
 *    extracted is caught after the fact: the extracted files are counted against the limits
 *    again, and the result is thrown away when they break them.
 *  - It is extracted into a fresh hidden folder beside the result, then checked again: a link
 *    that leaves the folder on its way, even to come back in, or anything that is not a file,
 *    folder or link, is removed, and setuid and setgid bits are cleared. Only then is it
 *    renamed into place, so a half-written or refused extraction never appears under the
 *    archive's name.
 *
 * Compression walks the selection without following symlinks: a link is skipped, never
 * archived as what it points to, which could lie outside the files root. Each file is opened
 * by this module, refusing a final symlink, and where it really is is checked before its open
 * file is handed to Bun, so a file or folder swapped for a link after the walk saw it is not
 * read through. The zip is written under a hidden name and published with link(), which
 * fails rather than replace a file that took its name meanwhile.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, realpath, rename, rm, rmdir, stat, statfs, chmod, link, symlink, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import { totalmem } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { JobError, type JobContext } from "./jobs";
import { canonicalOf } from "./path-guard";
import { renameNoReplace as kernelRenameNoReplace, type RenameNoReplaceResult } from "./rename-noreplace";
import { PasswordError, createSevenZip, extractSevenZip, listSevenZip, noRarDecoder, passwordOpens, sevenZipBinary, sevenZipProblem, sevenZipRar } from "./archive-7z";

/**
 * What a compress or extract reports to: a job's context, a file worker's link back to the
 * server's job (whose commit is a round trip, hence the promise), or a stand-in in tests.
 */
export interface ArchiveReporter {
  step: JobContext["step"];
  log: JobContext["log"];
  throwIfCancelled: JobContext["throwIfCancelled"];
  /** See {@link JobContext.commit}. */
  commit(): void | Promise<void>;
  /** Aborted on a cancel: stops a 7-Zip run part way (see archive-7z). */
  readonly signal?: AbortSignal;
}

export type ArchiveKind = "zip" | "tar" | "tar.gz" | "7z" | "rar";

/** The kinds only 7-Zip reads (see archive-7z). */
const SEVEN_ZIP_KINDS: ReadonlySet<ArchiveKind> = new Set(["7z", "rar"]);

/** The formats an archive is created in: Bun writes the first three, 7-Zip the 7z and any with a password. */
export type CreateFormat = "zip" | "tar" | "tar.gz" | "7z";
export const CREATE_FORMATS: readonly CreateFormat[] = ["zip", "tar", "tar.gz", "7z"];

/** Whether creating in `format`, with a password or not, needs 7-Zip. */
export function createNeedsSevenZip(format: CreateFormat, password: string | null): boolean {
  return format === "7z" || password !== null;
}

/** Whether `kind` is extracted by 7-Zip. */
export function extractNeedsSevenZip(kind: ArchiveKind): boolean {
  return SEVEN_ZIP_KINDS.has(kind);
}

/**
 * Where an archive's contents go: `folder` makes one folder named after the archive and puts
 * them in it; `here` puts what is at the archive's top straight into the destination.
 */
export type ExtractMode = "folder" | "here";
export const EXTRACT_MODES: readonly ExtractMode[] = ["folder", "here"];

export interface ArchiveLimits {
  /** Entries an archive may hold, to extract or to create. */
  maxEntries: number;
  /** Bytes an archive may expand to when extracted. */
  maxBytes: number;
  /**
   * Size of a tar or tar.gz file that may be extracted. Bun.Archive reads a tarball into
   * memory whole (a zip it reads from disk; a tar.gz it decompresses as it goes), so this
   * bounds the memory an extraction takes: measured with Bun 1.5, peak memory is the
   * tarball's size plus about 25 MB, whatever it expands to.
   */
  maxTarFileBytes: number;
}

const GiB = 1024 ** 3;

/**
 * Defaults; the size cap can be raised with `files.extract_max_gb`. A tarball may take at
 * most a quarter of the machine's memory, and never more than 1 GB: on a 2 GB board that
 * is 512 MB.
 */
export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxEntries: 100_000,
  maxBytes: 10 * GiB,
  maxTarFileBytes: Math.min(1 * GiB, Math.floor(totalmem() / 4)),
};

/**
 * Free space on the disk holding a folder. An object, like jobs' processRunner, so a test can
 * set what the disk reports instead of depending on the machine it runs on.
 */
export const diskSpace = {
  async free(dir: string): Promise<number> {
    const fs = await statfs(dir);
    return fs.bavail * fs.bsize;
  },
};

/**
 * Files a compression may hold open on a system whose limit cannot be read. On macOS the
 * limit is not in /proc and Node has no getrlimit. Bun raises its own limit at start there
 * too, but the kernel refuses a soft limit above OPEN_MAX (10,240) while the hard limit is
 * unlimited, as it is by default, so 10,240 is the least that raise can be counted on to
 * reach (not measured on a Mac); this leaves about 2,000 of those to the rest of the server.
 * A larger selection is refused there, which beats running out of descriptors midway.
 */
const FALLBACK_SPARE_FILES = 8_192;

/**
 * The soft "Max open files" limit in a /proc/<pid>/limits text, or null when there is none
 * or it reads "unlimited" (no real system has that, and a guess beats trusting it).
 */
export function parseOpenFilesLimit(text: string): number | null {
  const match = /^Max open files\s+(\d+|unlimited)\s+/m.exec(text);
  if (!match || match[1] === "unlimited") return null;
  return Number(match[1]);
}

/**
 * Descriptors a compression may take when the process may open `limit` and has `inUse` open.
 *
 * A quarter of the limit, at least 512, is kept back for everything else the server does
 * while the zip is written: new connections, the database and its journal, logs, child
 * processes' pipes. What is already open is counted as it is, so the reserve only has to
 * cover growth during one job (archive jobs run one at a time). On a stock systemd machine,
 * where Bun raises the limit to 524,288, this leaves far more than `maxEntries`; under a
 * container's 1,024 it still leaves a few hundred.
 */
export function spareDescriptors(limit: number, inUse: number): number {
  const reserve = Math.max(512, Math.floor(limit / 4));
  return Math.max(0, limit - inUse - reserve);
}

/**
 * How many more files this process can open at once without starving the rest of the server.
 * An object, like diskSpace, so a test can set the answer.
 *
 * Linux reads the limit that is in force (Bun raises the soft limit to the hard one at start,
 * so it is not the 1,024 systemd hands out) and counts the open descriptors. Elsewhere, or
 * should /proc not be readable, it is the fixed FALLBACK_SPARE_FILES.
 */
export const openFiles = {
  async spare(): Promise<number> {
    if (process.platform !== "linux") return FALLBACK_SPARE_FILES;
    try {
      const [text, fds] = await Promise.all([Bun.file("/proc/self/limits").text(), readdir("/proc/self/fd")]);
      const limit = parseOpenFilesLimit(text);
      // The listing's own descriptor is counted in `fds`, and is closed again by now.
      return limit === null ? FALLBACK_SPARE_FILES : spareDescriptors(limit, fds.length);
    } catch {
      return FALLBACK_SPARE_FILES;
    }
  },
};

/** Space left free on the target's disk beyond what the extracted files take. */
const FREE_SPACE_MARGIN = 64 * 1024 ** 2;

/** "1.5 GB", for messages. */
export function formatBytes(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return i === 0 ? `${n} bytes` : `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

/** "1 file", "2,000 files". */
function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
}

// ─── Names ─────────────────────────────────────────────────────────────────────

/** The archive format a file name stands for, or null when it is not one this extracts. */
export function archiveKind(name: string): ArchiveKind | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".tar")) return "tar";
  if (lower.endsWith(".7z")) return "7z";
  if (lower.endsWith(".rar")) return "rar";
  return null;
}

/** The name of an archive without its archive extension: "photos.tar.gz" → "photos". */
export function archiveStem(name: string): string {
  const lower = name.toLowerCase();
  for (const ext of [".tar.gz", ".tgz", ".tar", ".zip", ".7z", ".rar"]) {
    if (lower.endsWith(ext) && name.length > ext.length) return name.slice(0, -ext.length);
  }
  return name;
}

/**
 * Why an entry's name would place it outside the folder it is extracted to, or null.
 *
 * Backslashes count as separators, as Windows tools write them and Bun reads them, so
 * `..\x` is caught; a drive letter is refused too. A `.` segment, as in tar's "./dir/file",
 * is harmless and allowed. Non-ASCII bytes cannot form a separator or a dot in UTF-8 or in
 * CP437, the two encodings Bun reads names in, so checking the decoded name is enough.
 */
export function unsafeEntryName(name: string): string | null {
  if (name === "") return "an entry has no name";
  if (name.includes("\0")) return `"${printable(name)}" contains a NUL byte`;
  if (name.startsWith("/") || name.startsWith("\\")) return `"${printable(name)}" is an absolute path`;
  if (/^[A-Za-z]:/.test(name)) return `"${printable(name)}" names a drive`;
  if (name.split(/[\\/]/).includes("..")) return `"${printable(name)}" leads out of the folder`;
  return null;
}

/** A name safe to put in a message: control characters shown as "?". */
function printable(name: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return name.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 200);
}

/**
 * Create `dir/name`, or `dir/stem (2)ext` and so on when taken, and return its path.
 *
 * `create` must fail with EEXIST when the path exists — `open(…, "wx")` or a plain `mkdir` —
 * so the name is reserved atomically: two operations at once never pick the same one, and
 * nothing that exists, a dangling symlink included, is ever replaced.
 */
export async function reserveUniquePath(
  dir: string, name: string, create: (path: string) => Promise<void>, ext = "",
): Promise<string> {
  const stem = ext && name.endsWith(ext) ? name.slice(0, -ext.length) : name;
  for (let n = 1; n <= 999; n++) {
    const candidate = join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      await create(candidate);
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new JobError(`Could not find a free name for ${name} in ${dir}`);
}

/** Errors from link() on a filesystem without hard links (FAT, exFAT, some network mounts). */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK", "ENOSYS"]);

/** How publishing reaches the filesystem; tests replace parts to reach the fallbacks. */
export interface PublishOptions {
  linkFile?: (from: string, to: string) => Promise<void>;
  renameNoReplace?: (from: string, to: string) => RenameNoReplaceResult;
  /** Told about anything left behind that could not be proved ours to remove. */
  log?: (line: string) => void;
}

/** An EEXIST, so reserveUniquePath moves on to the next name. */
function nameTaken(): NodeJS.ErrnoException {
  return Object.assign(new Error("exists"), { code: "EEXIST" });
}

/** Thrown inside reserveUniquePath when the atomic way is not available here. */
class NoAtomicRename extends Error {}

/** Whether `a` and `b` are the same file. */
function sameFile(a: Stats, b: Stats | null): boolean {
  return b !== null && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Move the folder `source` into `dir` as `name`, or `name (2)` and so on.
 *
 * Where the kernel can (Linux, most local filesystems) the rename itself refuses to replace
 * anything, so nothing at any of those names is ever touched. Elsewhere the name is reserved
 * by creating it empty, checked to still be that folder right before the rename, and given
 * up for the next name when it is not. A rename can only ever replace an empty folder, never
 * a file or a folder with anything in it, so what that path could still replace, in the
 * instant between check and rename, is an empty folder created at that name in that instant.
 *
 * On failure the reservation is removed only if it is still the folder this created, with
 * rmdir, which removes nothing but an empty folder; otherwise it is left, and logged.
 */
export async function publishDir(source: string, dir: string, name: string, opts: PublishOptions = {}): Promise<string> {
  const atomic = opts.renameNoReplace ?? kernelRenameNoReplace;
  try {
    return await reserveUniquePath(dir, name, async path => {
      const result = atomic(source, path);
      if (result === "exists") throw nameTaken();
      if (result === "unsupported") throw new NoAtomicRename();
    });
  } catch (err) {
    if (!(err instanceof NoAtomicRename)) throw err;
  }

  return reserveUniquePath(dir, name, async path => {
    await mkdir(path);
    const mine = await lstat(path);
    // Right before the rename: still the folder made above, and still empty? If not, it is
    // someone else's now; leave it and take the next name.
    if ((await readdir(path).catch(() => ["?"])).length > 0) throw nameTaken();
    if (!sameFile(mine, await lstat(path).catch(() => null))) throw nameTaken();
    try {
      await rename(source, path);
    } catch (err) {
      if (sameFile(mine, await lstat(path).catch(() => null))) await rmdir(path).catch(() => {});
      else opts.log?.(`Left ${basename(path)} in place: it is no longer the folder this created`);
      throw err;
    }
  });
}

/**
 * Give the complete file `staged` the name `name` in `dir`, or `name (2)` and so on. Never
 * replaces a file:
 *
 *  - link(), where the filesystem has hard links: atomic, and fails with EEXIST where rename()
 *    would overwrite, so the name only ever shows the complete file.
 *  - Else the kernel's rename-without-replace (see publishDir), with the same guarantees.
 *  - Else the name is created with O_EXCL and the file copied into that open file: bytes only
 *    ever go into the file this call created, but the copy is visible, growing, while it
 *    runs. A failed copy is removed only if the name still holds that file, checked right
 *    before; a file put there in the instant between would be removed with it. That last
 *    path needs a filesystem with neither hard links nor RENAME_NOREPLACE (FAT, exFAT on
 *    older kernels, some network mounts) and a writer racing for the same new name.
 */
export async function publishFile(staged: string, dir: string, name: string, ext: string, opts: PublishOptions = {}): Promise<string> {
  const linkFile = opts.linkFile ?? link;
  const atomic = opts.renameNoReplace ?? kernelRenameNoReplace;
  // A rename takes the file away from `staged`, leaving that name free for anything else to
  // take; once it has happened the name is never removed. A link or a copy leaves the staged
  // file where it was, and it is removed as on failure.
  let renamed = false;
  try {
    try {
      return await reserveUniquePath(dir, name, path => linkFile(staged, path), ext);
    } catch (err) {
      if (!NO_HARD_LINKS.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
    try {
      return await reserveUniquePath(dir, name, async path => {
        const result = atomic(staged, path);
        if (result === "exists") throw nameTaken();
        if (result === "unsupported") throw new NoAtomicRename();
        renamed = true;
      }, ext);
    } catch (err) {
      if (!(err instanceof NoAtomicRename)) throw err;
    }
    return await publishByCopy(staged, dir, name, ext, opts.log);
  } finally {
    if (!renamed) await rm(staged, { force: true }).catch(() => {});
  }
}

/** The last resort of {@link publishFile}. */
async function publishByCopy(staged: string, dir: string, name: string, ext: string, log?: (line: string) => void): Promise<string> {
  const created: { handle?: FileHandle } = {};
  const out = await reserveUniquePath(dir, name, async path => { created.handle = await open(path, "wx"); }, ext);
  const handle = created.handle!;
  try {
    const expected = (await stat(staged)).size;
    await Bun.write(Bun.file(handle.fd), Bun.file(staged));
    if ((await handle.stat()).size !== expected) {
      throw new JobError(`${basename(out)} was not completely written`);
    }
    // The copy went into the open file; its name must still lead to that file, or success
    // would be reported for something else put there meanwhile.
    if (!sameFile(await handle.stat(), await lstat(out).catch(() => null))) {
      throw new JobError(`${basename(out)} was replaced while it was written; it is left as it is`);
    }
    return out;
  } catch (err) {
    if (sameFile(await handle.stat(), await lstat(out).catch(() => null))) await rm(out, { force: true });
    else log?.(`Left ${basename(out)} in place: it is no longer the file this created`);
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }
}

// ─── Opening files ───────────────────────────────────────────────────────────────

/** Whether `path` is `top` or lies beneath it. */
function isUnder(path: string, top: string): boolean {
  return top === "/" || path === top || path.startsWith(`${top}/`);
}

/**
 * Where the file open as `handle` really is.
 *
 * On Linux, /proc names the object actually opened, whatever its path did after. Elsewhere
 * the path is resolved again and must still lead to the same file; a swap and swap back in
 * between could pass that, which is the most other systems allow.
 */
async function openedPath(handle: FileHandle, path: string): Promise<string | null> {
  if (process.platform === "linux") return readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
  const [real, opened] = await Promise.all([realpath(path).catch(() => null), handle.stat()]);
  if (!real) return null;
  const now = await stat(real).catch(() => null);
  return now && now.ino === opened.ino && now.dev === opened.dev ? real : null;
}

/**
 * Open `path` for reading, as a regular file that really lies under `top`. Null when it does
 * not: it was swapped for a link, a folder on its way was, or it is no longer a regular file.
 * `noFollow` also refuses a final symlink, for a walk that has already decided links are out.
 *
 * `top` must already be canonical, as the opened file's location is (macOS's /var is
 * /private/var; a files root may be a link), and it is taken as given, never resolved again
 * here: the caller fixes it once, so a folder swapped for a link to elsewhere afterwards
 * cannot carry the boundary along with it.
 */
export async function openWithin(path: string, top: string, noFollow: boolean): Promise<FileHandle | null> {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0);
  let handle: FileHandle;
  try {
    handle = await open(path, flags);
  } catch (err) {
    if (["ELOOP", "ENOENT", "ENOTDIR", "EMLINK"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
    throw err;
  }
  // The caller owns the handle only once it is returned; until then, any way out closes it.
  let keep = false;
  try {
    const [info, real] = await Promise.all([handle.stat(), openedPath(handle, path)]);
    keep = info.isFile() && real !== null && isUnder(real, top);
    return keep ? handle : null;
  } finally {
    if (!keep) await handle.close().catch(() => {});
  }
}

// ─── Reading an archive's index ──────────────────────────────────────────────────

/** One entry as an archive's index describes it. */
export interface ArchiveEntry {
  name: string;
  /** Uncompressed size in bytes; 0 for anything but a file. */
  size: number;
  type: "file" | "dir" | "symlink" | "hardlink" | "other";
  /** A zip entry that needs a password. */
  encrypted?: boolean;
  /** A tar entry stored sparse, whose size on disk the header does not give. */
  sparse?: boolean;
  /** A file whose unpacked size the archive does not give (a RAR5 entry may say "unknown"). */
  sizeUnknown?: boolean;
  /** Other names the entry carries (a zip's Unicode path field), checked like its name. */
  aliases?: string[];
}

/** A zip central directory larger than this is refused: 100k entries take about 10 MB. */
const MAX_ZIP_INDEX_BYTES = 128 * 1024 ** 2;

const utf8 = new TextDecoder("utf-8", { fatal: true });
const latin1 = new TextDecoder("latin1");

/** A name from an archive: UTF-8 when it is valid UTF-8, else byte for byte. */
function decodeName(bytes: Uint8Array): string {
  try { return utf8.decode(bytes); } catch { return latin1.decode(bytes); }
}

async function readRange(file: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

/**
 * Every entry in a zip archive's central directory, without reading or inflating any data.
 *
 * The sizes listed are the ones Bun holds each entry to (it refuses one that inflates past
 * its declared size), so their sum bounds what extraction writes. Zip64 is read, so the
 * limits still hold for archives over 4 GB. The Info-ZIP Unicode path field is checked as
 * well as the plain name: Bun extracts under that one when present.
 */
export async function listZip(file: Blob, name: string, limits: ArchiveLimits): Promise<ArchiveEntry[]> {
  const notZip = () => new JobError(`${name} is not a zip archive, or it is damaged`);
  try {
    return await readZipIndex(file, name, limits, notZip);
  } catch (err) {
    // Every read below is bounds-checked; this turns one that was missed into the same
    // answer as any other damage, rather than a RangeError.
    if (err instanceof RangeError) throw notZip();
    throw err;
  }
}

async function readZipIndex(file: Blob, name: string, limits: ArchiveLimits, notZip: () => JobError): Promise<ArchiveEntry[]> {
  const size = file.size;
  if (size < 22) throw notZip();

  // The end-of-central-directory record is within the last 22 + 65,535 bytes (its comment).
  const tailStart = Math.max(0, size - (22 + 0xffff + 20));
  const tail = await readRange(file, tailStart, size);
  const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === 0x06054b50 && i + 22 + tv.getUint16(i + 20, true) <= tail.length) { eocd = i; break; }
  }
  if (eocd < 0) throw notZip();
  if (tv.getUint16(eocd + 4, true) !== 0 || tv.getUint16(eocd + 6, true) !== 0) {
    throw new JobError(`${name} is split over several files, which is not supported`);
  }
  let count = tv.getUint16(eocd + 10, true);
  let cdSize = tv.getUint32(eocd + 12, true);
  let cdOffset = tv.getUint32(eocd + 16, true);
  let cdEnd = tailStart + eocd;

  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || tv.getUint32(loc, true) !== 0x07064b50) throw notZip();
    const z64At = Number(tv.getBigUint64(loc + 8, true));
    const z64 = await readRange(file, z64At, z64At + 56);
    const zv = new DataView(z64.buffer, z64.byteOffset, z64.byteLength);
    if (z64.length < 56 || zv.getUint32(0, true) !== 0x06064b50) throw notZip();
    count = Number(zv.getBigUint64(32, true));
    cdSize = Number(zv.getBigUint64(40, true));
    cdOffset = Number(zv.getBigUint64(48, true));
    cdEnd = z64At;
  }

  if (count > limits.maxEntries) {
    throw new JobError(`${name} has ${count.toLocaleString("en")} entries, more than the limit of ${limits.maxEntries.toLocaleString("en")}`);
  }
  if (cdSize > MAX_ZIP_INDEX_BYTES) throw new JobError(`${name} has an index too large to read`);

  // A self-extracting archive has a program in front, which shifts every offset: when the
  // directory is not where the record says, it is taken to end where the record begins.
  let cd = await readRange(file, cdOffset, cdOffset + cdSize);
  if (cd.length < 4 || new DataView(cd.buffer, cd.byteOffset).getUint32(0, true) !== 0x02014b50) {
    const start = cdEnd - cdSize;
    if (start < 0) throw notZip();
    cd = await readRange(file, start, cdEnd);
  }
  const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);

  const entries: ArchiveEntry[] = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || v.getUint32(p, true) !== 0x02014b50) throw notZip();
    const host = v.getUint16(p + 4, true) >> 8;
    const flags = v.getUint16(p + 8, true);
    let uncompressed = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const external = v.getUint32(p + 38, true);
    if (p + 46 + nameLen + extraLen + commentLen > cd.length) throw notZip();
    const entryName = decodeName(cd.subarray(p + 46, p + 46 + nameLen));

    const aliases: string[] = [];
    const extraEnd = p + 46 + nameLen + extraLen;
    for (let e = p + 46 + nameLen; e + 4 <= extraEnd;) {
      const id = v.getUint16(e, true);
      const len = v.getUint16(e + 2, true);
      const body = e + 4;
      // A field running past the extra area would read the next entry's bytes as its own.
      if (body + len > extraEnd) throw notZip();
      if (id === 0x0001 && uncompressed === 0xffffffff && len >= 8) uncompressed = Number(v.getBigUint64(body, true));
      if (id === 0x7075 && len >= 5) aliases.push(decodeName(cd.subarray(body + 5, body + len)));
      e = body + len;
    }

    // Unix and macOS hosts keep the mode in the high half of the external attributes.
    const mode = host === 3 || host === 19 ? external >>> 16 : 0;
    const format = mode & 0o170000;
    // Other hosts (MS-DOS, NTFS, VFAT) keep DOS attributes, where 0x10 marks a folder.
    const unix = host === 3 || host === 19;
    const isDir = entryName.endsWith("/") || format === 0o040000 || (!unix && (external & 0x10) !== 0);
    const type: ArchiveEntry["type"] =
      format === 0o120000 ? "symlink"
      : isDir ? "dir"
      : format === 0 || format === 0o100000 ? "file"
      : "other";

    entries.push({ name: entryName, size: type === "file" ? uncompressed : 0, type, encrypted: (flags & 1) === 1, aliases });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** A tar PAX header or GNU long name larger than this is refused rather than buffered. */
const MAX_TAR_META_BYTES = 1024 ** 2;

/** Thrown inside the tar scan for a malformed header; answered as a damaged archive. */
class DamagedTar extends Error {}

/**
 * A numeric tar header field: octal digits, optionally space-padded and ended by NUL or
 * space, or base-256 when the first byte has its top bit. Anything else, a negative number
 * or one past 2^53 is damage: such a size would otherwise slip past every limit as NaN.
 */
function tarNumber(field: Uint8Array): number {
  let n: number;
  if (field[0]! & 0x80) {
    if (field[0]! & 0x40) throw new DamagedTar();          // negative
    n = field[0]! & 0x3f;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i]!;
  } else {
    const m = /^ *([0-7]*)[ \0]*$/.exec(latin1.decode(field));
    if (!m) throw new DamagedTar();
    n = m[1] === "" ? 0 : parseInt(m[1]!, 8);
  }
  if (!Number.isSafeInteger(n)) throw new DamagedTar();
  return n;
}

/** A NUL-terminated tar header string. */
function tarString(field: Uint8Array): string {
  const end = field.indexOf(0);
  return decodeName(end < 0 ? field : field.subarray(0, end));
}

/**
 * The records of a PAX extended header: "len key=value\n" repeated, where len counts the
 * bytes of the whole record. Boundaries are found in the bytes and each record decoded on
 * its own, since a multibyte character makes the decoded text shorter than its length. A
 * record that does not fit, or does not end in a newline, is damage.
 */
function parsePax(data: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space < 0) throw new DamagedTar();
    const lenText = latin1.decode(data.subarray(i, space));
    if (!/^[0-9]+$/.test(lenText)) throw new DamagedTar();
    const end = i + Number(lenText);
    if (end <= space + 1 || end > data.length || data[end - 1] !== 0x0a) throw new DamagedTar();
    const record = data.subarray(space + 1, end - 1);
    const eq = record.indexOf(0x3d);
    if (eq <= 0) throw new DamagedTar();
    out.set(decodeName(record.subarray(0, eq)), decodeName(record.subarray(eq + 1)));
    i = end;
  }
  return out;
}

/** A PAX size: decimal digits only, as a safe integer. */
function paxSize(value: string): number {
  const n = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(n)) throw new DamagedTar();
  return n;
}

/** Whether a 512-byte tar header's checksum is right; a wrong one means this is not a tar. */
function tarChecksumOk(h: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  return sum === tarNumber(h.subarray(148, 156));
}

/** Header and PAX or long-name bytes a tar may hold in all, beyond one header per entry. */
const MAX_TAR_META_TOTAL = 64 * 1024 ** 2;

/**
 * Every entry in a tar or tar.gz, from its headers, reading the file once as a stream.
 *
 * File data is skipped, not kept, so memory stays flat however large the archive. All the
 * work is bounded: the sum of file sizes is checked as it grows, so a gzip bomb is stopped
 * once it passes the limit rather than decompressed to the end; so is the sum of every byte
 * read, headers, metadata and padding included, so metadata alone cannot keep it busy. PAX
 * and GNU long names and sizes are honoured, since they are what an extractor uses. A
 * stream that ends inside an entry, a header or a metadata record is refused as truncated.
 * `checkCancelled` is called between reads.
 */
export async function listTar(
  file: Blob, name: string, gzip: boolean, limits: ArchiveLimits, checkCancelled: () => void = () => {},
): Promise<ArchiveEntry[]> {
  const notTar = () => new JobError(`${name} is not a tar archive, or it is damaged`);
  const tooMuch = () => new JobError(`${name} expands to more than the limit of ${formatBytes(limits.maxBytes)}`);
  const raw = file.stream();
  let stream: ReadableStream<Uint8Array> = raw;
  if (gzip) {
    const gunzip = new DecompressionStream("gzip");
    // Piped by hand: pipeThrough's types do not accept a transform written for BufferSource.
    raw.pipeTo(gunzip.writable).catch(() => {});
    stream = gunzip.readable;
  }

  const entries: ArchiveEntry[] = [];
  let total = 0;
  let pending: Uint8Array = new Uint8Array(0);
  /** Bytes of file data still to pass over. */
  let skip = 0;
  /** What the next block read is: a header, or the body of a PAX or long-name record. */
  type Want = { kind: "header" } | { kind: "meta"; type: string; size: number };
  // Widened by hand: the closures below change it, which control flow analysis cannot see.
  let want = { kind: "header" } as Want;
  let pax = new Map<string, string>();
  let longName: string | null = null;
  let ended = false;
  /** Decompressed bytes read so far, and how many of them were headers and metadata. */
  let scanned = 0;
  let meta = 0;
  // File data, plus a header and up to 511 bytes of padding per entry, plus metadata, plus a
  // megabyte for the end blocks and the record padding many tools add after them.
  const scanBudget = limits.maxBytes + (limits.maxEntries + 1) * 1024 + MAX_TAR_META_TOTAL + 1024 ** 2;
  const metaBudget = (limits.maxEntries + 1) * 512 + MAX_TAR_META_TOTAL;

  const padded = (n: number) => Math.ceil(n / 512) * 512;

  const onHeader = (h: Uint8Array) => {
    if (h.every(b => b === 0)) { ended = true; return; }
    if (!tarChecksumOk(h)) throw notTar();
    const type = String.fromCharCode(h[156]!);
    let size = tarNumber(h.subarray(124, 136));
    meta += 512;

    if (type === "x" || type === "g" || type === "L" || type === "K") {
      if (size > MAX_TAR_META_BYTES) throw new JobError(`${name} has a header too large to read`);
      meta += padded(size);
      if (meta > metaBudget) throw new JobError(`${name} has more header data than an archive within the limits could`);
      want = { kind: "meta", type, size };
      return;
    }

    const magic = latin1.decode(h.subarray(257, 263));
    const prefix = magic === "ustar\0" ? tarString(h.subarray(345, 500)) : "";
    let entryName = tarString(h.subarray(0, 100));
    if (prefix) entryName = `${prefix}/${entryName}`;
    if (longName !== null) entryName = longName;
    if (pax.has("path")) entryName = pax.get("path")!;
    if (pax.has("size")) size = paxSize(pax.get("size")!);
    const sparse = type === "S" || [...pax.keys()].some(k => k.startsWith("GNU.sparse."));

    const kind: ArchiveEntry["type"] =
      type === "0" || type === "\0" || type === "7" || type === "S" ? "file"
      : type === "5" ? "dir"
      : type === "2" ? "symlink"
      : type === "1" ? "hardlink"
      : "other";
    entries.push({ name: entryName, size: kind === "file" ? size : 0, type: kind, sparse });
    if (kind === "file") total += size;
    if (entries.length > limits.maxEntries) {
      throw new JobError(`${name} has more than the limit of ${limits.maxEntries.toLocaleString("en")} entries`);
    }
    if (total > limits.maxBytes) throw tooMuch();
    pax = new Map();
    longName = null;
    // Links, devices, FIFOs and folders have no data after the header, whatever their size
    // field says; every other type, unknown ones included, is followed by `size` bytes.
    skip = "123456".includes(type) ? 0 : padded(size);
  };

  const onMeta = (type: string, body: Uint8Array) => {
    if (type === "x") pax = parsePax(body);
    else if (type === "L") longName = tarString(body);
    // "K" (a long link target) and "g" (global PAX defaults) name nothing this check needs.
  };

  const reader = stream.getReader();
  try {
    while (!ended) {
      checkCancelled();
      const { done, value } = await reader.read();
      if (done) break;
      scanned += value.length;
      if (scanned > scanBudget) throw tooMuch();
      const data = pending.length ? concat(pending, value) : value;
      let off = 0;
      while (!ended) {
        if (skip > 0) {
          const n = Math.min(skip, data.length - off);
          skip -= n;
          off += n;
          if (skip > 0) break;
        }
        const need = want.kind === "header" ? 512 : padded(want.size);
        if (data.length - off < need) break;
        const block = data.subarray(off, off + need);
        off += need;
        if (want.kind === "header") onHeader(block);
        else { onMeta(want.type, block.subarray(0, want.size)); want = { kind: "header" }; }
      }
      pending = data.slice(off);
    }
  } catch (err) {
    if (err instanceof JobError) throw err;
    if (err instanceof DamagedTar) throw notTar();
    // Anything else is the gzip layer giving up on the bytes.
    throw gzip ? new JobError(`${name} is not a gzip-compressed tar archive, or it is damaged`) : notTar();
  } finally {
    await reader.cancel().catch(() => {});
  }
  // Without its end-of-archive blocks a tar may still be whole, as long as it stopped
  // between entries; mid-entry, mid-header or mid-record it was cut short.
  if (!ended && (skip > 0 || want.kind === "meta" || pending.length > 0)) {
    throw new JobError(`${name} is cut short: it ends in the middle of an entry`);
  }
  if (entries.length === 0 && !ended) throw notTar();
  return entries;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Refuse an archive whose index breaks a rule; returns its totals when it does not.
 *
 * Hard links and special files are not refused: Bun skips them, and the check after
 * extraction removes anything of the kind all the same.
 */
export function checkEntries(archiveName: string, entries: ArchiveEntry[], limits: ArchiveLimits, password: string | null = null):
  { files: number; bytes: number; skipped: number } {
  if (entries.length > limits.maxEntries) {
    throw new JobError(`${archiveName} has ${entries.length.toLocaleString("en")} entries, more than the limit of ${limits.maxEntries.toLocaleString("en")}`);
  }
  let bytes = 0;
  let files = 0;
  let skipped = 0;
  for (const entry of entries) {
    const unsafe = [entry.name, ...(entry.aliases ?? [])].map(unsafeEntryName).find(r => r !== null);
    if (unsafe) throw new JobError(`${archiveName} was refused: ${unsafe}`);
    // Encrypted entries need the password; whether it is the right one, extraction tells.
    if (entry.encrypted && password === null) throw new PasswordError("required", archiveName);
    if (entry.sparse) throw new JobError(`${archiveName} holds sparse files, which are not supported`);
    // Counted as 0 bytes it would pass the size limit and the free-space check, then write
    // as much as it holds: refused before anything is extracted.
    if (entry.sizeUnknown) throw new JobError(`${archiveName} does not say how large ${entry.name} is, so it cannot be extracted safely`);
    if (entry.type === "file") { files++; bytes += entry.size; }
    if (entry.type === "hardlink" || entry.type === "other") skipped++;
  }
  if (bytes > limits.maxBytes) {
    throw new JobError(`${archiveName} expands to ${formatBytes(bytes)}, more than the limit of ${formatBytes(limits.maxBytes)}`);
  }
  return { files, bytes, skipped };
}

// ─── After extraction ──────────────────────────────────────────────────────────

/** Links followed in resolving one before it is given up on, as the kernel does (Linux allows 40). */
const MAX_LINK_HOPS = 40;

/**
 * Whether the symlink `link` resolves, without ever climbing above `root`, to something that
 * exists. Resolved as the kernel would, one name at a time from the link's folder, following
 * any link met on the way, but with the walk confined: a `..` at `root` itself fails it.
 *
 * That the end point lies inside is not enough. `root` is published under a name that may
 * differ from the one it has now ("photos" becomes "photos (2)" when that is taken), so a
 * walk that leaves and comes back in by name, `../photos/b` or `self/../photos/b` with
 * `self -> .`, reaches the folder's own file here but a sibling's once it is moved into place.
 * What the walk visits depends only on what lies under `root`, never on its name or on
 * anything outside, so the answer holds wherever it ends up.
 */
async function resolvesWithin(root: string, link: string): Promise<boolean> {
  const at = relative(root, dirname(link)).split("/").filter(s => s !== "");
  let todo = [basename(link)];
  let hops = 0;
  while (todo.length) {
    const seg = todo.shift()!;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (at.length === 0) return false;
      at.pop();
      continue;
    }
    const path = join(root, ...at, seg);
    const info = await lstat(path).catch(() => null);
    if (!info) return false;
    if (info.isSymbolicLink()) {
      const target = await readlink(path);
      if (target === "" || isAbsolute(target) || ++hops > MAX_LINK_HOPS) return false;
      // Resolved from the folder holding the link, which `at` still names.
      todo = [...target.split("/"), ...todo];
      continue;
    }
    // Anything but a folder ends the path: "file/" or "file/.." does not resolve.
    if (!info.isDirectory() && todo.length > 0) return false;
    at.push(seg);
  }
  return true;
}

/**
 * Make an extracted tree safe to hand over, and count what is in it.
 *
 * Keeps a symlink only when it is relative and resolves to something inside `root` without
 * ever leaving it (see {@link resolvesWithin}): `root` must be the folder that will be
 * published, which is not always the staging folder. A link whose own text stays inside can
 * still leave through another link (`d -> .` then `e -> d/..`), which the walk follows, and
 * the check repeats until nothing more is removed: taking one link away can leave another
 * dangling. A dangling link is removed too, since what it would reach is not known yet.
 */
export async function sanitizeExtracted(root: string): Promise<{ files: number; dirs: number; links: number; removed: number; bytes: number }> {
  let files = 0, dirs = 0, removed = 0, bytes = 0;
  const links: string[] = [];

  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) links.push(path);
      else if (info.isDirectory()) { dirs++; stack.push(path); }
      else if (info.isFile()) {
        files++;
        bytes += info.size;
        if (info.mode & 0o6000) await chmod(path, info.mode & 0o1777);
      } else {
        await rm(path, { force: true });
        removed++;
      }
    }
  }

  let kept = links;
  for (;;) {
    const next: string[] = [];
    for (const link of kept) {
      if (await resolvesWithin(root, link)) next.push(link);
      else { await rm(link, { force: true }); removed++; }
    }
    if (next.length === kept.length) break;
    kept = next;
  }
  return { files, dirs, links: kept.length, removed, bytes };
}

// ─── Extract ─────────────────────────────────────────────────────────────────────

/** Bun's error codes, as messages for people. */
function extractFailure(err: unknown, name: string): JobError {
  const e = err as NodeJS.ErrnoException;
  switch (e.code) {
    case "ERR_ZIP_MISSING_PASSWORD": return new PasswordError("required", name);
    case "ERR_ZIP_INVALID_PASSWORD": return new PasswordError("wrong", name);
    case "ENOSPC": return new JobError("The disk is full");
    default: return new JobError(`Could not extract ${name}: ${e.message ?? String(err)}`, { cause: err });
  }
}

/**
 * Extract `archive` into `destDir` and return where its contents went.
 *
 * With `mode` "folder" they go into a new folder named after the archive (`photos.zip` →
 * `photos`), or `photos (2)` when that is taken; an archive whose only top entry is a folder
 * of that same name gives that folder, so `project.zip` holding `project/` does not become
 * `project/project`. With "here" each top entry goes straight into `destDir`, as
 * `name (2)` beside anything of the same name. Nothing in `destDir` is ever replaced.
 *
 * With `root`, the archive must really lie inside it when it is opened, not only when the
 * route checked its path.
 */
export async function extractArchive(
  ctx: ArchiveReporter, archive: string, destDir: string, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS, root = "/",
  password: string | null = null, mode: ExtractMode = "folder",
): Promise<string> {
  const name = basename(archive);
  const kind = archiveKind(name);
  if (!kind) throw new JobError(`${name} is not an archive this extracts`);
  if (extractNeedsSevenZip(kind)) return extractWithSevenZip(ctx, archive, name, destDir, limits, root, password, mode);

  // Opened once: the index is read and the files extracted from this one open file, so the
  // bytes checked are the bytes extracted even if another file is renamed over the path. A
  // copy would also stop a rewrite in place, at the cost of the archive's size again in disk
  // and time; that case is left to the count after extraction instead.
  const handle = await openWithin(archive, canonicalOf(root), false);
  if (!handle) throw new JobError(`${name} is no longer there, or no longer inside the file manager's root`);
  try {
    return await extractOpened(ctx, Bun.file(handle.fd), name, kind, destDir, limits, password, mode);
  } finally {
    await handle.close();
  }
}

async function extractOpened(
  ctx: ArchiveReporter, file: Blob, name: string, kind: ArchiveKind, destDir: string, limits: ArchiveLimits,
  password: string | null, mode: ExtractMode,
): Promise<string> {
  ctx.step("Reading the archive's index");
  if (kind !== "zip" && file.size > limits.maxTarFileBytes) {
    throw new JobError(`${name} is larger than ${formatBytes(limits.maxTarFileBytes)}; tar archives are read into memory to extract, and that is the most this machine allows`);
  }
  const entries = kind === "zip"
    ? await listZip(file, name, limits)
    : await listTar(file, name, kind === "tar.gz", limits, () => ctx.throwIfCancelled());
  const { files, bytes, skipped } = checkEntries(name, entries, limits, kind === "zip" ? password : null);
  ctx.log(`${name}: ${plural(files, "file", "files")}, ${formatBytes(bytes)}`);
  if (skipped) ctx.log(`${plural(skipped, "hard link or special file", "hard links or special files")} will not be extracted`);

  const free = await diskSpace.free(destDir);
  if (bytes + FREE_SPACE_MARGIN > free) {
    throw new JobError(`Not enough free space: ${name} needs ${formatBytes(bytes)}, and ${formatBytes(free)} is free`);
  }
  ctx.throwIfCancelled();

  const ws = await makeWorkspace(destDir, ".anpan-extract-");
  // What the archive goes into, inside the workspace, made with a new folder's mode: when the
  // archive has no single folder at its top, this is the folder published.
  const work = join(ws.path, "out");
  try {
    await mkdir(work);
    ctx.step(`Extracting ${plural(files, "file", "files")}`);
    try {
      // The format is the one whose index was read and checked: left to itself, Bun guesses
      // from the contents, and would read a zip with a tarball in front of it as that tarball.
      // A tar.gz is still "tar" here; Bun takes off the gzip layer of either kind.
      // A zip's password goes to Bun, which tries it on the first encrypted entries before it
      // writes anything; a tarball has none.
      await new Bun.Archive(file, kind === "zip" ? { format: "zip", ...(password !== null ? { password } : {}) } : { format: "tar" }).extract(work);
    } catch (err) {
      throw extractFailure(err, name);
    }
    ctx.throwIfCancelled();
    return await publishExtracted(ctx, work, name, files, bytes, destDir, mode);
  } finally {
    await ws.dispose(line => ctx.log(line));
  }
}

/**
 * Hand over what was extracted into `work`: its single top folder under its own name, or
 * `work` itself under the archive's, once checked (see sanitizeExtracted) and found no larger
 * than the index said (`files`, `bytes`). Returns the published folder's path.
 */
async function publishExtracted(
  ctx: ArchiveReporter, work: string, name: string, files: number, bytes: number, destDir: string, mode: ExtractMode,
): Promise<string> {
  // In a folder, a single top folder of the archive's own name is that folder: decided before
  // the check, which must then judge links against that folder, since `app/up -> ..` stays
  // inside the staging folder but would lead out of `app` once it is moved into place.
  // Here, the top entries land side by side, as they are side by side in the workspace.
  const finalName = archiveStem(name);
  const top = await readdir(work);
  const single = mode === "folder" && top.length === 1 && top[0] === finalName ? join(work, top[0]) : null;
  const source = single && (await lstat(single)).isDirectory() ? single : work;

  ctx.step("Checking the extracted files");
  const result = await sanitizeExtracted(source);
  if (result.removed) ctx.log(`Removed ${plural(result.removed, "link or special file", "links or special files")} leading outside the folder`);
  // More files or bytes than the index listed can only come from an archive rewritten in
  // place while it was extracted. (Folders are not compared: a zip may imply folders it
  // does not list.)
  if (result.files > files || result.bytes > bytes) {
    throw new JobError(`${name} changed while it was extracted, and what came out breaks the limits; nothing was kept`);
  }
  // The commit point: a cancel that came before stops the job here, with nothing published;
  // from here on a cancel is refused, so the job never ends "cancelled" with its folder in
  // place. Whatever fails below leaves the files in the workspace, which is cleared.
  await ctx.commit();

  ctx.step("Moving into place");
  const counted = `${plural(result.files, "file", "files")} and ${plural(result.dirs, "folder", "folders")}`;
  if (mode === "folder") {
    const target = await publishDir(source, destDir, finalName, { log: line => ctx.log(line) });
    ctx.log(`Extracted ${counted} into ${basename(target)}`);
    return target;
  }
  // Each entry under a free name, decided for all of them first: a link to an entry that is
  // renamed ("a.txt" beside an "a.txt" already here) is pointed at the new name, never left
  // pointing at what was already in the folder. Then one entry at a time; not all-or-nothing:
  // a failure part way leaves the entries already moved, and says how many.
  const entries = await readdir(work);
  const isDir = new Map<string, boolean>();
  const isLink = new Set<string>();
  for (const entry of entries) {
    const info = await lstat(join(work, entry));
    isDir.set(entry, info.isDirectory());
    if (info.isSymbolicLink()) isLink.add(entry);
  }
  // Names compared as the destination's filesystem compares them: on a case-insensitive one
  // (macOS's default) an "A.txt" from the archive takes the place of the "a.txt" there.
  const fold = await nameFold(dirname(work));
  const names = freeNames(entries, isDir, new Set(await readdir(destDir)), fold);
  const renamed = new Map([...names].filter(([from, to]) => from !== to));
  if (renamed.size > 0) await relink(work, renamed);
  let moved = 0;
  try {
    for (const entry of entries) {
      const path = join(work, entry);
      const name = names.get(entry)!;
      const published = isDir.get(entry)
        ? await publishDir(path, destDir, name, { log: line => ctx.log(line) })
        : isLink.has(entry)
          ? await publishLink(path, destDir, name, extensionOf(name))
          : await publishFile(path, destDir, name, extensionOf(name), { log: line => ctx.log(line) });
      // Taken by something else since the names were decided: it went under the next free
      // name, which the archive's links to it do not know.
      if (basename(published) !== name) ctx.log(`${name} was taken meanwhile, so ${entry} went in as ${basename(published)}; links in the archive to it still say ${name}`);
      moved++;
    }
  } catch (err) {
    if (moved > 0) ctx.log(`Moved ${moved} of ${entries.length} entries before this failed`);
    throw err;
  }
  ctx.log(`Extracted ${counted} into ${basename(destDir) || destDir}`);
  return destDir;
}

/**
 * Count what `sources` hold (themselves, and everything in their folders, links not
 * followed), and throw once that is more than `max`: the count stops there.
 */
async function countEntriesUpTo(sources: readonly string[], max: number, check: () => void): Promise<void> {
  let count = 0;
  const stack = [...sources];
  while (stack.length) {
    const path = stack.pop()!;
    if (++count > max) throw new JobError(`More than the limit of ${max.toLocaleString("en")} files and folders`);
    const info = await lstat(path).catch(() => null);
    if (info?.isDirectory()) {
      check();
      for (const child of await readdir(path).catch(() => [] as string[])) stack.push(join(path, child));
    }
  }
}

/**
 * A workspace path as another process reaches it. `/proc/self/fd/<n>` names this process's
 * open folder; in 7-Zip, `self` would be 7-Zip, so it gets this process's number instead
 * (which a process of the same user may follow).
 */
function forChild(path: string): string {
  return path.startsWith("/proc/self/") ? `/proc/${process.pid}/${path.slice("/proc/self/".length)}` : path;
}

/**
 * The first entry that lies under one of the archive's own links (a link `a`, then `a/x`), or
 * null. Extracted, it would be written through that link, which may lead anywhere: such an
 * archive is refused before 7-Zip runs, whatever its version does with it.
 */
export function entryThroughLink(entries: readonly ArchiveEntry[]): string | null {
  // Compared without trailing slashes, so a link listed as "a/" is not found under itself.
  const links = new Set(entries.filter(e => e.type === "symlink").map(e => e.name.replace(/\/+$/, "")));
  if (links.size === 0) return null;
  // Each entry's own folders, looked up: linear in the names, however many links there are.
  for (const entry of entries) {
    const parts = entry.name.replace(/\/+$/, "").split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      if (links.has(parts.slice(0, depth).join("/"))) return entry.name;
    }
  }
  return null;
}

/** The 7-Zip binary, or a JobError that says it is needed and where to get it. */
async function needSevenZip(what: string): Promise<string> {
  const bin = await sevenZipBinary();
  if (!bin) throw new JobError(`7-Zip is needed to ${what}; ${(await sevenZipProblem()) ?? "it is not installed"} (see System Doctor)`);
  return bin;
}

/** The extension `name` is numbered before ("a.txt" → "a (2).txt"), or "" for none. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

/**
 * The name each of `entries` takes in a folder holding `taken`: its own when that is free,
 * else the first free "name (2)", "name (3)"… (before a file's extension), as publishDir and
 * publishFile would pick, and never one another entry keeps or takes. Names are compared
 * through `fold`, as the folder's filesystem compares them (see nameFold).
 */
export function freeNames(
  entries: readonly string[], isDir: ReadonlyMap<string, boolean>, taken: ReadonlySet<string>, fold: (name: string) => string = n => n,
): Map<string, string> {
  const used = new Set([...taken].map(fold));
  const names = new Map<string, string>();
  for (const entry of entries) if (!used.has(fold(entry))) { names.set(entry, entry); used.add(fold(entry)); }
  for (const entry of entries) {
    if (names.has(entry)) continue;
    const ext = isDir.get(entry) ? "" : extensionOf(entry);
    const stem = ext ? entry.slice(0, -ext.length) : entry;
    let n = 2;
    while (used.has(fold(`${stem} (${n})${ext}`))) n++;
    const name = `${stem} (${n})${ext}`;
    names.set(entry, name);
    used.add(fold(name));
  }
  return names;
}

/**
 * How the filesystem holding `dir` (a folder of this job's own) compares names: a file made
 * there under one spelling is looked up under another. Case-insensitive ones (macOS's
 * default, also normalization-insensitive) fold case and Unicode form; others compare exactly.
 */
async function nameFold(dir: string): Promise<(name: string) => string> {
  const probe = join(dir, "Case-Probe");
  await Bun.write(probe, "");
  try {
    const insensitive = await lstat(join(dir, "cASE-pROBE")).then(() => true, () => false);
    return insensitive ? name => name.normalize("NFC").toLowerCase() : name => name;
  } finally {
    await rm(probe, { force: true });
  }
}

/**
 * Point every relative link under `work` at what it reaches, by that entry's final name, as
 * the entries will lie once moved out (a link inside a renamed folder counted from that
 * folder's new name). What a link reaches is resolved for real, following the links on its
 * way ("d/../../b.txt" through `d -> sub/deep` reaches b.txt), not read off its text: a link
 * reaching a renamed entry by any way would otherwise lead to what is already in the folder.
 * Called only when an entry is renamed; every link left has been checked to resolve inside
 * `work` (see sanitizeExtracted).
 */
async function relink(work: string, renamed: ReadonlyMap<string, string>): Promise<void> {
  const final = (rel: string): string => {
    if (rel === "") return "";
    const [first = "", ...rest] = rel.split("/");
    return [renamed.get(first) ?? first, ...rest].join("/");
  };
  const realWork = await realpath(work);
  // Every link resolved first, all in the workspace as extracted, then all rewritten: a link
  // rewritten already names entries by their final names, which are not in the workspace, so
  // one resolved through it afterwards would no longer resolve, and be left as it was.
  const rewrites: Array<{ path: string; pointed: string }> = [];
  const stack = [""];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const child of await readdir(join(work, dir))) {
      const rel = dir ? `${dir}/${child}` : child;
      const info = await lstat(join(work, rel));
      if (info.isDirectory()) { stack.push(rel); continue; }
      if (!info.isSymbolicLink()) continue;
      const target = await readlink(join(work, rel));
      if (target.startsWith("/")) continue;
      const reached = await realpath(join(work, rel)).catch(() => null);
      if (reached === null || !isUnder(reached, realWork)) continue;
      const reachedRel = relative(realWork, reached).split(sep).join("/");
      const pointed = posix.relative(posix.join("/", final(dir)), posix.join("/", final(reachedRel))) || ".";
      if (pointed !== target) rewrites.push({ path: join(work, rel), pointed });
    }
  }
  for (const { path, pointed } of rewrites) {
    await rm(path);
    await symlink(pointed, path);
  }
}

/**
 * Give the link `staged` the name `name` in `dir`, or `name (2)` and so on, as a new link with
 * the same text; never replaces anything. Not publishFile: on macOS, link() follows a final
 * symlink and would link what it points to, or fail if that is gone.
 */
async function publishLink(staged: string, dir: string, name: string, ext: string): Promise<string> {
  const target = await readlink(staged);
  const path = await reserveUniquePath(dir, name, at => symlink(target, at), ext);
  await rm(staged, { force: true });
  return path;
}

/** A JobError unless the 7-Zip in use can decode RAR (see hasRarDecoder). */
async function needRarDecoder(): Promise<void> {
  if (!(await sevenZipRar())) throw new JobError(noRarDecoder());
}

/**
 * Extract a RAR or 7z archive through 7-Zip, held to the same rules as Bun's own formats:
 * its listing is checked before anything is written (names, entry count, bytes, free space),
 * and what comes out is checked again and published the same way (see publishExtracted).
 *
 * 7-Zip opens the archive by its path, so unlike Bun's formats the bytes listed are not
 * held to be the bytes extracted; an archive swapped meanwhile is caught by the count after
 * extraction, as one rewritten in place is for the others.
 */
async function extractWithSevenZip(
  ctx: ArchiveReporter, archive: string, name: string, destDir: string, limits: ArchiveLimits, root: string, password: string | null,
  mode: ExtractMode,
): Promise<string> {
  const bin = await needSevenZip(`extract ${name}`);
  if (archiveKind(name) === "rar") await needRarDecoder();
  // Where the archive really is, inside the root, as for Bun's formats.
  const handle = await openWithin(archive, canonicalOf(root), false);
  if (!handle) throw new JobError(`${name} is no longer there, or no longer inside the file manager's root`);
  await handle.close();

  ctx.step("Reading the archive's index");
  const { entries } = await listSevenZip(bin, archive, name, password, ctx.signal);
  const { files, bytes, skipped } = checkEntries(name, entries, limits, password);
  const through = entryThroughLink(entries);
  if (through) throw new JobError(`${name} was refused: ${through} would be written through a link in the same archive`);
  ctx.log(`${name}: ${plural(files, "file", "files")}, ${formatBytes(bytes)}`);
  if (skipped) ctx.log(`${plural(skipped, "special file", "special files")} will not be kept`);
  const free = await diskSpace.free(destDir);
  if (bytes + FREE_SPACE_MARGIN > free) {
    throw new JobError(`Not enough free space: ${name} needs ${formatBytes(bytes)}, and ${formatBytes(free)} is free`);
  }
  ctx.throwIfCancelled();

  const ws = await makeWorkspace(destDir, ".anpan-extract-");
  const work = join(ws.path, "out");
  try {
    await mkdir(work);
    ctx.step(`Extracting ${plural(files, "file", "files")}`);
    await extractSevenZip(bin, archive, name, forChild(work), password, ctx.signal);
    ctx.throwIfCancelled();
    return await publishExtracted(ctx, work, name, files, bytes, destDir, mode);
  } finally {
    await ws.dispose(line => ctx.log(line));
  }
}

/** What a look at an archive found before extracting it (see probeArchive). */
export interface ArchiveProbe {
  kind: ArchiveKind;
  /** Some of it (or all, index included) needs a password. */
  needsPassword: boolean;
  /** With a password given: whether it opens the archive. Null with none given. */
  passwordOk: boolean | null;
}

/**
 * Whether `archive` needs a password, and with one, whether it opens it: the dialog that asks
 * for it can then say "wrong password" at once, rather than after a job fails. Reads only the
 * index, and with a password the smallest encrypted file.
 */
export async function probeArchive(archive: string, root: string, limits: ArchiveLimits, password: string | null): Promise<ArchiveProbe> {
  const name = basename(archive);
  const kind = archiveKind(name);
  if (!kind) throw new JobError(`${name} is not an archive this extracts`);
  if (kind === "tar" || kind === "tar.gz") return { kind, needsPassword: false, passwordOk: null };

  if (extractNeedsSevenZip(kind)) {
    const bin = await needSevenZip(`open ${name}`);
    if (kind === "rar") await needRarDecoder();
    try {
      const { entries, encrypted } = await listSevenZip(bin, archive, name, password);
      if (password === null) return { kind, needsPassword: encrypted, passwordOk: null };
      // Listed with the password. Nothing in it encrypted: none was needed. Otherwise the
      // listing proved it if the index was encrypted, and one file must if not.
      if (!encrypted) return { kind, needsPassword: false, passwordOk: true };
      // Held to extraction's limits before anything is decrypted on the request's behalf.
      checkEntries(name, entries, limits, password);
      return { kind, needsPassword: true, passwordOk: await passwordOpens(bin, archive, entries, password) };
    } catch (err) {
      if (err instanceof PasswordError) return { kind, needsPassword: true, passwordOk: err.reason === "wrong" ? false : null };
      throw err;
    }
  }

  const handle = await openWithin(archive, canonicalOf(root), false);
  if (!handle) throw new JobError(`${name} is no longer there, or no longer inside the file manager's root`);
  try {
    const file = Bun.file(handle.fd);
    const entries = await listZip(file, name, limits);
    const encrypted = entries.filter(e => e.encrypted && e.type === "file");
    if (encrypted.length === 0) return { kind, needsPassword: false, passwordOk: password === null ? null : true };
    if (password === null) return { kind, needsPassword: true, passwordOk: null };
    // Held to extraction's limits before anything is decrypted on the request's behalf.
    checkEntries(name, entries, limits, password);
    // Bun decrypts only what it reads: reading the smallest encrypted file proves the password.
    const smallest = [...encrypted].sort((a, b) => a.size - b.size)[0]!;
    try {
      // files() takes a glob: the name is escaped to mean itself ("a[1].txt" would match
      // nothing, "!x" everything). Not read after all: not proven either way.
      const read = await new Bun.Archive(file, { format: "zip", password }).files(literalGlob(smallest.name));
      return { kind, needsPassword: true, passwordOk: read.has(smallest.name) ? true : null };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ERR_ZIP_INVALID_PASSWORD" || code === "ERR_ZIP_ENTRY_CORRUPT") return { kind, needsPassword: true, passwordOk: false };
      throw err;
    }
  } finally {
    await handle.close();
  }
}

/** `name` as a glob that matches only itself, for Bun.Archive's files(). */
export function literalGlob(name: string): string {
  return name.replace(/[\\*?[\]{}!(),]/g, c => `\\${c}`);
}

/** How archive jobs reach their workspace. Changed only by tests. */
export const workspaceOptions = {
  /**
   * On Linux, reach the workspace through /proc/self/fd (see makeWorkspace), and a root-owned
   * destination too (see file-worker/as-owner).
   */
  viaProc: true,
};

/** An archive job's workspace, held open until the job is done with it. */
interface Workspace {
  /** The path to work under, which reaches the workspace itself whatever happens to names. */
  path: string;
  /** Remove what is left at `out` in the workspace, then the workspace while its name holds it. */
  dispose(log: (line: string) => void): Promise<void>;
}

/**
 * Make the workspace for an archive job writing into `destDir`: a hidden folder in it, so the
 * result is on the same filesystem and can be renamed or linked into place. Open to this
 * process's user alone (mode 0700): a folder an archive makes may be writable by anyone, and
 * shut, no other user can reach in to swap a checked entry for a link before it is changed or
 * removed. On Linux it is reached through /proc/self/fd/<n>, which leads to the open folder
 * itself whatever its name holds now; elsewhere by its name.
 *
 * Who could rename it is settled before an archive job gets here (see file-worker/as-owner):
 * in another user's folder the job runs as that user, who could do anything a swap would do
 * anyway; root works in a folder of root's only through /proc, or where no one else can
 * change the folder or any above it. (This once fell back to a private folder of the
 * service's on the same disk, and refused without one; that existed only because root did
 * the work in every folder.)
 */
async function makeWorkspace(destDir: string, prefix: string): Promise<Workspace> {
  const name = `${prefix}${crypto.randomUUID().slice(0, 8)}`;
  const viaProc = workspaceOptions.viaProc && await stat("/proc/self/fd").then(() => true, () => false);
  return openWorkspace(join(destDir, name), viaProc);
}

/**
 * Make the folder `staging` and open it. The folder opened must be the one made: owned by
 * this process, shut to everyone else, and empty. Another user cannot make such a folder, so
 * a swap between the mkdir and the open is refused, and that folder is left alone.
 */
async function openWorkspace(staging: string, viaProc: boolean): Promise<Workspace> {
  await mkdir(staging, { mode: 0o700 });
  const handle = await open(staging, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => null);
  const refused = new JobError(`Could not set up a private folder to work in (${basename(staging)} is left in place)`);
  if (!handle) throw refused;
  let path = staging;
  let made: Stats;
  try {
    made = await handle.stat();
    const euid = process.geteuid?.();
    if ((euid !== undefined && made.uid !== euid) || (made.mode & 0o777) !== 0o700) throw refused;
    if (viaProc) {
      const pinned = `/proc/self/fd/${handle.fd}`;
      if (!sameFile(made, await stat(pinned).catch(() => null))) throw refused;
      path = pinned;
    }
    if ((await readdir(path)).length > 0) throw refused;
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
  return {
    path,
    async dispose(log) {
      try {
        // Through the workspace itself: whatever is still at `out` (all of it after a failure,
        // an emptied folder or a linked file after success, nothing after a rename) is ours.
        await rm(join(path, "out"), { recursive: true, force: true }).catch(() => {});
        // The workspace goes by name, with rmdir: only while the name still holds it, and only
        // if it is empty, so nothing in another folder put there can be lost.
        if (sameFile(made, await lstat(staging).catch(() => null))) {
          await rmdir(staging).catch(() => log(`Left ${basename(staging)} in place: it is not empty`));
        } else if (await lstat(staging).then(() => true, () => false)) {
          log(`Left ${basename(staging)} in place: it is no longer the folder this worked in`);
        }
      } finally {
        await handle.close().catch(() => {});
      }
    },
  };
}

/**
 * The names in the folder `path`, which must really be a folder under `top` (canonical), and
 * its mode; null when it is not, or no longer there. Read through the opened folder on Linux,
 * so a folder swapped for a link elsewhere after the check is not what gets listed.
 */
export async function listWithin(path: string, top: string): Promise<{ names: string[]; mode: number } | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (["ELOOP", "ENOENT", "ENOTDIR", "EMLINK"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
    throw err;
  }
  try {
    const real = await openedPath(handle, path);
    if (!real || !isUnder(real, top)) return null;
    const names = await readdir(process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : path);
    return { names, mode: (await handle.stat()).mode };
  } finally {
    await handle.close().catch(() => {});
  }
}

// ─── Compress ────────────────────────────────────────────────────────────────────

type ZipEntryValue = Blob | { data: string; mode: number };

/**
 * Compress `sources` into a new zip in `destDir` and return its path.
 *
 * Each source goes in under its own name. One source gives `<name>.zip`, several give
 * `Archive.zip`, and `name (2).zip` when that is taken; nothing is ever replaced. Symlinks
 * and special files are skipped, never followed.
 *
 * Every file is opened here (see the module comment) and Bun reads the open files, so one
 * descriptor per file is held until the zip is written. The selection is therefore walked
 * first without opening anything, and refused when it has more files than the process can
 * spare (see openFiles): running out midway would fail the job only after every other
 * request had been refused a socket or a file meanwhile. With `root`, each selected item must
 * still lie inside it when the job runs.
 */
export async function compressToZip(
  ctx: ArchiveReporter, sources: string[], destDir: string, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS, root = "/",
): Promise<string> {
  return compressArchive(ctx, sources, destDir, limits, root, "zip", null);
}

/** The file extension of each created format. */
const CREATE_EXT: Readonly<Record<CreateFormat, string>> = { "zip": ".zip", "tar": ".tar", "tar.gz": ".tar.gz", "7z": ".7z" };

/**
 * Compress `sources` into a new archive in `destDir`, in `format`, and return its path: named
 * after the item (`Archive.<ext>` for several), never replacing a file. A zip, tar or tar.gz
 * with no password is written by Bun from files this module opened itself (see the walk
 * below); a 7z, or any archive with a password, by 7-Zip (see compressWithSevenZip). Only a
 * zip or a 7z takes a password.
 */
export async function compressArchive(
  ctx: ArchiveReporter, sources: string[], destDir: string, limits: ArchiveLimits, root: string,
  format: CreateFormat, password: string | null,
): Promise<string> {
  if (sources.length === 0) throw new JobError("Nothing to compress");
  const names = sources.map(s => basename(s));
  if (new Set(names).size !== names.length) throw new JobError("Two of the items have the same name");
  if (password !== null && format !== "zip" && format !== "7z") throw new JobError("Only a zip or a 7z archive can have a password");
  if (createNeedsSevenZip(format, password)) return compressWithSevenZip(ctx, sources, names, destDir, limits, root, format === "7z" ? "7z" : "zip", password);

  ctx.step("Listing files");
  // A Map, turned into an object only at the end with Object.fromEntries, which defines
  // each key as its own property: assigning `__proto__` to a plain object would set its
  // prototype instead, and a file of that name would silently drop out of the zip.
  const input = new Map<string, ZipEntryValue>();
  const handles: FileHandle[] = [];
  let count = 0, bytes = 0, skipped = 0;
  const add = (key: string, value: ZipEntryValue) => {
    if (++count > limits.maxEntries) {
      throw new JobError(`More than the limit of ${limits.maxEntries.toLocaleString("en")} files and folders`);
    }
    input.set(key, value);
  };
  const canonicalRoot = canonicalOf(root);
  // The zip is written in a workspace no one else can reach or swap (see makeWorkspace), and
  // published from there; whatever is left of it is removed through the workspace itself.
  // Made only once every file is open: were it there during the walk, a selection holding
  // the destination folder would list the workspace, and could take it into the zip.
  let ws: Workspace | null = null;

  try {
    // First the walk, which opens nothing. Each file takes its place in `input` now, so the
    // zip keeps the walk's order (a Map keeps a key where it was first set), and is noted
    // with the top it must lie under, to be opened once the budget allows.
    const files: Array<{ key: string; path: string; top: string }> = [];
    for (const source of sources) {
      // The item as itself: its folder canonical, its own name not followed. Everything
      // read for it must really lie here.
      const top = join(await realpath(dirname(source)), basename(source));
      if (!isUnder(top, canonicalRoot)) throw new JobError(`${basename(source)} is no longer inside the file manager's root`);

      const stack: Array<{ path: string; key: string }> = [{ path: source, key: basename(source) }];
      while (stack.length) {
        const { path, key } = stack.pop()!;
        // Gone since its folder was read: left out, as if it had been deleted a moment sooner.
        const info = await lstat(path).catch((err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return null; throw err; });
        if (!info) continue;
        if (info.isSymbolicLink()) { skipped++; continue; }
        if (info.isDirectory()) {
          // Listed only as a folder that still lies under the item: one swapped for a link
          // elsewhere would show what is outside the root, even with no file of it read.
          const listed = await listWithin(path, top);
          if (!listed) throw new JobError(`${basename(source)} changed while it was being compressed; nothing was written`);
          add(`${key}/`, { data: "", mode: listed.mode & 0o777 });
          for (const child of listed.names) stack.push({ path: join(path, child), key: `${key}/${child}` });
        } else if (info.isFile()) {
          add(key, new Blob());
          files.push({ key, path, top });
          bytes += info.size;
        } else {
          skipped++;
        }
      }
      ctx.throwIfCancelled();
    }
    if (count === 0) throw new JobError("Nothing to compress: links and special files are not included");

    // Then the budget, before a single file is open: every one stays open until the zip is
    // written, and the server needs descriptors for everything else meanwhile.
    const spare = await openFiles.spare();
    if (files.length > spare) {
      throw new JobError(`Too many files to compress at once (${files.length.toLocaleString("en")}); this server can open about ${spare.toLocaleString("en")} at a time`);
    }

    // Then the opens, each checked to be a regular file that still lies where the walk saw it.
    for (const entry of files) {
      const handle = await openWithin(entry.path, entry.top, true);
      if (!handle) throw new JobError(`${entry.key} changed while it was being compressed; nothing was written`);
      handles.push(handle);
      input.set(entry.key, Bun.file(handle.fd));
      if (handles.length % 1000 === 0) ctx.throwIfCancelled();
    }
    // A cancel during the opens stops the job here, before a zip is written that only the
    // commit point would then throw away.
    ctx.throwIfCancelled();
    if (skipped) ctx.log(`Skipping ${plural(skipped, "symbolic link or special file", "symbolic links or special files")}`);

    const ext = CREATE_EXT[format];
    const zipName = sources.length === 1 ? `${names[0]}${ext}` : `Archive${ext}`;
    ws = await makeWorkspace(destDir, ".anpan-zip-");
    const staged = join(ws.path, "out");
    ctx.step(`Compressing ${plural(count, "item", "items")} (${formatBytes(bytes)}) into ${zipName}`);
    await Bun.Archive.write(staged, Object.fromEntries(input), format === "zip" ? { format: "zip" } : format === "tar.gz" ? { compress: "gzip" } : { format: "tar" });
    // Bun.Archive.write cannot be interrupted; a cancel during it takes effect here, the
    // commit point, after which a cancel is refused (see extractOpened).
    await ctx.commit();
    const out = await publishFile(staged, destDir, zipName, ext, { log: line => ctx.log(line) });
    ctx.log(`Wrote ${basename(out)} (${formatBytes(Bun.file(out).size)})`);
    return out;
  } catch (err) {
    if (err instanceof JobError) throw err;
    const e = err as NodeJS.ErrnoException;
    throw new JobError(e.code === "ENOSPC" ? "The disk is full" : `Could not write the zip: ${e.message ?? String(err)}`, { cause: err });
  } finally {
    await Promise.all(handles.map(h => h.close().catch(() => {})));
    await ws?.dispose(line => ctx.log(line));
  }
}

/**
 * Compress through 7-Zip: a 7z, or a zip with a password. 7-Zip reads the files itself, with
 * links stored as links and never followed (see archive-7z); each item must still lie inside
 * the root when it starts. Written in a workspace and published like the others.
 */
async function compressWithSevenZip(
  ctx: ArchiveReporter, sources: string[], names: string[], destDir: string, limits: ArchiveLimits, root: string,
  format: "7z" | "zip", password: string | null,
): Promise<string> {
  const bin = await needSevenZip(format === "7z" ? "create a 7z archive" : "create a zip with a password");
  const canonicalRoot = canonicalOf(root);
  const canonicalDest = await realpath(destDir);
  for (const source of sources) {
    const top = join(await realpath(dirname(source)), basename(source));
    if (!isUnder(top, canonicalRoot)) throw new JobError(`${basename(source)} is no longer inside the file manager's root`);
    if (!(await lstat(top).catch(() => null))) throw new JobError(`${basename(source)} no longer exists`);
    // 7-Zip walks the items itself: one holding the destination would take in the archive
    // being written, from its workspace there.
    if (isUnder(canonicalDest, top)) throw new JobError(`${basename(source)} holds the folder the archive goes into; choose another folder`);
  }
  // No more entries than an archive may have to be extracted here, as Bun's own formats.
  ctx.step("Listing files");
  await countEntriesUpTo(sources, limits.maxEntries, () => ctx.throwIfCancelled());
  const ext = CREATE_EXT[format];
  const outName = sources.length === 1 ? `${names[0]}${ext}` : `Archive${ext}`;
  const ws = await makeWorkspace(destDir, ".anpan-zip-");
  try {
    // In the workspace's `out`, which its disposal clears whatever happens: 7-Zip adds an
    // extension of its own to a name without one, so the staged name has it.
    const outDir = join(ws.path, "out");
    await mkdir(outDir, { mode: 0o700 });
    const staged = join(outDir, `archive${ext}`);
    ctx.step(`Compressing ${plural(sources.length, "item", "items")} into ${outName}${password !== null ? ", with a password" : ""}`);
    await createSevenZip(bin, sources, forChild(staged), format, password, ctx.signal);
    ctx.throwIfCancelled();
    await ctx.commit();
    const out = await publishFile(staged, destDir, outName, ext, { log: line => ctx.log(line) });
    ctx.log(`Wrote ${basename(out)} (${formatBytes(Bun.file(out).size)})`);
    return out;
  } finally {
    await ws.dispose(line => ctx.log(line));
  }
}
