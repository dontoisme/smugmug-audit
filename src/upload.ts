// Upload local photos that are missing from the SmugMug backup folder, into
// <folder>/<YYYY>/<YYYY_MM_DD> albums (created as needed). Never deletes or replaces anything.
//
// Usage:
//   pnpm upload                      # DRY RUN: show the plan, upload nothing
//   pnpm upload --go                 # actually upload
//   pnpm upload --go --limit 1       # upload a single file (good first test)
//   Options: --from 2023-05  --to 2024-12  --folder "Raw Photos"  --privacy Private|Unlisted|Public
//            --skip-elsewhere   (skip files already on SmugMug outside the backup folder)
//            --include-raw      (upload RAW files too; SmugMug only accepts them with the Source add-on)
//
// Reads data/local.jsonl and data/smugmug.jsonl (run the scans first). Successful uploads are
// appended to data/uploaded.jsonl so an interrupted run resumes where it stopped.
import { createReadStream, existsSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { loadCreds, get, getAll, post, signedHeader } from "./smugmug.ts";
import { Bar, fmtBytes } from "./progress.ts";
import type { LocalFile } from "./scan-local.ts";
import type { RemoteImage } from "./scan-smugmug.ts";

const args = process.argv.slice(2);
const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const GO = args.includes("--go");
const FOLDER = opt("--folder") ?? "Raw Photos";
const PRIVACY = opt("--privacy") ?? "Private";
const FROM = opt("--from") ?? "0000-00";
const TO = opt("--to") ?? "9999-99";
const LIMIT = opt("--limit") ? Number(opt("--limit")) : Infinity;
const SKIP_ELSEWHERE = args.includes("--skip-elsewhere");
const INCLUDE_RAW = args.includes("--include-raw");
const RAW_EXT = /\.(cr2|cr3|nef|nrw|arw|srf|sr2|dng|raf|orf|rw2|srw|pef|3fr|iiq|x3f)$/i;
const FAILURES = "data/upload-failures.jsonl";
const LOG = "data/uploaded.jsonl";
const UPLOAD_URL = "https://upload.smugmug.com/";
if (!["Private", "Unlisted", "Public"].includes(PRIVACY)) throw new Error("--privacy must be Private, Unlisted or Public");

const readJsonl = <T>(f: string): T[] =>
  existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

// ---------- 1. Work out what to upload ----------
const local = readJsonl<LocalFile>("data/local.jsonl");
const remote = readJsonl<RemoteImage>("data/smugmug.jsonl");
if (!local.length || !remote.length) throw new Error("Run pnpm scan:local and pnpm scan:smugmug first.");

const inFolder = (r: RemoteImage) => r.path.toLowerCase().startsWith(FOLDER.toLowerCase() + "/");
const backedUp = new Set(remote.filter(inFolder).map((r) => r.md5?.toLowerCase()).filter(Boolean));
const anywhere = new Set(remote.map((r) => r.md5?.toLowerCase()).filter(Boolean));
const done = new Set(readJsonl<{ md5: string }>(LOG).map((u) => u.md5));

// Only camera-import folders named by date: .../2023/2023-08-07/IMG.JPG or .../2023_08_07/IMG.JPG
const DATED = /\/((?:19|20)\d\d)[-_](\d\d)[-_](\d\d)\/[^/]+$/;
const canonical = (p: string) => /\/(\d{4})\/\1-\d\d-\d\d\/[^/]+$/.test(p);

interface Job { f: LocalFile; year: string; album: string; }
const byMd5 = new Map<string, Job>();
const skippedRaw: LocalFile[] = [];
for (const f of local) {
  const m = f.path.match(DATED);
  if (!m) continue;
  const [, y, mo, d] = m;
  if (`${y}-${mo}` < FROM || `${y}-${mo}` > TO) continue;
  if (backedUp.has(f.md5) || done.has(f.md5)) continue;
  if (SKIP_ELSEWHERE && anywhere.has(f.md5)) continue;
  if (!INCLUDE_RAW && RAW_EXT.test(f.name)) {
    if (!skippedRaw.some((r) => r.md5 === f.md5)) skippedRaw.push(f);
    continue;
  }
  const prev = byMd5.get(f.md5);
  // Same photo in two folders (e.g. 2023_08_07 and 2023/2023-08-07): upload once, prefer YYYY/YYYY-MM-DD.
  if (!prev || (!canonical(prev.f.path) && canonical(f.path)))
    byMd5.set(f.md5, { f, year: y, album: `${y}_${mo}_${d}` });
}
const jobs = [...byMd5.values()].sort((a, b) => a.f.path.localeCompare(b.f.path)).slice(0, LIMIT);
const totalBytes = jobs.reduce((s, j) => s + j.f.size, 0);

// ---------- 2. Show the plan ----------
const perAlbum = new Map<string, { n: number; bytes: number }>();
for (const j of jobs) {
  const k = `${FOLDER}/${j.year}/${j.album}`;
  const a = perAlbum.get(k) ?? perAlbum.set(k, { n: 0, bytes: 0 }).get(k)!;
  a.n++;
  a.bytes += j.f.size;
}
console.log(`\n${GO ? "UPLOAD" : "DRY RUN"}: ${jobs.length} files, ${fmtBytes(totalBytes)} into ${perAlbum.size} albums under "${FOLDER}"`);
if (done.size) console.log(`(${done.size} already uploaded in earlier runs are skipped)`);
if (skippedRaw.length)
  console.log(
    `(${skippedRaw.length} RAW files, ${fmtBytes(skippedRaw.reduce((s, f) => s + f.size, 0))}, skipped: SmugMug needs the Source add-on for RAW. ` +
      `Pass --include-raw if you have it. List: data/raw-not-uploaded.txt)`,
  );
writeFileSync("data/raw-not-uploaded.txt", skippedRaw.map((f) => f.path).join("\n") + (skippedRaw.length ? "\n" : ""));
for (const [k, a] of perAlbum) console.log(`  ${k.padEnd(36)} ${String(a.n).padStart(5)}  ${fmtBytes(a.bytes).padStart(8)}`);
if (!GO) {
  console.log(`\nNothing uploaded. New albums would be created as ${PRIVACY}. Re-run with --go to upload.`);
  process.exit(0);
}
if (!jobs.length) process.exit(0);

// ---------- 3. Find or create folders/albums ----------
const creds = loadCreds();
if (!creds?.token) throw new Error("Not authorized. Run: pnpm auth --write");
if (creds.access !== "Modify") throw new Error("Upload needs write access. Run: pnpm auth --write");

const me = await get(creds, "/api/v2!authuser");
const rootUri: string = me.Response.User.Uris.Node.Uri;
const children = async (uri: string) => getAll(creds, `${uri}!children`, "Node");
const urlName = (name: string) => {
  // SmugMug UrlName: letters, digits, hyphens; must start with an uppercase letter or digit.
  const u = name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return /^[a-z]/.test(u) ? u[0].toUpperCase() + u.slice(1) : u;
};
async function ensureChild(parentUri: string, name: string, type: "Folder" | "Album", url?: string): Promise<any> {
  const existing = (await children(parentUri)).find((n: any) => n.Name === name && n.Type === type);
  if (existing) return existing;
  const res = await post(creds!, `${parentUri}!children`, { Type: type, Name: name, UrlName: url ?? urlName(name), Privacy: PRIVACY });
  console.log(`  created ${type.toLowerCase()} ${name} (${PRIVACY})`);
  return res.Response.Node;
}

const backupNode = (await children(rootUri)).find((n: any) => n.Name === FOLDER && n.Type === "Folder");
if (!backupNode) throw new Error(`No top-level folder named "${FOLDER}" on SmugMug.`);
const albumUri = new Map<string, string>();
for (const year of [...new Set(jobs.map((j) => j.year))]) {
  const yNode = await ensureChild(backupNode.Uri, year, "Folder");
  for (const album of [...new Set(jobs.filter((j) => j.year === year).map((j) => j.album))]) {
    const aNode = await ensureChild(yNode.Uri, album, "Album", album.replace(/_/g, "")); // e.g. 20230409, like existing albums
    albumUri.set(album, aNode.Uris.Album.Uri);
  }
}

// ---------- 4. Upload ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function uploadOne(j: Job): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(UPLOAD_URL, {
        method: "POST",
        headers: {
          Authorization: signedHeader("POST", UPLOAD_URL, creds!, { key: creds!.token!, secret: creds!.tokenSecret! }),
          "Content-Length": String(j.f.size),
          "Content-MD5": j.f.md5, // SmugMug verifies the bytes it receives against this
          "X-Smug-AlbumUri": albumUri.get(j.album)!,
          "X-Smug-FileName": j.f.name,
          "X-Smug-ResponseType": "JSON",
          "X-Smug-Version": "v2",
        },
        body: Readable.toWeb(createReadStream(j.f.path)) as any,
        duplex: "half",
      } as RequestInit);
      const body: any = await res.json().catch(() => ({}));
      if (res.ok && body.stat === "ok") return body.Image;
      const msg = `${res.status} ${body.code ?? ""} ${body.message ?? ""}`.trim();
      if ((res.status === 429 || res.status >= 500) && attempt < 4) throw Object.assign(new Error(msg), { retry: true });
      throw new Error(msg);
    } catch (e: any) {
      const retriable = e.retry || e.cause?.code === "ECONNRESET" || e.name === "TypeError";
      if (!retriable || attempt >= 4) throw e;
      await sleep(3000 * 2 ** attempt);
    }
  }
}

