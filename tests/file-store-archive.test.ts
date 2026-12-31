import { test, expect, beforeAll, afterAll } from "bun:test";
import type { JobSummary } from "../src/public/app/stores/jobsStore";
import type { FileEntry } from "../src/public/app/pages/files/types";

/**
 * When a compress or extract ends, the store reloads the folder it wrote into if that folder
 * is on screen. A listing of that folder already on its way then -- a navigation into it, or a
 * refresh the user started -- read it before the job's output was there, and must not have the
 * last word. These drive the real store with the network replaced, holding such a listing in
 * flight across the job's end.
 */

/** What the fake server lists in each folder right now. */
const contents = new Map<string, FileEntry[]>();
/** Folders whose next listings (in turn) read the folder at once but answer only when their gate opens. */
const gates = new Map<string, Promise<void>[]>();
const listCount = new Map<string, number>();

let nextJob: JobSummary | null = null;
/** Whether the fake archive needs a password ("open sesame"), and what each extract was asked with. */
let locked = false;
/** When set, the next probe waits for it; and whether archive-support fails, with how often it was asked. */
let probeGate: Promise<void> | null = null;
let supportFails = false;
let supportAsks = 0;
const extractBodies: Record<string, unknown>[] = [];
const compressBodies: Record<string, unknown>[] = [];
const realFetch = globalThis.fetch;

const entry = (dir: string, name: string, isDir = false) =>
  ({ name, path: `${dir}/${name}`, isDir }) as FileEntry;

function newJob(id: string): JobSummary {
  return {
    id, kind: "extract", title: "Extract photos.zip", stack: null, status: "running",
    step: "", progress: null, startedAt: Date.now(), finishedAt: null, error: null, lines: 0,
  };
}

/** Requests the fake has yet to answer. */
let pending = 0;

beforeAll(() => {
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    pending++;
    try { return await answer(input, init); } finally { pending--; }
  }) as unknown as typeof fetch;
});

async function answer(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const req = input instanceof Request ? input : new Request(String(input), init);
  const url = new URL(req.url);
  if (url.pathname === "/api/files/compress") {
    compressBodies.push(await req.json() as Record<string, unknown>);
    return Response.json({ error: "7-Zip is needed for a 7z archive or a password" }, { status: 422 });
  }
  if (url.pathname === "/api/files/extract") {
    extractBodies.push(await req.json() as Record<string, unknown>);
    return Response.json({ job: nextJob }, { status: 202 });
  }
  if (url.pathname === "/api/files/archive-support") {
    supportAsks++;
    return supportFails ? Response.json({ error: "busy" }, { status: 503 }) : Response.json({ sevenZip: true, rar: false, problem: null });
  }
  if (url.pathname === "/api/files/archive-probe") {
    const { password } = await req.json() as { password?: string };
    if (probeGate) { const gate = probeGate; probeGate = null; await gate; }
    if (!locked) return Response.json({ kind: "zip", needsPassword: false, passwordOk: password === undefined ? null : true });
    return Response.json({ kind: "zip", needsPassword: true, passwordOk: password === undefined ? null : password === "open sesame" });
  }
  if (url.pathname === "/api/files/list") {
    const path = url.searchParams.get("path") ?? "/";
    listCount.set(path, (listCount.get(path) ?? 0) + 1);
    if (!contents.has(path)) return Response.json({ error: "No such folder" }, { status: 404 });
    const snapshot = [...(contents.get(path) ?? [])];   // the folder as it is when read
    const gate = gates.get(path)?.shift();
    if (gate) await gate;
    return Response.json(snapshot);
  }
  return Response.json({ error: "offline" }, { status: 401 });
}

afterAll(async () => {
  // Every listing set off here is answered before the fake goes, and the store, shared with
  // the files run after this one, is handed on as it started (the last test leaves a navError).
  for (let quiet = 0, end = Date.now() + 3000; quiet < 5 && Date.now() < end; await Bun.sleep(10)) {
    quiet = pending === 0 ? quiet + 1 : 0;
  }
  globalThis.fetch = realFetch;
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState(useFileStore.getInitialState(), true);
});

/** Poll until `cond` holds, or give up after `ms`. */
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (cond()) return true;
  return cond();
}

/** Hold the answer to the next listing of `path`; returns the function that lets it through. */
function holdNext(path: string): () => void {
  let open = () => {};
  gates.set(path, [...(gates.get(path) ?? []), new Promise<void>(r => { open = r; })]);
  return () => open();
}

