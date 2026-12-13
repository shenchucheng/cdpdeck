import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.FIXTURE_PORT || 19444);
const pageHtml = fs.readFileSync(path.join(__dirname, "page.html"), "utf8");

const server = http.createServer((req, res) => {
  const u = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  if (u.pathname === "/popup.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!DOCTYPE html><html><head><title>Fixture Popup</title></head><body><h1>Popup Page</h1></body></html>");
    return;
  }
  if (u.pathname === "/api") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(pageHtml);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`FIXTURE_READY http://127.0.0.1:${PORT}/`);
});
