// Walk the whole SmugMug account (folders -> albums -> images), read-only.
// Records filename, archived size + MD5, upload date, and folder path for every image.
// Usage: pnpm scan:smugmug [--out data/smugmug.jsonl]
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadCreds, get, getAll } from "./smugmug.ts";
import { Bar, Spinner } from "./progress.ts";

const args = process.argv.slice(2);
const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : "data/smugmug.jsonl";

const creds = loadCreds();
if (!creds?.token) throw new Error("Not authorized yet. Run: pnpm auth");

export interface RemoteImage {
  path: string; // folder/album path, e.g. "Raw/2023/2023-08-07"
  album: string;
  name: string;
  size: number | null;
  md5: string | null;
  uploaded: string | null; // ISO upload date
  taken: string | null; // EXIF DateTimeOriginal if SmugMug has it
  key: string;
}

const me = await get(creds, "/api/v2!authuser");
const user = me.Response.User;
const rootNode: string = user.Uris.Node.Uri;
console.log(`Scanning SmugMug account ${user.NickName}...`);

const images: RemoteImage[] = [];

// Phase 1: map the folder tree to find every album (fast; folders only).
const albumList: { path: string; name: string; uri: string }[] = [];
const spin = new Spinner("Mapping folders");
async function walk(nodeUri: string, path: string) {
  const children = await getAll(creds!, `${nodeUri}!children`, "Node");
  for (const n of children) {
    const p = path ? `${path}/${n.Name}` : n.Name;
    if (n.Type === "Folder") {
      spin.update(`${albumList.length} albums found  ${p}`);
      await walk(n.Uri, p);
    } else if (n.Type === "Album" && n.Uris?.Album?.Uri) albumList.push({ path: p, name: n.Name, uri: n.Uris.Album.Uri });
  }
}
await walk(rootNode, "");
spin.stop(`Found ${albumList.length} albums.`);

// Phase 2: list images in each album, 3 albums at a time.
const bar = new Bar({ label: "Albums", total: albumList.length });
const queue = [...albumList];
async function worker() {
  for (let a; (a = queue.shift()); ) {
    const imgs = await getAll(creds!, `${a.uri}!images`, "AlbumImage");
    for (const i of imgs)
      images.push({
        path: a.path,
        album: a.name,
        name: i.FileName,
        size: i.ArchivedSize ?? null,
        md5: i.ArchivedMD5 ?? null,
        uploaded: i.Date ?? null,
        taken: i.DateTimeOriginal ?? null,
        key: i.ImageKey,
      });
    bar.tick(1, 0, `${images.length} images  ${a.path}`);
  }
}
await Promise.all(Array.from({ length: 3 }, worker));
bar.finish();
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, images.map((i) => JSON.stringify(i)).join("\n") + "\n");
console.log(`Wrote ${images.length} images from ${albumList.length} albums to ${out}`);