async function stores() {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const { useJobsStore } = await import("../src/public/app/stores/jobsStore");
  return { useFileStore, useJobsStore, names: () => useFileStore.getState().entries.map(e => e.name) };
}

/** Start an extract into `dest`; returns the function that ends it, output and all. */
async function startExtract(id: string, dest: string): Promise<() => void> {
  const { useFileStore, useJobsStore } = await stores();
  const job = newJob(id);
  nextJob = job;
  await useFileStore.getState().extract(entry("/a", "photos.zip"), dest);
  return () => {
    contents.set(dest, [...(contents.get(dest) ?? []), entry(dest, `photos-${id}`, true)]);
    useJobsStore.getState().track({ ...job, status: "done", finishedAt: Date.now(), lines: 1 });
  };
}

test("a job that ends while its folder is being opened still shows its output", async () => {
  const { useFileStore, names } = await stores();
  contents.set("/b", [entry("/b", "old.txt")]);
  const finish = await startExtract("job-1", "/b");

  // The user opens /b; the listing reads it, then the job ends before the answer arrives.
  const release = holdNext("/b");
  const navigation = useFileStore.getState().navigateTo("/b");
  expect(await waitFor(() => listCount.get("/b") === 1, 1000)).toBe(true);
  finish();

  release();
  await navigation;
  expect(useFileStore.getState().currentPath).toBe("/b");
  expect(await waitFor(() => names().includes("photos-job-1"), 1000)).toBe(true);
});

test("a refresh that answers after the job's own refresh does not hide the output", async () => {
  const { useFileStore, names } = await stores();
  contents.set("/c", [entry("/c", "old.txt")]);
  await useFileStore.getState().navigateTo("/c");
  const finish = await startExtract("job-2", "/c");

  // The user refreshes /c and that listing reads the folder. The job then ends, and its own
  // refresh shows the output; only after that does the user's older listing answer.
  const before = listCount.get("/c") ?? 0;
  const release = holdNext("/c");
  const refresh = useFileStore.getState().loadDirContent("/c");
  expect(await waitFor(() => listCount.get("/c") === before + 1, 1000)).toBe(true);
  finish();
  expect(await waitFor(() => names().includes("photos-job-2"), 1000)).toBe(true);

  // The late answer must not replace the newer listing, not even for a moment.
  release();
  await refresh;
  expect(names()).toContain("photos-job-2");
});

test("a navigation that fails does not leave the folder on screen without a job's output", async () => {
  const { useFileStore, names } = await stores();
  contents.set("/d", [entry("/d", "old.txt")]);
  await useFileStore.getState().navigateTo("/d");
  const finish = await startExtract("job-3", "/d");

  // The job ends and its refresh of /d sets off, held; then the user tries to open a folder
  // that cannot be opened. That navigation drops the job's refresh, and fails.
  const before = listCount.get("/d") ?? 0;
  const release = holdNext("/d");
  finish();
  expect(await waitFor(() => listCount.get("/d") === before + 1, 1000)).toBe(true);
  const failed = await useFileStore.getState().loadDirContent("/missing", { navigation: true });
  expect(failed).toBe("failed");
  release();

  expect(useFileStore.getState().currentPath).toBe("/d");
  expect(await waitFor(() => names().includes("photos-job-3"), 1000)).toBe(true);
});

test("a listing read before a job ended, answering after it, is not kept in the cache", async () => {
  const { useFileStore } = await stores();
  const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
  contents.set("/e", [entry("/e", "old.txt")]);
  await useFileStore.getState().navigateTo("/e");
  const finish = await startExtract("job-4", "/e");

  // The user refreshes /e: that listing reads the folder before the job's output is there.
  const before = listCount.get("/e") ?? 0;
  const releaseOld = holdNext("/e");
  const refresh = useFileStore.getState().loadDirContent("/e");
  expect(await waitFor(() => listCount.get("/e") === before + 1, 1000)).toBe(true);
  // The job ends; its own refresh of /e is held too.
  const releaseJobs = holdNext("/e");
  finish();
  expect(await waitFor(() => listCount.get("/e") === before + 2, 1000)).toBe(true);

  // The old listing answers first: it is from before the job's output, and must not be kept.
  releaseOld();
  await refresh;
  expect(listingCache.get("/e")?.entries.some(e => e.name === "old.txt") && !listingCache.get("/e")?.entries.some(e => e.name === "photos-job-4")).not.toBe(true);
  releaseJobs();
  expect(await waitFor(() => listingCache.get("/e")?.entries.some(e => e.name === "photos-job-4") === true, 1000)).toBe(true);
});


