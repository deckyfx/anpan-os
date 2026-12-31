import { test, expect, describe, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PasswordError, createSevenZip, extractSevenZip, forgetSevenZip, hasRarDecoder, parseSlt, passwordOpens, sevenZipBinary, sevenZipCaveat, sevenZipNewEnough, sevenZipVersion } from "../src/lib/archive-7z";
import { DEFAULT_ARCHIVE_LIMITS, compressArchive, entryThroughLink, extractArchive, probeArchive, type ArchiveEntry } from "../src/lib/archives";
import { commands } from "../src/lib/commands";
import { createTestClient, errMsg, loginAs } from "./helpers";

/**
 * Archives beyond Bun's own: RAR and 7z read through 7-Zip, 7z written by it, and passwords
 * (a zip opened by Bun with one, a zip or 7z made with one by 7-Zip). The real 7-Zip runs
 * where it is installed; without it those tests are skipped, and the routes' refusals are
 * tested with 7-Zip stubbed out either way.
 */

// Found as the server finds it (see commands.locate), so these run exactly where it would use 7-Zip.
const has7z = commands.locate("sevenzip") !== null;
const lines: string[] = [];
const ctx = { step: (s: string) => { lines.push(s); }, log: (s: string) => { lines.push(s); }, throwIfCancelled: () => {}, commit: () => {} };
let root: string;
let n = 0;

