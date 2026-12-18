# smugmug-audit

Find out which of your photos are **not** backed up to SmugMug — and whether it's safe to wipe that old SD card.

A small TypeScript CLI that compares your local photo folders (and memory cards) against your SmugMug account **by file content (MD5)**, not just filename. Scanning and comparing are read-only. An optional `upload` command fills the gaps; it never deletes or replaces anything.

## What it answers

1. **When did I stop uploading?** A per-album timeline of a chosen SmugMug folder (default: `Raw`), with last-upload dates.
2. **What's missing?** Month-by-month coverage of your local library: in the backup folder, elsewhere on SmugMug, or missing entirely — plus a folder-by-folder list of what to upload.
3. **Is this SD card safe to wipe?** Every file on the card that exists nowhere else, byte for byte.

## Why content hashes

SmugMug stores an MD5 of every original you upload (`ArchivedMD5`). Hashing your local files and comparing checksums catches things filename matching misses:

- duplicate folders with the same files (counted once)
- camera filename wraparound (`IMG_0001.JPG` exists once every 10,000 shots)
- edited exports vs. untouched originals — reported separately as *name-only* matches (same filename **and** same capture date per SmugMug's EXIF), so you know the original isn't actually backed up. Filename alone is useless: cameras and iPhones both write `IMG_xxxx`.

## Requirements

- Node.js 20+
- pnpm (or npm)
- A SmugMug account and a free [SmugMug API key](https://api.smugmug.com/api/developer/apply) (choose type *Application*, use *Non-Commercial*)

## Setup

```sh
git clone https://github.com/dontoisme/smugmug-audit.git
cd smugmug-audit
pnpm install
pnpm auth        # paste API key + secret, approve in browser, paste the 6-digit code
```

`pnpm auth` requests **read-only** access; `pnpm auth --write` adds upload access for `pnpm upload`. Credentials are stored at `~/.config/smugmug-audit/credentials.json` with `600` permissions — outside the repo, never committed.

## Usage

```sh
# 1. Hash your local library (cached: re-runs only hash new/changed files)
pnpm scan:local --out data/local.jsonl ~/Pictures

# 2. List every album and image in your SmugMug account
pnpm scan:smugmug

# 3. (optional) Hash a memory card
pnpm scan:local --out data/sdcard.jsonl /Volumes/EOS_DIGITAL

# 4. Compare
pnpm compare --sd data/sdcard.jsonl

# 5. (optional) Upload what's missing from the backup folder
pnpm auth --write              # one-time: grant upload access
pnpm upload                    # dry run: shows every album and file count, uploads nothing
pnpm upload --go --limit 1     # upload one file as a test
pnpm upload --go               # upload the rest (resumable; re-run to retry failures)
```

`upload` only takes files from date-named folders (`2023/2023-08-07/` or `2023_08_07/`), uploads each photo once even if it's in two folders, and puts it in `<folder>/<YYYY>/<YYYY_MM_DD>` albums, creating them as **Private** unless you pass `--privacy`. Each upload sends the file's MD5 so SmugMug rejects corrupted transfers. It never deletes or replaces anything. Filter with `--from 2023-05 --to 2024-12`, or `--skip-elsewhere` to skip photos already on SmugMug outside the backup folder.

RAW files (CR2, NEF, ARW, DNG, …) are skipped by default because SmugMug only accepts them with its paid **Source** add-on; they are listed in `data/raw-not-uploaded.txt`. Pass `--include-raw` if your account has Source. Failed uploads are logged to `data/upload-failures.jsonl`.

## Sharing edited photos (outbox)

Photo editors' built-in SmugMug publish (ON1, Lightroom) list every album in the account before each publish. The outbox skips that: mirror your sharing tree once, export into the matching local folder, then send only what's there.

```sh
pnpm outbox:sync                 # mirror the "Family" folder tree into ~/Pictures/SmugMug Outbox (--root to pick another)
# export photos from your editor into an album folder in the outbox
pnpm share                       # dry run: new / replace / unchanged per album
pnpm share --go                  # send; sent files move to <outbox>/.published/
pnpm share --go --create         # also create albums for folders you added (privacy copied from the parent folder)
```

- A photo whose filename is already in the album is **replaced in place** (keeps its link and comments); identical bytes are skipped.
- Folders you add by hand become new albums (and folders above them) only with `--create`, so a typo never creates an album silently.
- Files dropped in a SmugMug *folder* (not an album) are reported, not uploaded. Re-run `outbox:sync` after reorganising on SmugMug; it never deletes local folders.
- Sends are logged to `data/published.jsonl`.

Output lands in `data/` (gitignored):

| File | Contents |
|---|---|
| `report.md` | Timeline, monthly coverage table, upload plan, SD card verdict |
| `missing-from-smugmug.txt` | Local files not on SmugMug anywhere |
| `name-only-matches.txt` | Same filename on SmugMug but different bytes (likely edited exports) |
| `smugmug-only.txt` | On SmugMug but not on this machine |
| `sdcard-unsafe.txt` | Files on the card that exist nowhere else — copy these before wiping |

Both scans show a live progress bar with speed and time remaining:

```
Hashing [██████████████████░░░░░░░░░░░░░░░░░░░░░░]  45%  1802/3984  38 MB/s  2:14 elapsed  2:44 left  …/DCIM/101CANON/IMG_1031.JPG
```

Re-runs of `scan:local` skip unchanged files, so the bar only measures new work. When output is redirected to a file, they print a plain status line every 5 seconds instead.

## What gets scanned locally

Photos and video (`jpg heic png tif mov mp4 cr2 cr3 nef arw dng raf orf rw2 …`). App internals are skipped: Lightroom catalogs/previews (`.lrdata`, `.lrlibrary`), Apple Photos libraries (`.photoslibrary`), and hidden folders.

## Customizing

- Backup folder: `pnpm compare --folder "Raw Photos"` (a top-level SmugMug folder; default `Raw Photos`).
- Months are inferred from folder names like `2023/2023-08-07` or `2023_08_07`; otherwise from file modification time (marked `*`).

## Privacy

Everything runs locally. The only network calls are read-only requests to `api.smugmug.com`. Scan results contain your paths and filenames — they stay in `data/`, which is gitignored.

## License

MIT
