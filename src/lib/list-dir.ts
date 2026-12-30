/**
 * Listing a folder for the file manager: one entry per name, with what stat says about it.
 *
 * The stats run a bounded number at a time rather than one after another. Measured on a
 * 3,447-file folder, one at a time took 37–58 ms and 32 at a time about 5 ms: each stat is a
 * round trip to the filesystem (or the network, on a mounted share), and they overlap well.
 * The bound keeps a huge folder from opening thousands of requests at once.
 */
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { userNameOf } from "./file-worker/identity";

/** One entry of a listing, as GET /api/files/list answers it. */
export interface FileEntry {
  name:     string;
  path:     string;
  isDir:    boolean;
  size:     number;
  modified: number;
  ext:      string;
  /** Permission bits as an octal string, e.g. "755". */
  mode:     string;
  uid:      number;
  gid:      number;
  /**
   * When it was made (ms), or null where the filesystem keeps no creation time (some network
   * and FUSE mounts): a missing value rather than a wrong one.
   */
  created:  number | null;
  /** The account name of `uid`, or null when the uid has none. */
  owner:    string | null;
}

/** How many stats run at once by default. */
export const LIST_CONCURRENCY = 32;

/**
 * `fn` applied to every item, at most `limit` running at once, the results in the items'
 * order whatever order they finish in. A rejection rejects the whole map, as Promise.all does;
 * callers that want to skip failures catch inside `fn`.
 */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    // Each worker takes the next unclaimed index until none is left. `next++` is not shared
    // between threads (there is one), so no two workers take the same index.
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!, i);
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker);
  await Promise.all(workers);
  return results;
}

/** The entry for `name` in `dirPath`, or null when it cannot be stat'd. */
async function entryFor(dirPath: string, name: string): Promise<Omit<FileEntry, "owner"> | null> {
  const full = join(dirPath, name);
  try {
    const s = await stat(full);
    const isDir = s.isDirectory();
    return {
      name,
      path:     full,
      isDir,
      size:     isDir ? 0 : s.size,
      modified: s.mtimeMs,
      ext:      isDir ? "" : extname(name).slice(1).toLowerCase(),
      mode:     (s.mode & 0o777).toString(8).padStart(3, "0"),
      uid:      s.uid,
      gid:      s.gid,
      created:  s.birthtimeMs > 0 ? s.birthtimeMs : null,
    };
  } catch {
    // Skipped: a broken symlink, a permission error, or a name gone since readdir.
    return null;
  }
}

/**
 * Every entry of `dirPath` that can be stat'd, in readdir's order. Throws only when the
 * folder itself cannot be read; an entry that cannot be stat'd is left out, as before.
 */
export async function listDir(dirPath: string, concurrency = LIST_CONCURRENCY): Promise<FileEntry[]> {
  const names = await readdir(dirPath);
  const stats = (await mapBounded(names, concurrency, name => entryFor(dirPath, name)))
    .filter((e): e is Omit<FileEntry, "owner"> => e !== null);
  // A folder usually has one or two owners: each is looked up once, not once per entry.
  const owners = new Map<number, string | null>();
  await Promise.all([...new Set(stats.map(e => e.uid))].map(async uid => { owners.set(uid, await ownerName(uid)); }));
  return stats.map(e => ({ ...e, owner: owners.get(e.uid) ?? null }));
}

/** How long an owner's name is kept before it is looked up again. */
const OWNER_TTL_MS = 10 * 60_000;
/** How long a listing waits for an owner's name: past it the owner shows as its uid. */
export const OWNER_LOOKUP_MS = 2_000;
const ownerNames = new Map<number, { name: string | null; at: number }>();

/**
 * The account name of `uid`, cached: a listing would otherwise start a process per owner
 * every time a folder opens. A rename of an account shows within ten minutes.
 */
export async function ownerName(
  uid: number,
  lookup: (uid: number) => Promise<string | null> = uid => userNameOf(uid, OWNER_LOOKUP_MS),
  waitMs = OWNER_LOOKUP_MS,
): Promise<string | null> {
  const hit = ownerNames.get(uid);
  if (hit && Date.now() - hit.at < OWNER_TTL_MS) return hit.name;
  // A name is only for showing: a lookup that hangs (a directory server that does not answer)
  // must not hold the listing. The lookup's own process is killed at the same deadline.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), waitMs); });
  const name = await Promise.race([lookup(uid).catch(() => null), late]);
  clearTimeout(timer);
  ownerNames.set(uid, { name, at: Date.now() });
  return name;
}

/** Forget the cached owner names (tests). */
export function clearOwnerNames(): void {
  ownerNames.clear();
}