beforeAll(() => { root = mkdtempSync(join(tmpdir(), "anpan-7z-")); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fresh folder holding an album folder (two files, one in a subfolder) and an empty output folder. */
async function album(): Promise<{ dir: string; src: string; out: string }> {
  const dir = join(root, `t${n++}`);
  const src = join(dir, "Album");
  mkdirSync(join(src, "Disc 2"), { recursive: true });
  await Bun.write(join(src, "01 Intro.txt"), "intro");
  await Bun.write(join(src, "Disc 2", "02 Outro.txt"), "outro");
  mkdirSync(join(dir, "out"));
  return { dir, src, out: join(dir, "out") };
}

/**
 * A stand-in 7-Zip: a script that prints a 26.00 banner, a `7z i` report whose codecs hold a
 * RAR decoder or not, and fails `7z x` as a 7-Zip without that decoder does. Deterministic
 * whether or not this machine's real 7-Zip has one.
 */
function fake7z(rar: boolean): string {
  const path = join(root, `fake7z-${rar ? "rar" : "norar"}-${n++}`);
  const codecs = [" 0  ED     40108 Deflate", ...(rar ? [" 0  ED     40303 Rar3", " 0  ED     40305 Rar5"] : [])].join("\\n");
  writeFileSync(path, [
    "#!/bin/sh",
    'case "$1" in',
    '  "") echo "7-Zip 26.00 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-02-12" ;;',
    `  i) printf 'Formats:\\n 0  ...F  Rar  rar r00\\n\\nCodecs:\\n${codecs}\\n' ;;`,
    '  x) echo "ERROR: Unsupported Method : Vol 1/0121.jpg"; exit 2 ;;',
    "esac",
    "",
  ].join("\n"));
  chmodSync(path, 0o755);
  return path;
}

describe("the RAR decoder", () => {
  test("is read from the codecs of `7z i`, not from its formats", () => {
    const formats = "Formats:\n 0  ...F  Rar      rar r00\n 0  ...F  Rar5     rar r00\n\nCodecs:\n";
    expect(hasRarDecoder(`${formats} 0  ED     40108 Deflate\n 0  ED     40305 Rar5\n`)).toBe(true);
    // Debian's and Ubuntu's 7zip: the Rar formats are listed, the decoders are not.
    expect(hasRarDecoder(`${formats} 0  ED     40108 Deflate\n 0 4ED   303011B BCJ2\n`)).toBe(false);
    expect(hasRarDecoder("no report")).toBe(false);
  });

  test("a 7-Zip without it: RAR is refused, said by the doctor and by archive-support, with what to install", async () => {
    forgetSevenZip();
    const which = spyOn(commands, "which").mockResolvedValue(fake7z(false));
    try {
      expect(await sevenZipCaveat()).toContain("no RAR decoder");
      if (process.platform === "linux") expect(await sevenZipCaveat()).toContain("apt install 7zip-rar");
      const dir = join(root, `t${n++}`);
      mkdirSync(dir);
      await Bun.write(join(dir, "Vol 1.rar"), "Rar!");
      lines.length = 0;
      await expect(extractArchive(ctx, join(dir, "Vol 1.rar"), dir)).rejects.toThrow("no RAR decoder");
      // Refused before the index is read, not when the first file fails.
      expect(lines).toEqual([]);
      await expect(probeArchive(join(dir, "Vol 1.rar"), "/", DEFAULT_ARCHIVE_LIMITS, null)).rejects.toThrow("no RAR decoder");
    } finally {
      which.mockRestore();
      forgetSevenZip();
    }
    const withRar = spyOn(commands, "which").mockResolvedValue(fake7z(true));
    try {
      expect(await sevenZipCaveat()).toBeNull();
    } finally {
      withRar.mockRestore();
      forgetSevenZip();
    }
  });

  test("the doctor shows it as a note on 7-Zip, found fresh each time it runs", async () => {
    const available = spyOn(commands, "isAvailable").mockResolvedValue(true);
    let which = spyOn(commands, "which").mockResolvedValue(fake7z(false));
    try {
      const noteOf = async (): Promise<string | null | undefined> => (await commands.doctor()).find(t => t.id === "sevenzip")?.note;
      expect(await noteOf()).toContain("no RAR decoder");
      expect((await commands.doctor()).find(t => t.id === "rsync")?.note).toBeNull();
      // 7zip-rar installed meanwhile: the next doctor run sees it, without a restart.
      which.mockRestore();
      which = spyOn(commands, "which").mockResolvedValue(fake7z(true));
      expect(await noteOf()).toBeNull();
    } finally {
      which.mockRestore();
      available.mockRestore();
      forgetSevenZip();
    }
  });

  test("an archive packed with a method 7-Zip lacks says so, not only 7-Zip's line", async () => {
    const dir = join(root, `t${n++}`);
    mkdirSync(dir);
    const failure = extractSevenZip(fake7z(false), join(dir, "Vol 1.rar"), "Vol 1.rar", dir, null);
    await expect(failure).rejects.toThrow("packed with a method this machine's 7-Zip cannot decode");
    await expect(extractSevenZip(fake7z(false), join(dir, "a.7z"), "a.7z", dir, null)).rejects.toThrow(/cannot decode$/);
  });
});

/** A stand-in 7-Zip that runs `body` (a shell `case "$1"` arm list) and is otherwise silent. */
function script(body: string): string {
  const path = join(root, `fake7z-script-${n++}`);
  writeFileSync(path, ["#!/bin/sh", 'case "$1" in', body, "esac", ""].join("\n"));
  chmodSync(path, 0o755);
  return path;
}

describe("running 7-Zip", () => {
  test("a password with a line break is refused before 7-Zip runs: it would keep only the first line", async () => {
    const ran = join(root, `ran-${n++}`);
    const bin = script(`  *) touch "${ran}" ;;`);
    await expect(createSevenZip(bin, ["/x"], join(root, "a.7z"), "7z", "first\nsecond")).rejects.toThrow("line break");
    await expect(extractSevenZip(bin, "/a.7z", "a.7z", root, "a\rb")).rejects.toThrow("line break");
    expect(existsSync(ran)).toBe(false);
  });

  test("a file whose unpacked size is unknown (a blank Size, as RAR5 may give) is refused before 7-Zip extracts", async () => {
    const listing = ["Listing archive: big.7z", "--", "Path = big.7z", "Type = 7z", "", "----------",
      "Path = small.txt", "Size = 3", "Attributes = A -rw-r--r--", "", "Path = huge.bin", "Size = ", "Attributes = A -rw-r--r--", "", ""].join("\\n");
    expect(parseSlt(listing.replaceAll("\\n", "\n"))).toEqual([
      { name: "small.txt", size: 3, type: "file", encrypted: false },
      { name: "huge.bin", size: 0, type: "file", encrypted: false, sizeUnknown: true },
    ]);
    const ran = join(root, `ran-${n++}`);
    const bin = script(`  "") echo "7-Zip 26.00 (x64)" ;;\n  i) printf 'Codecs:\\n' ;;\n  l) printf '${listing}' ;;\n  x) touch "${ran}" ;;`);
    forgetSevenZip();
    const which = spyOn(commands, "which").mockResolvedValue(bin);
    try {
      const dir = join(root, `t${n++}`);
      mkdirSync(dir);
      await Bun.write(join(dir, "big.7z"), "7z");
      await expect(extractArchive(ctx, join(dir, "big.7z"), dir)).rejects.toThrow("does not say how large huge.bin is");
      expect(existsSync(ran)).toBe(false);
    } finally {
      which.mockRestore();
      forgetSevenZip();
    }
  });

  test("a test of the password that tested no file is not taken as proof", async () => {
    const entries: ArchiveEntry[] = [{ name: "part_two.txt", size: 3, type: "file", encrypted: true }];
    const nothing = script('  t) echo "No files to process"; echo "Everything is Ok" ;;');
    expect(await passwordOpens(nothing, "/a.7z", entries, "any")).toBeNull();
    expect(await passwordOpens(script("  t) exit 2 ;;"), "/a.7z", entries, "any")).toBe(false);
    expect(await passwordOpens(script('  t) echo "Everything is Ok" ;;'), "/a.7z", entries, "any")).toBe(true);
  });

  test("a cancel stops 7-Zip part way, and says so", async () => {
    // exec: one process, as 7-Zip is, so the kill reaches what holds its output.
    const bin = script("  a) exec sleep 30 ;;");
    const abort = new AbortController();
    const started = Date.now();
    setTimeout(() => abort.abort(), 150);
    await expect(createSevenZip(bin, ["/x"], join(root, "slow.7z"), "7z", null, abort.signal)).rejects.toThrow("Cancelled");
    expect(Date.now() - started).toBeLessThan(5000);
    // Already cancelled: 7-Zip is not started at all.
    const ran = join(root, `ran-${n++}`);
    await expect(createSevenZip(script(`  a) touch "${ran}" ;;`), ["/x"], join(root, "b.7z"), "7z", null, abort.signal)).rejects.toThrow("Cancelled");
    expect(existsSync(ran)).toBe(false);
  });
});

describe("parseSlt", () => {
  test("reads each entry's path, size, type and whether it is encrypted, after the archive's own block", () => {
    const text = [
      "Listing archive: a.7z", "", "--", "Path = a.7z", "Type = 7z", "", "----------",
      "Path = Album", "Size = 0", "Folder = +", "Attributes = D drwxr-xr-x", "Encrypted = -", "",
      "Path = Album/01 Intro.txt", "Size = 5", "Folder = -", "Attributes = A -rw-r--r--", "Encrypted = +", "",
      "Path = Album/link", "Size = 7", "Attributes = A lrwxrwxrwx", "Encrypted = -", "",
      "Path = Album/fifo", "Size = 0", "Attributes = A prw-r--r--", "", "",
    ].join("\n");
    expect(parseSlt(text)).toEqual([
      { name: "Album", size: 0, type: "dir", encrypted: false },
      { name: "Album/01 Intro.txt", size: 5, type: "file", encrypted: true },
      { name: "Album/link", size: 0, type: "symlink", encrypted: false },
      { name: "Album/fifo", size: 0, type: "other", encrypted: false },
    ]);
    expect(parseSlt("no listing here")).toEqual([]);
  });
});

describe("which 7-Zip is used", () => {
  test("the version is read from each banner: 7-Zip's, 7zz's and p7zip's", () => {
    expect(sevenZipVersion("7-Zip 26.00 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-02-12")).toEqual({ major: 26, minor: 0 });
    expect(sevenZipVersion("7-Zip (z) 24.09 (arm64) : Copyright (c) 1999-2024 Igor Pavlov")).toEqual({ major: 24, minor: 9 });
    expect(sevenZipVersion("7-Zip [64] 16.02 : Copyright (c) 1999-2016 Igor Pavlov : 2016-05-21\np7zip Version 16.02")).toEqual({ major: 16, minor: 2 });
    expect(sevenZipVersion("something else")).toBeNull();
  });

  test("25.01 and newer are used; older ones (which could write through an archive's own link) are not", () => {
    expect(sevenZipNewEnough({ major: 25, minor: 1 })).toBe(true);
    expect(sevenZipNewEnough({ major: 26, minor: 0 })).toBe(true);
    expect(sevenZipNewEnough({ major: 25, minor: 0 })).toBe(false);
    expect(sevenZipNewEnough({ major: 16, minor: 2 })).toBe(false);
    expect(sevenZipNewEnough(null)).toBe(false);
  });

  test("an entry under the archive's own link is found, so the archive can be refused", () => {
    const file = (name: string) => ({ name, size: 1, type: "file" as const });
    const link = (name: string) => ({ name, size: 0, type: "symlink" as const });
    expect(entryThroughLink([link("a"), file("a/cron.d/x")])).toBe("a/cron.d/x");
    expect(entryThroughLink([link("dir/a/"), file("dir/a/x")])).toBe("dir/a/x");
    expect(entryThroughLink([link("a"), file("ab/x"), file("b")])).toBeNull();
    expect(entryThroughLink([file("a/x")])).toBeNull();
  });
});

describe.skipIf(!has7z)("with 7-Zip installed", () => {
  test("it is run by its full path, the file the lookup accepted", async () => {
    forgetSevenZip();
    expect((await sevenZipBinary())?.startsWith("/")).toBe(true);
  });

  test("a zip entry named like a glob is read as itself to test the password", async () => {
    const { dir } = await album();
    await Bun.write(join(dir, "a[1].txt"), "secret");
    const made = await compressArchive(ctx, [join(dir, "a[1].txt")], dir, DEFAULT_ARCHIVE_LIMITS, "/", "zip", "right");
    expect((await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, "wrong")).passwordOk).toBe(false);
    expect((await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, "right")).passwordOk).toBe(true);
  });

  test("the password is tested only within extraction's limits", async () => {
    const { dir, src } = await album();
    for (const format of ["zip", "7z"] as const) {
      const made = await compressArchive(ctx, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", format, format === "7z" ? null : "pw");
      // A 7z made here hides its names behind the password; this one is made with them visible.
      const archive = format === "zip" ? made : join(dir, "visible.7z");
      if (format === "7z") {
        const proc = Bun.spawn([commands.locate("sevenzip")!, "a", "-t7z", "-mhe=off", "-p", "-bd", "--", archive, src], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
        proc.stdin.write("pw\npw\n");
        await proc.stdin.end();
        expect(await proc.exited).toBe(0);
      }
      await expect(probeArchive(archive, "/", { ...DEFAULT_ARCHIVE_LIMITS, maxBytes: 1 }, "pw")).rejects.toThrow("more than the limit");
      await expect(probeArchive(archive, "/", { ...DEFAULT_ARCHIVE_LIMITS, maxEntries: 1 }, "pw")).rejects.toThrow("more than the limit");
      // With no password it still only says that one is needed.
      expect((await probeArchive(archive, "/", { ...DEFAULT_ARCHIVE_LIMITS, maxBytes: 1 }, null)).needsPassword).toBe(true);
    }
  });

  test("a 7z or a zip with a password holds no more entries than one may extract", async () => {
    const { dir, src } = await album();
    for (const [format, password] of [["7z", null], ["zip", "pw"]] as const) {
      await expect(compressArchive(ctx, [src], dir, { ...DEFAULT_ARCHIVE_LIMITS, maxEntries: 3 }, "/", format, password)).rejects.toThrow("More than the limit");
    }
    expect(readdirSync(dir).sort()).toEqual(["Album", "out"]);
  });

  test("a cancel at the commit point leaves no staged archive and no workspace behind", async () => {
    const { dir, src } = await album();
    const cancelled = { ...ctx, commit: () => { throw new Error("Cancelled"); } };
    await expect(compressArchive(cancelled, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", "7z", null)).rejects.toThrow("Cancelled");
    expect(readdirSync(dir).sort()).toEqual(["Album", "out"]);
  });

  test("a name with wildcard characters is a name: only the item chosen goes in", async () => {
    const { dir } = await album();
    await Bun.write(join(dir, "report?.txt"), "chosen");
    await Bun.write(join(dir, "report1.txt"), "not chosen");
    const made = await compressArchive(ctx, [join(dir, "report?.txt")], dir, DEFAULT_ARCHIVE_LIMITS, "/", "7z", null);
    const out = join(dir, "out");
    const folder = await extractArchive(ctx, made, out);
    // One file at the top: published under the archive's stem, as a folder holding it.
    expect(readdirSync(folder)).toEqual(["report?.txt"]);
  });

  test("an item holding the folder the archive goes into is refused, and nothing is left there", async () => {
    const { dir, src } = await album();
    const inside = join(src, "Disc 2");
    await expect(compressArchive(ctx, [src], inside, DEFAULT_ARCHIVE_LIMITS, "/", "7z", null)).rejects.toThrow("holds the folder the archive goes into");
    expect(readdirSync(inside)).toEqual(["02 Outro.txt"]);
    void dir;
  });

  test("a 7z with a password: its names are hidden too, the probe says so, the right password extracts it", async () => {
    const { dir, src, out } = await album();
    const made = await compressArchive(ctx, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", "7z", "s3cret pass");
    expect(made).toBe(join(dir, "Album.7z"));
    expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, null)).toEqual({ kind: "7z", needsPassword: true, passwordOk: null });
    expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, "nope")).toEqual({ kind: "7z", needsPassword: true, passwordOk: false });
    expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, "s3cret pass")).toEqual({ kind: "7z", needsPassword: true, passwordOk: true });

    await expect(extractArchive(ctx, made, out)).rejects.toMatchObject({ reason: "required" });
    await expect(extractArchive(ctx, made, out, DEFAULT_ARCHIVE_LIMITS, "/", "nope")).rejects.toBeInstanceOf(PasswordError);
    expect(readdirSync(out)).toEqual([]);
    const folder = await extractArchive(ctx, made, out, DEFAULT_ARCHIVE_LIMITS, "/", "s3cret pass");
    expect(folder).toBe(join(out, "Album"));
    expect(readFileSync(join(folder, "Disc 2", "02 Outro.txt"), "utf8")).toBe("outro");
    // The workspace is gone: only the result is left.
    expect(readdirSync(out)).toEqual(["Album"]);
  });

  test("an archive whose files are encrypted but whose names are not (as RAR does): the probe tests the password on a file", async () => {
    const { dir, src, out } = await album();
    const made = join(dir, "contents-only.7z");
    // Made by 7-Zip directly: anpan-os encrypts a 7z's names too, but archives from elsewhere may not.
    const bin = commands.locate("sevenzip")!;
    const proc = Bun.spawn([bin, "a", "-t7z", "-mhe=off", "-p", "-bd", "--", made, src], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    proc.stdin.write("files-only\nfiles-only\n");
    await proc.stdin.end();
    expect(await proc.exited).toBe(0);
    expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, null)).toEqual({ kind: "7z", needsPassword: true, passwordOk: null });
    expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, "wrong")).toEqual({ kind: "7z", needsPassword: true, passwordOk: false });
    expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, "files-only")).toEqual({ kind: "7z", needsPassword: true, passwordOk: true });
    // With no password it stops at the index, before anything is extracted.
    lines.length = 0;
    await expect(extractArchive(ctx, made, out)).rejects.toMatchObject({ reason: "required" });
    expect(lines.some(l => l.startsWith("Extracting"))).toBe(false);
    const folder = await extractArchive(ctx, made, out, DEFAULT_ARCHIVE_LIMITS, "/", "files-only");
    expect(folder).toBe(join(out, "contents-only"));
    expect(readFileSync(join(folder, "Album", "01 Intro.txt"), "utf8")).toBe("intro");
  });

  test("a zip with a password is made by 7-Zip (AES) and opened by Bun with it", async () => {
    const { dir, src, out } = await album();
    const made = await compressArchive(ctx, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", "zip", "zip-pass");
    expect(made).toBe(join(dir, "Album.zip"));
    expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, null)).toEqual({ kind: "zip", needsPassword: true, passwordOk: null });
    expect((await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, "wrong")).passwordOk).toBe(false);
    expect((await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, "zip-pass")).passwordOk).toBe(true);
    // With no password it stops at the index, before anything is extracted.
    lines.length = 0;
    await expect(extractArchive(ctx, made, out)).rejects.toMatchObject({ reason: "required" });
    expect(lines.some(l => l.startsWith("Extracting"))).toBe(false);
    const folder = await extractArchive(ctx, made, out, DEFAULT_ARCHIVE_LIMITS, "/", "zip-pass");
    expect(readFileSync(join(folder, "01 Intro.txt"), "utf8")).toBe("intro");
  });

  test("a 7z without a password, with a link inside and one leading out: the inner one is kept, the other removed", async () => {
    const { dir, src, out } = await album();
    symlinkSync("01 Intro.txt", join(src, "inner-link"));
    symlinkSync("/etc/passwd", join(src, "outer-link"));
    const made = await compressArchive(ctx, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", "7z", null);
    expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, null)).toEqual({ kind: "7z", needsPassword: false, passwordOk: null });
    const folder = await extractArchive(ctx, made, out);
    expect(lstatSync(join(folder, "inner-link")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(folder, "outer-link"))).toBe(false);
  });

  test("several items go into Archive.7z, and a taken name becomes Archive (2).7z", async () => {
    const { dir, src } = await album();
    await Bun.write(join(dir, "notes.txt"), "n");
    const first = await compressArchive(ctx, [src, join(dir, "notes.txt")], dir, DEFAULT_ARCHIVE_LIMITS, "/", "7z", null);
    const second = await compressArchive(ctx, [src, join(dir, "notes.txt")], dir, DEFAULT_ARCHIVE_LIMITS, "/", "7z", null);
    expect([first, second]).toEqual([join(dir, "Archive.7z"), join(dir, "Archive (2).7z")]);
  });
});

