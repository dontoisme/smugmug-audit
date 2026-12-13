// Walk local folders, record every photo/video with size + MD5 (cached between runs).
// Usage: pnpm scan:local --out data/local.jsonl ~/Pictures [more roots...]
//        pnpm scan:local --out data/sdcard.jsonl /Volumes/SDCARD
import { createReadStream, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, extname, dirname } from "node:path";

const MEDIA = new Set(
  "jpg jpeg heic heif png tif tiff gif mov mp4 m4v avi mts cr2 cr3 nef arw dng raf orf rw2 srw pef"
    .split(" ")
    .map((e) => "." + e),
);
// App internals, not originals. Apple Photos library is skipped (scan its "originals" separately if wanted).
const SKIP_DIR = /(\.lrlibrary|\.photoslibrary|\.lrdata|\.lrcat-data|^Lightroom$|^\.|^node_modules$|\.Spotlight-V100|\.Trashes|\.fseventsd)/;

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
if (outIdx < 0 || !args[outIdx + 1]) throw new Error("--out <file> required");
const out = args[outIdx + 1];
const roots = args.filter((_, i) => i !== outIdx && i !== outIdx + 1);
if (!roots.length) throw new Error("give at least one root folder");

export interface LocalFile {
  path: string;
  name: string;
  size: number;
  mtime: number;
  md5: string;
}

// Cache: reuse md5 if path+size+mtime unchanged.
const cache = new Map<string, LocalFile>();
if (existsSync(out))
  for (const l of readFileSync(out, "utf8").split("\n").filter(Boolean)) {
    const f: LocalFile = JSON.parse(l);
    cache.set(f.path, f);
  }

const found: { path: string; size: number; mtime: number }[] = [];
async function walk(dir: string) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e: any) {
    console.warn(`  skip ${dir}: ${e.code}`);
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIR.test(e.name)) await walk(p);
    } else if (e.isFile() && !e.name.startsWith("._") && MEDIA.has(extname(e.name).toLowerCase())) {
      const s = await stat(p);
      found.push({ path: p, size: s.size, mtime: Math.floor(s.mtimeMs) });
    }
  }
}

const md5 = (p: string) =>
  new Promise<string>((res, rej) => {
    const h = createHash("md5");
    createReadStream(p).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });

for (const r of roots) await walk(r);
console.log(`Found ${found.length} media files. Hashing (cached where unchanged)...`);

const results: LocalFile[] = [];
let done = 0, hashedBytes = 0;
const t0 = Date.now();
const queue = [...found];
async function worker() {
  for (let f; (f = queue.shift()); ) {
    const c = cache.get(f.path);
    let sum: string;
    if (c && c.size === f.size && c.mtime === f.mtime) sum = c.md5;
    else {
      sum = await md5(f.path);
      hashedBytes += f.size;
    }
    results.push({ ...f, name: f.path.split("/").pop()!, md5: sum });
    if (++done % 1000 === 0) {
      const gb = (hashedBytes / 1e9).toFixed(1);
      console.log(`  ${done}/${found.length}  (${gb} GB hashed, ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));

results.sort((a, b) => a.path.localeCompare(b.path));
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, results.map((r) => JSON.stringify(r)).join("\n") + "\n");
console.log(`Wrote ${results.length} entries to ${out}`);
