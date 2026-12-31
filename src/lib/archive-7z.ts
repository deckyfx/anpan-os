/**
 * Archives through 7-Zip, for what Bun.Archive does not do: reading RAR and 7z, and writing
 * an archive with a password (a 7z, or a zip with AES-256). Optional: without the `7z` binary
 * (`7zz` on macOS), these formats are not offered, and Bun's own zip, tar and tar.gz remain.
 *
 * A password never goes on a command line, where any user on the machine could read it in
 * the process list: 7-Zip asks for it on standard input when it needs it, and gets it there.
 *
 * Extraction lists the archive first (`7z l -slt`) and holds the listing to the same rules as
 * Bun's own formats (see checkEntries in archives.ts): names that would land outside the
 * folder, too many entries, too many bytes. Links are extracted as links (`-snl`), never
 * followed, and the extracted tree goes through the same check after (sanitizeExtracted).
 * Creating passes `-snl` too, so a link in a selection is stored as a link, never read
 * through: as root, following one could take in files outside the files root.
 */
import { commands } from "./commands";
import { JobError } from "./jobs";
import type { ArchiveEntry } from "./archives";

/** The archive formats 7-Zip extracts here, by file name. */
export type SevenZipKind = "7z" | "rar";

/** The formats an archive is created in through 7-Zip. */
export type SevenZipFormat = "7z" | "zip";

/**
 * The oldest 7-Zip used. Before 25.01 it could write a file through a symlink the same archive
 * had just created (a link `a -> /etc`, then a file `a/x`), and older builds (p7zip) list
 * names with newlines in them as they are, which would let a name pass for listing lines.
 */
/** A 7-Zip version: 26.00 is `{ major: 26, minor: 0 }`. */
export interface SevenZipVersion { major: number; minor: number }

export const MIN_SEVEN_ZIP: SevenZipVersion = { major: 25, minor: 1 };

/** The version in 7-Zip's banner ("7-Zip 26.00 (x64) : …", "7-Zip (z) 26.00", p7zip's "7-Zip [64] 16.02"), or null. */
export function sevenZipVersion(banner: string): SevenZipVersion | null {
  const m = banner.match(/7-Zip(?: \(\w\)| \[\d+\])? (\d+)\.(\d+)/);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/** Whether `v` is at least MIN_SEVEN_ZIP. */
export function sevenZipNewEnough(v: SevenZipVersion | null): boolean {
  return v !== null && (v.major > MIN_SEVEN_ZIP.major || (v.major === MIN_SEVEN_ZIP.major && v.minor >= MIN_SEVEN_ZIP.minor));
}

/**
 * Whether 7-Zip's `7z i` report lists a RAR decoder among its codecs. Debian and Ubuntu ship
 * 7-Zip without one (it is in the separate 7zip-rar package): such a 7-Zip still lists the Rar
 * formats and reads a RAR's index, then fails every file with "Unsupported Method".
 */
export function hasRarDecoder(info: string): boolean {
  const at = info.search(/^Codecs:/m);
  if (at === -1) return false;
  // " 0  ED     40305 Rar5": index, flags (D = decodes), codec id, name.
  return info.slice(at).split("\n").some(line => /^\s*\d+\s+\S*D\S*\s+[0-9A-Fa-f]+\s+Rar\d\s*$/.test(line));
}

/** What 7-Zip on this machine is, as far as this app goes. */
interface Found {
  /** The binary, or null when it is missing or not used (see `problem`). */
  bin: string | null;
  /** Why an installed 7-Zip is not used, or null. */
  problem: string | null;
  /** It can decode RAR. */
  rar: boolean;
}

/** What 7-Zip on this machine is. Asked once. */
let found: Promise<Found> | null = null;

/** Run 7-Zip with `args` alone and read what it prints, or null when it cannot be run. */
async function ask7z(bin: string, args: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", LC_ALL: "C" } });
    const [text] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return text;
  } catch {
    return null;
  }
}

async function findSevenZip(): Promise<Found> {
  const name = await commands.which("sevenzip");
  // The very file the lookup accepted, by its full path: run by name, the server's PATH, or
  // the file worker's shorter one, could find another 7-Zip or none.
  const bin = name === undefined ? null : name.includes("/") ? name : commands.locate("sevenzip");
  if (!bin) return { bin: null, problem: null, rar: false };
  const banner = await ask7z(bin, []);
  // Listed but not runnable: as if it were not there.
  if (banner === null) return { bin: null, problem: "7-Zip is installed but could not be run", rar: false };
  const version = sevenZipVersion(banner);
  if (!sevenZipNewEnough(version)) {
    const shown = (v: SevenZipVersion): string => `${v.major}.${String(v.minor).padStart(2, "0")}`;
    const have = version ? shown(version) : "an unknown version";
    return { bin: null, problem: `7-Zip ${shown(MIN_SEVEN_ZIP)} or newer is needed; this machine has ${have}`, rar: false };
  }
  return { bin, problem: null, rar: hasRarDecoder(await ask7z(bin, ["i"]) ?? "") };
}

