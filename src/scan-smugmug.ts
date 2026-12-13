// Walk the whole SmugMug account (folders -> albums -> images), read-only.
// Records filename, archived size + MD5, upload date, and folder path for every image.
// Usage: pnpm scan:smugmug [--out data/smugmug.jsonl]
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadCreds, get, getAll } from "./smugmug.ts";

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
let albums = 0;

async function walk(nodeUri: string, path: string) {
  const children = await getAll(creds!, `${nodeUri}!children`, "Node");
  for (const n of children) {
    const p = path ? `${path}/${n.Name}` : n.Name;
    if (n.Type === "Folder") await walk(n.Uri, p);
    else if (n.Type === "Album" && n.Uris?.Album?.Uri) {
      const imgs = await getAll(creds!, `${n.Uris.Album.Uri}!images`, "AlbumImage");
      for (const i of imgs)
        images.push({
          path: p,
          album: n.Name,
          name: i.FileName,
          size: i.ArchivedSize ?? null,
          md5: i.ArchivedMD5 ?? null,
          uploaded: i.Date ?? null,
          taken: i.DateTimeOriginal ?? null,
          key: i.ImageKey,
        });
      albums++;
      console.log(`  [${albums}] ${p}  (${imgs.length})`);
    }
  }
}

await walk(rootNode, "");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, images.map((i) => JSON.stringify(i)).join("\n") + "\n");
console.log(`Wrote ${images.length} images from ${albums} albums to ${out}`);
