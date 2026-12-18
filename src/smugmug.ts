// Minimal SmugMug API v2 client: OAuth 1.0a (HMAC-SHA1) signing + read-only GETs.
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const API = "https://api.smugmug.com";
export const OAUTH = `${API}/services/oauth/1.0a`;

const CRED_DIR = join(homedir(), ".config", "smugmug-audit");
const CRED_FILE = join(CRED_DIR, "credentials.json");

export interface Creds {
  apiKey: string;
  apiSecret: string;
  token?: string;
  tokenSecret?: string;
  access?: "Read" | "Modify";
}

export function loadCreds(): Creds | null {
  if (!existsSync(CRED_FILE)) return null;
  return JSON.parse(readFileSync(CRED_FILE, "utf8"));
}

export function saveCreds(c: Creds) {
  mkdirSync(CRED_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CRED_FILE, JSON.stringify(c, null, 2), { mode: 0o600 });
  chmodSync(CRED_FILE, 0o600);
}

export const credPath = CRED_FILE;

// RFC 3986 percent-encoding as OAuth requires.
const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

export function signedHeader(
  method: string,
  url: string,
  creds: { apiKey: string; apiSecret: string },
  token?: { key: string; secret: string },
  extra: Record<string, string> = {},
): string {
  const u = new URL(url);
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_version: "1.0",
    ...extra,
  };
  if (token) oauth.oauth_token = token.key;

  const params: [string, string][] = [...Object.entries(oauth)];
  u.searchParams.forEach((v, k) => params.push([k, v]));
  params.sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : 1) : ak < bk ? -1 : 1));
  const paramStr = params.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;
  const base = [method.toUpperCase(), enc(baseUrl), enc(paramStr)].join("&");
  const key = `${enc(creds.apiSecret)}&${enc(token?.secret ?? "")}`;
  oauth.oauth_signature = createHmac("sha1", key).update(base).digest("base64");

  return "OAuth " + Object.entries(oauth).map(([k, v]) => `${enc(k)}="${enc(v)}"`).join(", ");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Authenticated GET against the v2 API. `path` like "/api/v2!authuser". Retries on 429/5xx. */
export async function get(creds: Creds, path: string, query: Record<string, string> = {}): Promise<any> {
  if (!creds.token || !creds.tokenSecret) throw new Error("Not authorized yet. Run: pnpm auth");
  const url = new URL(path.startsWith("http") ? path : API + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        Authorization: signedHeader("GET", url.toString(), creds, { key: creds.token, secret: creds.tokenSecret }),
      },
    });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      const wait = 2000 * 2 ** attempt;
      console.warn(`  ${res.status} on ${url.pathname}, retrying in ${wait / 1000}s`);
      await sleep(wait);
      continue;
    }
    throw new Error(`GET ${url} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

/** Follow SmugMug's Pages.NextPage pagination, collecting Response[key]. */
export async function getAll(creds: Creds, path: string, key: string, query: Record<string, string> = {}) {
  const out: any[] = [];
  let next: string | undefined = path;
  let q: Record<string, string> = { count: "200", ...query };
  while (next) {
    const body = await get(creds, next, q);
    out.push(...(body.Response?.[key] ?? []));
    next = body.Response?.Pages?.NextPage;
    q = {}; // NextPage already carries start/count and filters
  }
  return out;
}

/** Authenticated JSON POST (create folders/albums). Body is JSON, so it is not part of the OAuth signature. */
export async function post(creds: Creds, path: string, body: unknown): Promise<any> {
  if (!creds.token || !creds.tokenSecret) throw new Error("Not authorized yet. Run: pnpm auth --write");
  const url = path.startsWith("http") ? path : API + path;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: signedHeader("POST", url, creds, { key: creds.token, secret: creds.tokenSecret }),
      },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await sleep(2000 * 2 ** attempt);
      continue;
    }
    throw new Error(`POST ${url} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

/** Upload one file into an album. With replaceUri (an /api/v2/image/<key>-N Uri), replaces that image in place. */
export async function uploadFile(
  creds: Creds,
  f: { path: string; name: string; size: number; md5: string; albumUri: string; replaceUri?: string },
): Promise<any> {
  const { createReadStream } = await import("node:fs");
  const { Readable } = await import("node:stream");
  const UPLOAD_URL = "https://upload.smugmug.com/";
  for (let attempt = 0; ; attempt++) {
    try {
      const headers: Record<string, string> = {
        Authorization: signedHeader("POST", UPLOAD_URL, creds, { key: creds.token!, secret: creds.tokenSecret! }),
        "Content-Length": String(f.size),
        "Content-MD5": f.md5, // SmugMug verifies the bytes it receives against this
        "X-Smug-AlbumUri": f.albumUri,
        "X-Smug-FileName": f.name,
        "X-Smug-ResponseType": "JSON",
        "X-Smug-Version": "v2",
      };
      if (f.replaceUri) headers["X-Smug-ImageUri"] = f.replaceUri;
      const res = await fetch(UPLOAD_URL, {
        method: "POST",
        headers,
        body: Readable.toWeb(createReadStream(f.path)) as any,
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
