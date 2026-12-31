import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { TEST_JWT, loginAs } from "./helpers";
import { applyMessage, fileOfLogLine, startProgress, summarize, type TransferMessage } from "../src/public/app/pages/files/transfer-progress";
import type { FileEntry } from "../src/public/app/pages/files/types";

/**
 * The copy and move progress: the routes say when each source starts, is done or fails, and
 * the dialog's state follows them, with the file being copied taken from rsync's or cp's log.
 */

describe("the dialog's state", () => {
  const entry = (path: string, isDir = false) => ({ path, name: path.slice(path.lastIndexOf("/") + 1), isDir, ext: isDir ? "" : "mp4" }) as FileEntry;

  test("every source starts waiting, described from the listing where it is there", () => {
    const p = startProgress("copy", ["/s/a.mp4", "/s/Folder", "/elsewhere/b.TXT"], "/d", [entry("/s/a.mp4"), entry("/s/Folder", true)]);
    expect(p.items.map(i => [i.name, i.isDir, i.ext, i.state])).toEqual([
      ["a.mp4", false, "mp4", "waiting"], ["Folder", true, "", "waiting"], ["b.TXT", false, "txt", "waiting"],
    ]);
    expect(summarize(p)).toMatchObject({ total: 3, done: 0, failed: 0, through: 0, waiting: 3, active: null });
  });

  test("a source goes active, then done; a failure takes the error that came before it", () => {
    const msgs: TransferMessage[] = [
      { item: "/s/a", state: "start" }, { log: "a/clip.mp4" }, { item: "/s/a", state: "done" },
      { error: "Source no longer exists, skipped: /s/b" }, { item: "/s/b", state: "failed" },
      { item: "/s/c", state: "start" },
    ];
    let p = startProgress("move", ["/s/a", "/s/b", "/s/c"], "/d", []);
    const seen: (string | null)[] = [];
    for (const m of msgs) { p = applyMessage(p, m); seen.push(p.current); }
    expect(p.items.map(i => i.state)).toEqual(["done", "failed", "active"]);
    expect(p.items[1]!.error).toBe("Source no longer exists, skipped: /s/b");
    expect(p.items[0]!.error).toBeUndefined();
    expect(p.pendingError).toBeNull();
    // The file in progress follows the log, and clears when the next source starts.
    expect(seen).toEqual([null, "a/clip.mp4", "a/clip.mp4", "a/clip.mp4", "a/clip.mp4", null]);
    // Through: done or failed; the active one is neither, nor waiting.
    expect(summarize(p)).toMatchObject({ total: 3, done: 1, failed: 1, through: 2, waiting: 0 });
    expect(summarize(p).active?.path).toBe("/s/c");
  });

  test("the file a log line names: rsync's paths, cp's and mv's source, and none for headings and totals", () => {
    expect(fileOfLogLine("Videos/clip.mp4")).toBe("Videos/clip.mp4");
    expect(fileOfLogLine("'/src/a b.txt' -> '/dst/a b.txt'")).toBe("a b.txt");
    expect(fileOfLogLine("renamed '/src/x' -> '/dst/x'")).toBe("x");
    for (const line of ["sending incremental file list", "sent 1,234 bytes  received 35 bytes", "total size is 99  speedup is 1.00", "Videos/", "", "   "]) {
      expect(fileOfLogLine(line)).toBeNull();
    }
  });
});

describe("the routes say when each source starts and ends", () => {
  const app = createApp(TEST_JWT);
  let cookie: string;
  let root: string;
  let n = 0;

  beforeAll(async () => {
    cookie = await loginAs();
    root = mkdtempSync(join(tmpdir(), "anpan-transfer-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** POST a copy or move and read every message of its stream. */
  async function run(route: "copy" | "move", sources: string[], destination: string) {
    const res = await app.handle(new Request(`http://localhost/api/files/${route}`, {
      method: "POST", body: JSON.stringify({ sources, destination }),
      headers: { cookie, "content-type": "application/json" },
    }));
    const text = await res.text();
    return text.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)) as TransferMessage & { ok?: boolean; end?: boolean });
  }
  /** Each item event as `<path>:<state>`, the path whole: the dialog matches items by it. */
  const states = (msgs: { item?: string; state?: string }[]) => msgs.filter(m => m.item).map(m => `${m.item}:${m.state}`);

  /** A fresh folder with a source folder holding a file and a folder, and an empty destination. */
  async function setup() {
    const dir = join(root, `t${n++}`);
    mkdirSync(join(dir, "src", "Folder"), { recursive: true });
    await Bun.write(join(dir, "src", "a.txt"), "a");
    await Bun.write(join(dir, "src", "Folder", "inner.txt"), "i");
    mkdirSync(join(dir, "dst"));
    return dir;
  }

  test("a copy: each source starts and is done; a missing one fails after its error; the end comes last", async () => {
    const dir = await setup();
    const msgs = await run("copy", [join(dir, "src/a.txt"), join(dir, "src/gone"), join(dir, "src/Folder")], join(dir, "dst"));
    const [a, missing, folder] = [join(dir, "src/a.txt"), join(dir, "src/gone"), join(dir, "src/Folder")];
    expect(states(msgs)).toEqual([`${a}:start`, `${a}:done`, `${missing}:failed`, `${folder}:start`, `${folder}:done`]);
    const gone = msgs.findIndex(m => m.item?.endsWith("/gone"));
    expect(msgs[gone - 1]?.error).toContain("Source no longer exists");
    expect(msgs.at(-1)?.end).toBe(true);
    expect(existsSync(join(dir, "dst", "Folder", "inner.txt"))).toBe(true);
  });

  test("a move on one disk: each source starts and is done, and leaves its folder", async () => {
    const dir = await setup();
    const msgs = await run("move", [join(dir, "src/a.txt"), join(dir, "src/Folder")], join(dir, "dst"));
    const [a, folder] = [join(dir, "src/a.txt"), join(dir, "src/Folder")];
    expect(states(msgs)).toEqual([`${a}:start`, `${a}:done`, `${folder}:start`, `${folder}:done`]);
    expect(msgs.some(m => m.ok)).toBe(true);
    expect(existsSync(join(dir, "src", "a.txt"))).toBe(false);
    expect(existsSync(join(dir, "dst", "a.txt"))).toBe(true);
  });
});
