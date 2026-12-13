import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Compute the Chrome Extension ID from a base64-encoded SPKI DER public key
 * (same algorithm Chromium uses for manifest.json "key": SHA-256 first 16 bytes mapped 0-f -> a-p).
 */
export function computeExtensionIdFromKey(base64Key) {
  const der = Buffer.from(String(base64Key).trim(), "base64");
  const digest = crypto.createHash("sha256").update(der).digest();
  const hex = digest.subarray(0, 16).toString("hex");
  let id = "";
  for (const ch of hex) {
    const n = parseInt(ch, 16);
    id += String.fromCharCode(97 + n); // 'a' + 0..15
  }
  return id;
}

export function getExtensionIdFromManifest(manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest.key) {
    throw new Error(`Missing "key" field in ${manifestPath}`);
  }
  return computeExtensionIdFromKey(manifest.key);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] || path.join(__dirname, "..", "extension", "manifest.json");
  process.stdout.write(getExtensionIdFromManifest(target) + "\n");
}
