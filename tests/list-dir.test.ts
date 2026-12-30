import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIST_CONCURRENCY, clearOwnerNames, listDir, mapBounded, ownerName } from "../src/lib/list-dir";

/**
 * The folder listing stats its entries several at a time. These check that doing so changes
 * nothing about the answer: the same entries, in readdir's order, with the ones that cannot
 * be stat'd (a broken link here) still left out.
 */
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "anpan-listdir-"));
  for (let i = 0; i < 150; i++) await Bun.write(join(dir, `file-${i}.TXT`), "x".repeat(i));
  mkdirSync(join(dir, "sub"));
  symlinkSync(join(dir, "missing-target"), join(dir, "broken-link"));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("listDir", () => {
  test("stats in parallel give the same listing as one at a time", async () => {
    const serial = await listDir(dir, 1);
    const parallel = await listDir(dir, LIST_CONCURRENCY);
    expect(parallel).toEqual(serial);
    expect(parallel).toHaveLength(151);
  });

  test("an entry that cannot be stat'd is skipped, the rest are described", async () => {
    const entries = await listDir(dir);
    expect(entries.some(e => e.name === "broken-link")).toBe(false);
    const sub = entries.find(e => e.name === "sub")!;
    expect(sub).toMatchObject({ isDir: true, size: 0, ext: "", path: join(dir, "sub") });
    const file = entries.find(e => e.name === "file-7.TXT")!;
    expect(file).toMatchObject({ isDir: false, size: 7, ext: "txt" });
    expect(file.mode).toMatch(/^[0-7]{3}$/);
  });

  test("each entry says when it was made and who owns it, by name", async () => {
    const entries = await listDir(dir);
    const file = entries.find(e => e.name === "file-7.TXT")!;
    // The creation time where the disk keeps one, or null: never a made-up value.
    if (file.created !== null) {
      expect(file.created).toBeGreaterThan(0);
      expect(file.created).toBeLessThanOrEqual(Date.now() + 1000);
    }
    expect(file.uid).toBe(process.getuid!());
    // This process's own user has an account, so it has a name.
    expect(typeof file.owner).toBe("string");
    expect(file.owner!.length).toBeGreaterThan(0);
  });

  test("a folder that cannot be read throws", async () => {
    await expect(listDir(join(dir, "nope"))).rejects.toThrow();
  });
});

describe("mapBounded", () => {
  test("keeps the items' order whatever order they finish in, and never runs more than the limit", async () => {
    let running = 0, most = 0;
    const out = await mapBounded([30, 5, 20, 1, 10, 0, 15], 3, async (ms, i) => {
      running++; most = Math.max(most, running);
      await Bun.sleep(ms);
      running--;
      return i * 2;
    });
    expect(out).toEqual([0, 2, 4, 6, 8, 10, 12]);
    expect(most).toBe(3);
  });

  test("an empty list answers at once", async () => {
    expect(await mapBounded([], 8, async () => 1)).toEqual([]);
  });
});

describe("ownerName", () => {
  test("a uid's name is looked up once and kept; a uid with no account is null, kept too", async () => {
    clearOwnerNames();
    const asked: number[] = [];
    const lookup = async (uid: number) => { asked.push(uid); return uid === 4242 ? null : `user${uid}`; };
    expect(await ownerName(1001, lookup)).toBe("user1001");
    expect(await ownerName(1001, lookup)).toBe("user1001");
    expect(await ownerName(4242, lookup)).toBeNull();
    expect(await ownerName(4242, lookup)).toBeNull();
    expect(asked).toEqual([1001, 4242]);
    clearOwnerNames();
  });

  test("a lookup that never answers is given up on, and the listing goes on without the name", async () => {
    clearOwnerNames();
    const started = Date.now();
    expect(await ownerName(8, () => new Promise<string | null>(() => {}), 30)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    clearOwnerNames();
  });

  test("a lookup that fails is a missing name, not a failed listing", async () => {
    clearOwnerNames();
    expect(await ownerName(7, async () => { throw new Error("id is not installed"); })).toBeNull();
    clearOwnerNames();
  });
});
