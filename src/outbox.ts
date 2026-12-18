// Publish edited photos to SmugMug from a local "outbox" that mirrors your SmugMug folder tree.
// Faster than an editor's built-in publish dialog: it only talks to the albums you exported into.
//
//   pnpm outbox:sync            mirror SmugMug's "Family" tree as empty local folders (never deletes)
//   pnpm share                  DRY RUN: show what would upload, replace, or be created
//   pnpm share --go             upload; then move each sent file into <outbox>/.published/
//   pnpm share --go --create    also create albums for new local folders (privacy inherited from parent)
//   Options: --outbox <dir> (default ~/Pictures/SmugMug Outbox)   --root <SmugMug folder> (default Family)
//
// Rules: an exported file whose name already exists in the album is REPLACED in place (keeps link and
// comments); identical bytes are skipped. Folders can't hold photos on SmugMug, so files placed in a
// folder (not album) directory are reported, not uploaded.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, dirname, extname } from "node:path";
import { loadCreds, get, getAll, post, uploadFile, type Creds } from "./smugmug.ts";
import { Bar, fmtBytes } from "./progress.ts";

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const GO = args.includes("--go");
const CREATE = args.includes("--create");
const OUTBOX = opt("--outbox") ?? join(homedir(), "Pictures", "SmugMug Outbox");
const ROOT = opt("--root") ?? "Family";
const MARKER = ".smugmug.json";
const PUBLISHED = join(OUTBOX, ".published");
const LOG = "data/published.jsonl";
const PHOTO = /\.(jpe?g|png|gif|heic|heif)$/i;

interface Marker { type: "Folder" | "Album"; name: string; path: string; nodeUri: string; albumUri?: string; privacy: string; webUri: string; }

const creds = loadCreds();
if (!creds?.token) throw new Error("Not authorized. Run: pnpm auth --write");

const children = (uri: string) => getAll(creds, `${uri}!children`, "Node");
const safe = (name: string) => name.replace(/[/:]/g, "-");
const readMarker = (dir: string): Marker | null => (existsSync(join(dir, MARKER)) ? JSON.parse(readFileSync(join(dir, MARKER), "utf8")) : null);
const writeMarker = (dir: string, m: Marker) => writeFileSync(join(dir, MARKER), JSON.stringify(m, null, 2));
const toMarker = (n: any, path: string): Marker => ({
  type: n.Type, name: n.Name, path, nodeUri: n.Uri, albumUri: n.Uris?.Album?.Uri, privacy: n.Privacy, webUri: n.WebUri,
});

async function rootNode() {
  const me = await get(creds!, "/api/v2!authuser");
  const top = await children(me.Response.User.Uris.Node.Uri);
  const r = top.find((n: any) => n.Name === ROOT && n.Type === "Folder");
  if (!r) throw new Error(`No top-level SmugMug folder named "${ROOT}".`);
  return r;
}

// ---------- outbox:sync ----------
async function sync() {
  const root = await rootNode();
  const base = join(OUTBOX, safe(ROOT));
  let made = 0, seen = 0, calls = 1;
  const walk = async (node: any, dir: string, path: string) => {
    if (!existsSync(dir)) { mkdirSync(dir, { recursive: true }); made++; }
    writeMarker(dir, toMarker(node, path));
    seen++;
    if (node.Type !== "Folder") return;
    calls++;
    for (const kid of await children(node.Uri)) await walk(kid, join(dir, safe(kid.Name)), `${path}/${kid.Name}`);
  };
  await walk(root, base, ROOT);
  mkdirSync(PUBLISHED, { recursive: true });
  console.log(`Mirrored ${seen} SmugMug folders/albums under "${ROOT}" into ${base} (${made} new local folders, ${calls} API calls).`);
  console.log(`Export from ON1 into an album folder, then run: pnpm share`);
}

// ---------- share ----------
const md5 = (f: string) => new Promise<string>((res, rej) => {
  const h = createHash("md5");
  createReadStream(f).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
});

