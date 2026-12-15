// Makes a new VAPID key pair for phone alerts and writes it to the JSON file named on the command line,
// in the shape `wrangler secret bulk` reads. Prints nothing secret. Used by scripts/new-push-keys.ps1.
//   node scripts/new-push-keys.mjs <out.json>
import { writeFileSync } from "node:fs";

const out = process.argv[2];
if (!out) {
  console.error("Usage: node scripts/new-push-keys.mjs <out.json>");
  process.exit(2);
}
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
writeFileSync(out, JSON.stringify({ VAPID_PUBLIC: b64url(raw), VAPID_PRIVATE: jwk.d }), { mode: 0o600 });
