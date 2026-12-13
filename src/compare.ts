// Compare local scan(s) against the SmugMug scan and write a report.
// Usage: pnpm compare [--sd data/sdcard.jsonl]
// Reads data/local.jsonl + data/smugmug.jsonl. Writes data/report.md and data/missing-*.txt
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { LocalFile } from "./scan-local.ts";
import type { RemoteImage } from "./scan-smugmug.ts";

const args = process.argv.slice(2);
const sdFile = args.includes("--sd") ? args[args.indexOf("--sd") + 1] : null;
const RAW_FOLDER = new RegExp(`^${(args.includes("--folder") ? args[args.indexOf("--folder") + 1] : "Raw Photos").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/|$)`, "i"); // --folder "<top-level SmugMug folder>"

const readJsonl = <T>(f: string): T[] =>
  readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

const local = readJsonl<LocalFile>("data/local.jsonl");
const remote = readJsonl<RemoteImage>("data/smugmug.jsonl");
const sd = sdFile && existsSync(sdFile) ? readJsonl<LocalFile>(sdFile) : null;

// --- indexes ---
const byMd5 = new Map<string, RemoteImage[]>();
const byNameSize = new Map<string, RemoteImage[]>();
const byName = new Map<string, RemoteImage[]>();
const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
for (const r of remote) {
  if (r.md5) push(byMd5, r.md5.toLowerCase(), r);
  if (r.size != null) push(byNameSize, `${r.name.toLowerCase()}|${r.size}`, r);
  push(byName, r.name.toLowerCase(), r);
}

type Match = "exact" | "name+size" | "name-only" | "missing";
function match(f: LocalFile): { kind: Match; hits: RemoteImage[] } {
  let h = byMd5.get(f.md5);
  if (h) return { kind: "exact", hits: h };
  h = byNameSize.get(`${f.name.toLowerCase()}|${f.size}`);
  if (h) return { kind: "name+size", hits: h };
  // Name-only: SmugMug copy may be an edited/exported version of the same shot. But camera AND
  // iPhone filenames are both IMG_xxxx and wrap at 9999, so a bare name match is meaningless in a
  // big account. Only accept it when SmugMug's capture date is within a day of the local shoot date.
  const day = shootDay(f);
  h = byName.get(f.name.toLowerCase())?.filter((r) => r.taken && Math.abs(Date.parse(r.taken.slice(0, 10)) - day) <= 86_400_000);
  if (h?.length) return { kind: "name-only", hits: h };
  return { kind: "missing", hits: [] };
}

// Shoot date: from a "YYYY-MM-DD" / "YYYY_MM_DD" folder in the path, else file modification time.
function shootDay(f: LocalFile): number {
  const m = f.path.match(/(?:^|\/)((?:19|20)\d\d)[-_](\d\d)[-_](\d\d)(?:\/|$)/);
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}`) : Date.parse(new Date(f.mtime).toISOString().slice(0, 10));
}

// "2023/2023-08-07/IMG.JPG" or "2022_08_09/IMG.JPG" -> "2023-08"
function yearMonth(p: string): string | null {
  const m = p.match(/(?:^|\/)((?:19|20)\d\d)[-_](\d\d)(?:[-_]\d\d)?(?:\/|$)/);
  return m ? `${m[1]}-${m[2]}` : null;
}

const lines: string[] = [];
const L = (s = "") => lines.push(s);

// ===== 1. When did Raw uploads stop? =====
const raw = remote.filter((r) => RAW_FOLDER.test(r.path));
L(`# SmugMug audit — ${new Date().toISOString().slice(0, 10)}`);
L();
L(`Local media files: ${local.length} (${new Set(local.map((f) => f.md5)).size} unique by content)`);
L(`SmugMug images: ${remote.length} total, ${raw.length} under the Raw folder`);
L();
L(`## 1. Raw folder timeline`);
const rawByAlbum = new Map<string, RemoteImage[]>();
for (const r of raw) push(rawByAlbum, r.path, r);
const albumRows = [...rawByAlbum.entries()]
  .map(([p, imgs]) => ({
    p,
    n: imgs.length,
    lastUp: imgs.map((i) => i.uploaded ?? "").sort().at(-1)?.slice(0, 10) ?? "?",
    lastTaken: imgs.map((i) => i.taken ?? "").sort().at(-1)?.slice(0, 10) || "?",
  }))
  .sort((a, b) => a.lastUp.localeCompare(b.lastUp));