test("an archive that needs a password opens the unlock dialog; a wrong one is said at once, the right one extracts", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const archive = entry("/arch", "secret.zip");
  useFileStore.setState({ currentPath: "/arch", archivePassword: null });
  locked = true;
  extractBodies.length = 0;
  nextJob = newJob("unlock-1");
  try {
    await useFileStore.getState().requestExtract(archive);
    // No job yet: the dialog asks first.
    expect(extractBodies).toEqual([]);
    expect(useFileStore.getState().archivePassword).toEqual({ entry: archive, dest: "/arch", mode: "folder" });
    expect(await useFileStore.getState().unlockArchive("guess")).toBe("Wrong password");
    expect(extractBodies).toEqual([]);
    expect(useFileStore.getState().archivePassword).not.toBeNull();
    expect(await useFileStore.getState().unlockArchive("open sesame")).toBeNull();
    expect(useFileStore.getState().archivePassword).toBeNull();
    expect(extractBodies).toEqual([{ path: "/arch/secret.zip", dest: "/arch", mode: "folder", password: "open sesame" }]);
  } finally {
    locked = false;
    useFileStore.setState({ archivePassword: null, archiveJob: null });
  }
});

test("an archive with no password extracts at once, with none sent", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ currentPath: "/arch", archivePassword: null });
  extractBodies.length = 0;
  nextJob = newJob("plain-1");
  await useFileStore.getState().requestExtract(entry("/arch", "plain.zip"), "/arch/out/");
  expect(useFileStore.getState().archivePassword).toBeNull();
  expect(extractBodies).toEqual([{ path: "/arch/plain.zip", dest: "/arch/out", mode: "folder" }]);
  useFileStore.setState({ archiveJob: null });
});

test("Extract here asks for the password, then still extracts here", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const archive = entry("/arch", "secret.zip");
  useFileStore.setState({ currentPath: "/arch", archivePassword: null });
  locked = true;
  extractBodies.length = 0;
  nextJob = newJob("here-1");
  try {
    await useFileStore.getState().requestExtract(archive, undefined, "here");
    expect(useFileStore.getState().archivePassword?.mode).toBe("here");
    expect(await useFileStore.getState().unlockArchive("open sesame")).toBeNull();
    expect(extractBodies).toEqual([{ path: "/arch/secret.zip", dest: "/arch", mode: "here", password: "open sesame" }]);
  } finally {
    locked = false;
    useFileStore.setState({ archivePassword: null, archiveJob: null });
  }
});

test("cancelling while the password is checked starts nothing, and leaves a newer prompt alone", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const first = entry("/arch", "first.zip");
  const second = entry("/arch", "second.zip");
  useFileStore.setState({ currentPath: "/arch", archivePassword: { entry: first, dest: "/arch", mode: "folder" } });
  locked = true;
  extractBodies.length = 0;
  let release!: () => void;
  probeGate = new Promise<void>(r => { release = r; });
  try {
    const checking = useFileStore.getState().unlockArchive("open sesame");
    // Cancelled, then another archive asks, while the first password is being checked.
    useFileStore.setState({ archivePassword: { entry: second, dest: "/arch", mode: "folder" } });
    release();
    expect(await checking).toBeNull();
    expect(extractBodies).toEqual([]);
    expect(useFileStore.getState().archivePassword?.entry).toBe(second);
  } finally {
    release();
    locked = false;
    useFileStore.setState({ archivePassword: null });
  }
});

test("a failed ask about 7-Zip is not kept as no 7-Zip: the next ask goes to the server again", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ archiveSupport: null });
  supportAsks = 0;
  supportFails = true;
  await useFileStore.getState().loadArchiveSupport();
  expect(useFileStore.getState().archiveSupport).toBeNull();
  supportFails = false;
  await useFileStore.getState().loadArchiveSupport();
  expect(useFileStore.getState().archiveSupport).toEqual({ sevenZip: true, rar: false });
  // Answered: kept, not asked again.
  await useFileStore.getState().loadArchiveSupport();
  expect(supportAsks).toBe(2);
});

test("a refused compress says why to its caller, into the folder it was asked for", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ currentPath: "/elsewhere" });
  compressBodies.length = 0;
  // The password dialog stays open on this answer, with what was chosen.
  expect(await useFileStore.getState().compress(["/arch/a.txt"], "7z", "pw", "/arch")).toContain("7-Zip is needed");
  expect(compressBodies).toEqual([{ paths: ["/arch/a.txt"], dest: "/arch", format: "7z", password: "pw" }]);
});