/** The 7-Zip binary, or null when it is not installed or too old to trust (see MIN_SEVEN_ZIP). */
export async function sevenZipBinary(): Promise<string | null> {
  found ??= findSevenZip();
  return (await found).bin;
}

/** Why 7-Zip is not used although it is installed (too old), or null. */
export async function sevenZipProblem(): Promise<string | null> {
  found ??= findSevenZip();
  return (await found).problem;
}

/** Whether the 7-Zip in use can decode RAR. */
export async function sevenZipRar(): Promise<boolean> {
  found ??= findSevenZip();
  return (await found).rar;
}

/** Why RAR archives cannot be extracted here, with what to install. */
export function noRarDecoder(): string {
  return process.platform === "linux"
    ? "This machine's 7-Zip has no RAR decoder (Debian or Ubuntu: apt install 7zip-rar)"
    : "This machine's 7-Zip has no RAR decoder (install 7-Zip from 7-zip.org or Homebrew's sevenzip)";
}

/**
 * What the doctor should say about a 7-Zip that is installed but limited: too old to be used,
 * or unable to read RAR. Null when it is missing (the doctor says so already) or complete.
 */
export async function sevenZipCaveat(): Promise<string | null> {
  found ??= findSevenZip();
  const { bin, problem, rar } = await found;
  if (problem) return problem;
  return bin && !rar ? noRarDecoder() : null;
}

/** Forget what was found (tests, or 7-Zip installed meanwhile). */
export function forgetSevenZip(): void {
  found = null;
}

/** What one run of 7-Zip said. */
interface Run { code: number; stdout: string; stderr: string }

/**
 * Run 7-Zip with `args`, giving it `password` on standard input should it ask. With no
 * password its input is closed at once, so an archive that needs one fails at the prompt
 * rather than waiting. `cwd` is where relative names start.
 */
async function run7z(bin: string, args: string[], password: string | null, cwd?: string, lines = 1, signal?: AbortSignal): Promise<Run> {
  // 7-Zip reads the password as one line: one with a line break in it would protect the
  // archive with only its first line.
  if (password !== null && /[\r\n]/.test(password)) throw new JobError("A password cannot contain a line break");
  if (signal?.aborted) throw new JobError("Cancelled");
  const proc = Bun.spawn([bin, ...args], {
    cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    // Fixed messages: they are matched below, and a translation would not match.
    env: { PATH: process.env.PATH ?? "", LC_ALL: "C", LANG: "C" },
  });
  // A cancel stops 7-Zip itself, so a long run does not go on after its job, and the
  // workspace it writes into is cleared once it has exited.
  const stop = (): void => { proc.kill(); };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    try {
      // Creating asks twice (the password, then again to confirm); listing and extracting once.
      if (password !== null) proc.stdin.write(`${password}\n`.repeat(lines));
      await proc.stdin.end();
    } catch (err) {
      // 7-Zip may exit without reading it (an archive that needs none, an early failure);
      // what it printed says why.
      if ((err as NodeJS.ErrnoException).code !== "EPIPE") throw err;
    }
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (signal?.aborted) throw new JobError("Cancelled");
    return { code, stdout, stderr };
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/** The archive asked for a password it was not given, or the one given is wrong. */
export class PasswordError extends JobError {
  constructor(readonly reason: "required" | "wrong", name: string) {
    super(reason === "required" ? `${name} is password-protected` : `Wrong password for ${name}`);
  }
}

/**
 * What 7-Zip's output says about the password, or null when the failure is about something
 * else. Its prompt is printed whenever it asks, right or wrong; only with no password given
 * does a prompt mean one was needed.
 */
function passwordTrouble(text: string, given: boolean): "required" | "wrong" | null {
  if (/Wrong password|Cannot open encrypted archive|Data Error in encrypted file/i.test(text)) return given ? "wrong" : "required";
  if (!given && /Enter password/i.test(text)) return "required";
  return null;
}

/**
 * The entries of a `7z l -slt` listing: one block of `Key = value` lines per entry, after a
 * line of dashes. The first block before the dashes describes the archive itself.
 */
export function parseSlt(text: string): ArchiveEntry[] {
  const at = text.indexOf("\n----------\n");
  if (at === -1) return [];
  const entries: ArchiveEntry[] = [];
  for (const block of text.slice(at + 12).split(/\n\s*\n/)) {
    const fields = new Map<string, string>();
    for (const line of block.split("\n")) {
      const eq = line.indexOf(" = ");
      if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 3));
    }
    const name = fields.get("Path");
    if (name === undefined) continue;
    const attrs = fields.get("Attributes") ?? "";
    // The Unix mode follows the DOS letters ("A -rw-r--r--", "D drwxr-xr-x", "A lrwxrwxrwx").
    const mode = attrs.split(" ").find(part => /^[-dlcbps][rwxstST-]{9}$/.test(part)) ?? "";
    const isDir = fields.get("Folder") === "+" || mode.startsWith("d") || attrs.startsWith("D");
    const isLink = mode.startsWith("l") || (fields.get("Symbolic Link") ?? "") !== "";
    const type: ArchiveEntry["type"] = isDir ? "dir" : isLink ? "symlink" : mode !== "" && !mode.startsWith("-") ? "other" : "file";
    // A file's size, when 7-Zip knows it: an entry whose unpacked size is unknown (RAR5 may
    // say so) is listed with a blank `Size = `, which is not 0 bytes.
    const rawSize = (fields.get("Size") ?? "").trim();
    const known = /^\d+$/.test(rawSize);
    entries.push({
      name, size: type === "file" && known ? Number(rawSize) : 0, type, encrypted: fields.get("Encrypted") === "+",
      ...(type === "file" && !known ? { sizeUnknown: true } : {}),
    });
  }
  return entries;
}