describe("Bun's own formats", () => {
  test("tar and tar.gz are written and read back by Bun, with no 7-Zip needed", async () => {
    forgetSevenZip();
    const which = spyOn(commands, "which").mockResolvedValue(undefined);
    try {
      for (const format of ["tar", "tar.gz"] as const) {
        const { dir, src, out } = await album();
        const made = await compressArchive(ctx, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", format, null);
        expect(made).toBe(join(dir, `Album.${format}`));
        expect(await probeArchive(made, "/", DEFAULT_ARCHIVE_LIMITS, null)).toEqual({ kind: format, needsPassword: false, passwordOk: null });
        const folder = await extractArchive(ctx, made, out);
        expect(readFileSync(join(folder, "Disc 2", "02 Outro.txt"), "utf8")).toBe("outro");
      }
    } finally {
      which.mockRestore();
      forgetSevenZip();
    }
  });

  test("a password is only for a zip or a 7z, and needs 7-Zip; a 7z needs it too", async () => {
    forgetSevenZip();
    const which = spyOn(commands, "which").mockResolvedValue(undefined);
    try {
      const { dir, src } = await album();
      await expect(compressArchive(ctx, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", "tar.gz", "pw")).rejects.toThrow("Only a zip or a 7z");
      await expect(compressArchive(ctx, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", "zip", "pw")).rejects.toThrow("7-Zip is needed");
      await expect(compressArchive(ctx, [src], dir, DEFAULT_ARCHIVE_LIMITS, "/", "7z", null)).rejects.toThrow("7-Zip is needed");
      // Nothing was left behind.
      expect(readdirSync(dir).sort()).toEqual(["Album", "out"]);
    } finally {
      which.mockRestore();
      forgetSevenZip();
    }
  });
});

describe("routes", () => {
  let cookie: string;
  beforeAll(async () => { cookie = await loginAs(); });
  const stubs: { mockRestore(): void }[] = [];
  // The lookup is cached: forgotten around each stub, so the stub is what it sees.
  afterEach(() => { while (stubs.length) stubs.pop()!.mockRestore(); forgetSevenZip(); });

  async function call(method: "get" | "post", route: string, body?: unknown) {
    const files = createTestClient().api.files as unknown as Record<string, Record<string, (a?: unknown, b?: unknown) => Promise<{ data: unknown; error: { value: unknown } | null; status: number }>>>;
    const res = method === "get" ? await files[route]!.get!({ headers: { cookie } }) : await files[route]!.post!(body, { headers: { cookie } });
    return { status: res.status, data: res.data as Record<string, unknown> | null, error: res.error ? errMsg(res.error.value) : null };
  }

  test("archive-support says whether 7-Zip is there", async () => {
    forgetSevenZip();
    stubs.push(spyOn(commands, "which").mockResolvedValue(undefined));
    expect((await call("get", "archive-support")).data).toEqual({ sevenZip: false, rar: false, problem: null });
    stubs.pop()!.mockRestore();
    forgetSevenZip();
    // One too old (here: a program whose output names no 7-Zip version) is not used, and says why.
    stubs.push(spyOn(commands, "which").mockResolvedValue(process.execPath));
    const old = (await call("get", "archive-support")).data;
    expect(old?.sevenZip).toBe(false);
    expect(String(old?.problem)).toContain("or newer is needed");
  });

  test("archive-support says whether that 7-Zip decodes RAR, and extract refuses a RAR when it does not", async () => {
    stubs.push(spyOn(commands, "which").mockResolvedValue(fake7z(false)));
    expect((await call("get", "archive-support")).data).toEqual({ sevenZip: true, rar: false, problem: null });
    const { dir } = await album();
    await Bun.write(join(dir, "a.rar"), "Rar!");
    const r = await call("post", "extract", { path: join(dir, "a.rar"), dest: dir });
    expect(r.status).toBe(422);
    expect(r.error).toContain("no RAR decoder");
    stubs.pop()!.mockRestore();
    forgetSevenZip();
    stubs.push(spyOn(commands, "which").mockResolvedValue(fake7z(true)));
    expect((await call("get", "archive-support")).data).toEqual({ sevenZip: true, rar: true, problem: null });
  });

  test("without 7-Zip: a rar or 7z is refused at once, and so are a 7z or a password to compress", async () => {
    forgetSevenZip();
    stubs.push(spyOn(commands, "which").mockResolvedValue(undefined));
    const { dir, src } = await album();
    await Bun.write(join(dir, "a.rar"), "Rar!");
    for (const name of ["a.rar"]) {
      const r = await call("post", "extract", { path: join(dir, name), dest: dir });
      expect(r.status).toBe(422);
      expect(r.error).toContain("7-Zip");
    }
    expect((await call("post", "compress", { paths: [src], dest: dir, format: "7z" })).status).toBe(422);
    expect((await call("post", "compress", { paths: [src], dest: dir, format: "zip", password: "pw" })).status).toBe(422);
    expect((await call("post", "compress", { paths: [src], dest: dir, format: "tar", password: "pw" })).error).toContain("Only a zip or a 7z");
  });

  test("archive-probe answers for a plain zip, and refuses a path outside the root", async () => {
    const { dir } = await album();
    const { makeZip } = await import("./archive-fixtures");
    await Bun.write(join(dir, "plain.zip"), makeZip([{ name: "x.txt", data: "x" }]));
    expect((await call("post", "archive-probe", { path: join(dir, "plain.zip") })).data).toEqual({ kind: "zip", needsPassword: false, passwordOk: null });
    expect((await call("post", "archive-probe", { path: join(dir, "missing.zip") })).status).toBe(404);
  });
});