const bar = new Bar({ label: "Uploading", total: jobs.length, totalBytes });
const failed: { path: string; error: string }[] = [];
const queue = [...jobs];
async function worker() {
  for (let j; (j = queue.shift()); ) {
    try {
      const img = await uploadOne(j);
      appendFileSync(LOG, JSON.stringify({ md5: j.f.md5, path: j.f.path, album: `${FOLDER}/${j.year}/${j.album}`, image: img?.ImageUri ?? null, at: new Date().toISOString() }) + "\n");
    } catch (e: any) {
      failed.push({ path: j.f.path, error: e.message });
      appendFileSync(FAILURES, JSON.stringify({ path: j.f.path, error: e.message, at: new Date().toISOString() }) + "\n");
      bar.log(`  FAILED ${j.f.path}: ${e.message}`);
    }
    bar.tick(1, j.f.size, `${j.album}/${j.f.name}`);
  }
}
await Promise.all(Array.from({ length: 3 }, worker));
bar.finish();

console.log(`\nUploaded ${jobs.length - failed.length} of ${jobs.length}.` + (failed.length ? ` ${failed.length} failed (see ${FAILURES}); re-run the same command to retry them.` : ""));
console.log(`Verify: pnpm scan:smugmug && pnpm compare  (uploads are confirmed by SmugMug's stored MD5)`);