/**
 * Every entry of `archive`, and whether it needs a password. An archive whose index itself is
 * encrypted (a 7z made with encrypted headers) cannot be listed without one: that is a
 * PasswordError, "required" with none given and "wrong" with the wrong one.
 */
export async function listSevenZip(
  bin: string, archive: string, name: string, password: string | null, signal?: AbortSignal,
): Promise<{ entries: ArchiveEntry[]; encrypted: boolean }> {
  const out = await run7z(bin, ["l", "-slt", "-bd", "-spd", "--", archive], password, undefined, 1, signal);
  if (out.code !== 0) {
    const trouble = passwordTrouble(`${out.stdout}\n${out.stderr}`, password !== null);
    if (trouble) throw new PasswordError(trouble, name);
    throw new JobError(`Could not read ${name}: ${(out.stderr.trim() || out.stdout.trim()).split("\n").at(-1) ?? `7-Zip exited with ${out.code}`}`);
  }
  const entries = parseSlt(out.stdout);
  return { entries, encrypted: entries.some(e => e.encrypted) };
}

/**
 * Whether `password` opens `archive`: tested on its smallest encrypted file, the quickest
 * proof. A listing alone does not tell, unless the index itself is encrypted. Null when no
 * file was tested after all: a name 7-Zip lists other than it is stored (one with a line
 * break, shown as `_`) matches nothing, and 7-Zip then succeeds having tested nothing.
 */
export async function passwordOpens(bin: string, archive: string, entries: ArchiveEntry[], password: string): Promise<boolean | null> {
  const smallest = entries.filter(e => e.encrypted && e.type === "file").sort((a, b) => a.size - b.size)[0];
  if (!smallest) return true;
  const out = await run7z(bin, ["t", "-bd", "-spd", "--", archive, smallest.name], password);
  if (out.code !== 0) return false;
  return /No files to process/i.test(`${out.stdout}\n${out.stderr}`) ? null : true;
}

/** Extract `archive` into the empty folder `out`, links as links. */
export async function extractSevenZip(
  bin: string, archive: string, name: string, out: string, password: string | null, signal?: AbortSignal,
): Promise<void> {
  const res = await run7z(bin, ["x", `-o${out}`, "-snl", "-y", "-bd", "-spd", "--", archive], password, undefined, 1, signal);
  if (res.code === 0) return;
  const text = `${res.stdout}\n${res.stderr}`;
  if (/No space left|Disk full/i.test(text)) throw new JobError("The disk is full");
  const trouble = passwordTrouble(text, password !== null);
  if (trouble) throw new PasswordError(trouble, name);
  // A method this 7-Zip lacks: RAR without the decoder, or a codec of a newer 7-Zip.
  if (/Unsupported Method/i.test(text)) {
    throw new JobError(`Could not extract ${name}: it is packed with a method this machine's 7-Zip cannot decode${/\.rar$/i.test(name) ? `. ${noRarDecoder()}` : ""}`);
  }
  throw new JobError(`Could not extract ${name}: ${(res.stderr.trim() || res.stdout.trim()).split("\n").at(-1) ?? `7-Zip exited with ${res.code}`}`);
}

/**
 * Write `sources` into a new archive at `out`, in `format`, with `password` when given (a 7z
 * then encrypts its index too, so even the names need the password; a zip uses AES-256).
 * Each source keeps its own name at the top of the archive. Links are stored as links.
 */
export async function createSevenZip(
  bin: string, sources: string[], out: string, format: SevenZipFormat, password: string | null, signal?: AbortSignal,
): Promise<void> {
  // -spd: names are names, never wildcards ("report?.txt" must not take in "report1.txt").
  const args = ["a", `-t${format}`, "-snl", "-bd", "-y", "-spd"];
  if (password !== null) {
    // "-p" with no value: 7-Zip asks for the password (twice) on standard input.
    args.push("-p", format === "7z" ? "-mhe=on" : "-mem=AES256");
  }
  const res = await run7z(bin, [...args, "--", out, ...sources], password, undefined, 2, signal);
  if (res.code !== 0) {
    const text = `${res.stdout}\n${res.stderr}`;
    if (/No space left|Disk full/i.test(text)) throw new JobError("The disk is full");
    throw new JobError(`Could not write the archive: ${(res.stderr.trim() || res.stdout.trim()).split("\n").at(-1) ?? `7-Zip exited with ${res.code}`}`);
  }
}