const latest = albumRows.at(-1);
if (latest) L(`**Most recent Raw upload: ${latest.lastUp}** (album \`${latest.p}\`)`);
L();
L(`| Album | Images | Last uploaded | Latest photo taken |`);
L(`|---|---:|---|---|`);
for (const a of albumRows) L(`| ${a.p} | ${a.n} | ${a.lastUp} | ${a.lastTaken} |`);
L();

// ===== 2. Coverage of local files by month =====
const seen = new Set<string>();
const uniqLocal = local.filter((f) => (seen.has(f.md5) ? false : (seen.add(f.md5), true)));
const results = uniqLocal.map((f) => ({ f, ...match(f) }));
const inRaw = (hits: RemoteImage[]) => hits.some((h) => RAW_FOLDER.test(h.path));

L(`## 2. Local coverage by month (unique files)`);
L(`"In Raw" = in the Raw folder. "Elsewhere" = on SmugMug but not in Raw. "Name-only" = same filename on SmugMug but different bytes (probably an edited export, not the original).`);
L();
L(`| Month | Local | In Raw | Elsewhere | Name-only | **Missing** |`);
L(`|---|---:|---:|---:|---:|---:|`);
const months = new Map<string, { t: number; raw: number; else: number; name: number; miss: number }>();
for (const r of results) {
  const ym = yearMonth(r.f.path) ?? new Date(r.f.mtime).toISOString().slice(0, 7) + "*";
  const m = months.get(ym) ?? months.set(ym, { t: 0, raw: 0, else: 0, name: 0, miss: 0 }).get(ym)!;
  m.t++;
  if (r.kind === "missing") m.miss++;
  else if (r.kind === "name-only") m.name++;
  else if (inRaw(r.hits)) m.raw++;
  else m.else++;
}
for (const [ym, m] of [...months].sort()) L(`| ${ym} | ${m.t} | ${m.raw} | ${m.else} | ${m.name} | ${m.miss || ""} |`);
L(`\n\\* = month guessed from file modification time (no date in folder name)`);
L();

// ===== 3. Upload plan: missing files grouped by folder =====
const missing = results.filter((r) => r.kind === "missing");
const byFolder = new Map<string, LocalFile[]>();
for (const r of missing) push(byFolder, dirname(r.f.path), r.f);
const gb = (n: number) => (n / 1e9).toFixed(2) + " GB";
L(`## 3. Not on SmugMug anywhere: ${missing.length} files, ${gb(missing.reduce((s, r) => s + r.f.size, 0))}`);
L();
L(`| Folder | Files | Size |`);
L(`|---|---:|---:|`);
for (const [d, fs] of [...byFolder].sort()) L(`| ${d.replace(process.env.HOME!, "~")} | ${fs.length} | ${gb(fs.reduce((s, f) => s + f.size, 0))} |`);
writeFileSync("data/missing-from-smugmug.txt", missing.map((r) => r.f.path).join("\n") + "\n");
writeFileSync(
  "data/name-only-matches.txt",
  results.filter((r) => r.kind === "name-only").map((r) => `${r.f.path}\t-> ${r.hits.map((h) => h.path).join(", ")}`).join("\n") + "\n",
);
L();

// ===== 4. SmugMug-only (not on this Mac) — informational =====
const localMd5 = new Set(local.map((f) => f.md5));
const localName = new Set(local.map((f) => f.name.toLowerCase()));
const remoteOnly = remote.filter((r) => !(r.md5 && localMd5.has(r.md5.toLowerCase())) && !localName.has(r.name.toLowerCase()));
L(`## 4. On SmugMug but not on this Mac: ${remoteOnly.length} images`);
L(`Safe (SmugMug has them); listed in data/smugmug-only.txt in case you want local copies.`);
writeFileSync("data/smugmug-only.txt", remoteOnly.map((r) => `${r.path}/${r.name}`).join("\n") + "\n");
L();

// ===== 5. SD card safety check =====
if (sd) {
  const unsafe = sd.filter((f) => !localMd5.has(f.md5) && match(f).kind !== "exact" && match(f).kind !== "name+size");
  L(`## 5. SD card: ${sd.length} files, **${unsafe.length} exist nowhere else** (${gb(unsafe.reduce((s, f) => s + f.size, 0))})`);
  L(unsafe.length ? `Copy everything in data/sdcard-unsafe.txt off the card before wiping it.` : `Every file on the card is on this Mac or SmugMug, byte for byte. Safe to wipe.`);
  writeFileSync("data/sdcard-unsafe.txt", unsafe.map((f) => f.path).join("\n") + "\n");
}

writeFileSync("data/report.md", lines.join("\n") + "\n");
console.log(lines.slice(0, 8).join("\n"));
console.log(`\nFull report: data/report.md`);