function listDirs(dir: string): string[] {
  const out = [dir];
  for (const e of readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory() && !e.name.startsWith(".")) out.push(...listDirs(join(dir, e.name)));
  return out;
}

interface Item { file: string; name: string; size: number; md5: string; action: "new" | "replace" | "same"; replaceUri?: string; }
interface Target { dir: string; rel: string; marker: Marker | null; items: Item[]; createChain?: { dir: string; name: string; type: "Folder" | "Album" }[]; parent?: Marker; }

async function share() {
  if (!existsSync(OUTBOX)) throw new Error(`No outbox at ${OUTBOX}. Run: pnpm outbox:sync`);
  const targets: Target[] = [];
  const problems: string[] = [];

  for (const dir of listDirs(OUTBOX)) {
    if (dir.startsWith(PUBLISHED)) continue;
    const files = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith("."));
    if (!files.length) continue;
    const rel = relative(OUTBOX, dir) || ".";
    for (const f of files.filter((e) => !PHOTO.test(e.name))) problems.push(`${rel}/${f.name}: not a photo type SmugMug accepts (jpg, png, gif, heic); skipped`);
    const photos = files.filter((e) => PHOTO.test(e.name));
    if (!photos.length) continue;
    const marker = readMarker(dir);
    if (marker?.type === "Folder") { problems.push(`${rel}: is a SmugMug folder, which can't hold photos. Move ${photos.length === 1 ? "this file" : `these ${photos.length} files`} into an album folder.`); continue; }
    const t: Target = { dir, rel, marker, items: photos.map((e) => ({ file: join(dir, e.name), name: e.name, size: statSync(join(dir, e.name)).size, md5: "", action: "new" })) };
    if (!marker) {
      // New album: climb to the nearest synced folder; everything in between becomes new folders.
      const chain: Target["createChain"] = [];
      let d = dir;
      for (; d.startsWith(OUTBOX) && d !== OUTBOX && !readMarker(d); d = dirname(d))
        chain.unshift({ dir: d, name: d.split("/").pop()!, type: chain.length ? "Folder" : "Album" });
      const parent = readMarker(d);
      if (!parent || parent.type !== "Folder") { problems.push(`${rel}: not inside a synced SmugMug folder. Run pnpm outbox:sync, or export into an existing album.`); continue; }
      t.createChain = chain; t.parent = parent;
    }
    targets.push(t);
  }

  // Compare against what's already in each existing album (one listing per album, not per account).
  for (const t of targets) {
    await Promise.all(t.items.map(async (i) => (i.md5 = await md5(i.file))));
    if (!t.marker?.albumUri) continue;
    const existing = await getAll(creds!, `${t.marker.albumUri}!images`, "AlbumImage");
    const byName = new Map<string, any[]>();
    for (const im of existing) byName.set(im.FileName.toLowerCase(), [...(byName.get(im.FileName.toLowerCase()) ?? []), im]);
    for (const i of t.items) {
      const hits = byName.get(i.name.toLowerCase()) ?? [];
      if (hits.some((h) => h.ArchivedMD5?.toLowerCase() === i.md5)) i.action = "same";
      else if (hits.length === 1) { i.action = "replace"; i.replaceUri = hits[0].Uris.Image.Uri; }
      else if (hits.length > 1) { i.action = "new"; problems.push(`${t.rel}/${i.name}: ${hits.length} photos with this name in the album, so it can't tell which to replace; will add as new`); }
    }
  }

  // Plan
  const all = targets.flatMap((t) => t.items);
  const send = all.filter((i) => i.action !== "same");
  console.log(`\n${GO ? "SHARE" : "DRY RUN"}: ${send.length} to send (${fmtBytes(send.reduce((s, i) => s + i.size, 0))}), ${all.length - send.length} already on SmugMug`);
  for (const t of targets) {
    const c = (a: string) => t.items.filter((i) => i.action === a).length;
    const tag = t.createChain ? `NEW ${t.createChain.map((x) => x.type.toLowerCase()).join(" > ")} (privacy ${t.parent!.privacy}, like its parent)` : "";
    console.log(`  ${t.rel.padEnd(50)} new ${String(c("new")).padStart(3)}  replace ${String(c("replace")).padStart(3)}  same ${String(c("same")).padStart(3)}  ${tag}`);
  }
  for (const p of problems) console.log(`  ! ${p}`);
  const blocked = targets.filter((t) => t.createChain && !CREATE);
  if (blocked.length) console.log(`\n${blocked.length} folder(s) don't exist on SmugMug yet. Check the names, then add --create to make them.`);
  if (!GO) { console.log(`\nNothing sent. Re-run with --go${blocked.length ? " (and --create)" : ""}.`); return; }
  if (creds!.access !== "Modify") throw new Error("Uploading needs write access. Run: pnpm auth --write");

  // Create missing folders/albums
  for (const t of targets) {
    if (!t.createChain) continue;
    if (!CREATE) { t.items = []; continue; }
    let parent = t.parent!;
    for (const step of t.createChain) {
      const kids = await children(parent.nodeUri);
      let node = kids.find((n: any) => n.Name === step.name && n.Type === step.type);
      if (!node) {
        const urlName = step.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^[a-z]/, (ch) => ch.toUpperCase());
        node = (await post(creds!, `${parent.nodeUri}!children`, { Type: step.type, Name: step.name, UrlName: urlName, Privacy: parent.privacy })).Response.Node;
        console.log(`  created ${step.type.toLowerCase()} ${parent.path}/${step.name} (${parent.privacy})`);
      }
      const m = toMarker(node, `${parent.path}/${step.name}`);
      writeMarker(step.dir, m);
      parent = m;
    }
    t.marker = parent;
  }

  // Upload, then move sent (and already-present) files out of the outbox
  const jobs = targets.flatMap((t) => t.items.map((i) => ({ t, i })));
  const sendBytes = jobs.filter((j) => j.i.action !== "same").reduce((s, j) => s + j.i.size, 0);
  const bar = new Bar({ label: "Sharing", total: jobs.length, totalBytes: sendBytes });
  const failed: string[] = [];
  const archive = (file: string) => {
    let dest = join(PUBLISHED, relative(OUTBOX, file));
    mkdirSync(dirname(dest), { recursive: true });
    if (existsSync(dest)) dest = dest.replace(extname(dest), `.${Date.now()}${extname(dest)}`);
    renameSync(file, dest);
  };
  const queue = [...jobs];
  const worker = async () => {
    for (let j; (j = queue.shift()); ) {
      try {
        let image: string | null = null;
        if (j.i.action !== "same") {
          const img = await uploadFile(creds!, { path: j.i.file, name: j.i.name, size: j.i.size, md5: j.i.md5, albumUri: j.t.marker!.albumUri!, replaceUri: j.i.replaceUri });
          image = img?.ImageUri ?? null;
          appendFileSync(LOG, JSON.stringify({ file: j.i.file, album: j.t.marker!.path, action: j.i.action, md5: j.i.md5, image, at: new Date().toISOString() }) + "\n");
        }
        archive(j.i.file);
      } catch (e: any) {
        failed.push(`${j.t.rel}/${j.i.name}: ${e.message}`);
        bar.log(`  FAILED ${j.t.rel}/${j.i.name}: ${e.message}`);
      }
      bar.tick(1, j.i.action === "same" ? 0 : j.i.size, `${j.t.rel}/${j.i.name}`);
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  bar.finish();
  console.log(`\nDone: ${jobs.length - failed.length} of ${jobs.length}.` + (failed.length ? ` ${failed.length} failed and stay in the outbox; re-run to retry.` : ""));
  for (const t of targets) if (t.marker?.webUri && t.items.length) console.log(`  ${t.marker.path}: ${t.marker.webUri}`);
}

if (cmd === "sync") await sync();
else if (cmd === "share") await share();
else console.log("Usage: pnpm outbox:sync | pnpm share [--go] [--create]");
