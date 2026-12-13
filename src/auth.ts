// One-time OAuth 1.0a login (PIN / out-of-band flow).
// Default: READ-ONLY access. `pnpm auth --write` requests Modify access, needed by `pnpm upload`
// to create albums and upload. This tool never deletes or edits existing photos either way.
import { createInterface } from "node:readline/promises";
import { OAUTH, signedHeader, loadCreds, saveCreds, credPath, get } from "./smugmug.ts";

const write = process.argv.includes("--write");
const rl = createInterface({ input: process.stdin, output: process.stdout });

let creds = loadCreds();
if (!creds?.apiKey) {
  console.log("Get a key at https://api.smugmug.com/api/developer/apply (Key + Secret).");
  const apiKey = (await rl.question("API Key: ")).trim();
  const apiSecret = (await rl.question("API Secret: ")).trim();
  creds = { apiKey, apiSecret };
  saveCreds(creds);
}

const parse = (s: string) => Object.fromEntries(new URLSearchParams(s));

// 1. Request token
const rtUrl = `${OAUTH}/getRequestToken`;
const rtRes = await fetch(rtUrl, {
  method: "POST",
  headers: { Authorization: signedHeader("POST", rtUrl, creds, undefined, { oauth_callback: "oob" }) },
});
if (!rtRes.ok) throw new Error(`getRequestToken failed: ${rtRes.status} ${await rtRes.text()}`);
const rt = parse(await rtRes.text());

// 2. User authorizes in browser
const authUrl = `${OAUTH}/authorize?mode=auth_req_token&access=Full&permissions=${write ? "Modify" : "Read"}&oauth_token=${rt.oauth_token}`;
console.log(`\nRequesting ${write ? "READ + UPLOAD (Modify)" : "READ-ONLY"} access.`);
console.log(`\nOpen this URL, approve, then paste the 6-digit code:\n\n  ${authUrl}\n`);
const verifier = (await rl.question("Code: ")).trim();
rl.close();

// 3. Access token
const atUrl = `${OAUTH}/getAccessToken`;
const atRes = await fetch(atUrl, {
  method: "POST",
  headers: {
    Authorization: signedHeader("POST", atUrl, creds, { key: rt.oauth_token, secret: rt.oauth_token_secret }, {
      oauth_verifier: verifier,
    }),
  },
});
if (!atRes.ok) throw new Error(`getAccessToken failed: ${atRes.status} ${await atRes.text()}`);
const at = parse(await atRes.text());
creds = { ...creds, token: at.oauth_token, tokenSecret: at.oauth_token_secret, access: write ? "Modify" : "Read" };
saveCreds(creds);

const me = await get(creds, "/api/v2!authuser");
console.log(`\nAuthorized as ${me.Response.User.NickName}. Credentials saved to ${credPath} (mode 600).`);
