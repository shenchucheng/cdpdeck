import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeExtensionIdFromKey } from "./ext-id.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = process.argv[2] || path.join(__dirname, "..", "extension", "manifest.json");

const { publicKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

const base64Key = publicKey.toString("base64");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
manifest.key = base64Key;
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

const extId = computeExtensionIdFromKey(base64Key);
console.log(`Updated ${manifestPath} with pinned public key.`);
console.log(`Computed Extension ID: ${extId}`);
