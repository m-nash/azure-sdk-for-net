// Dashboard server: the JSON API (route handlers in routes.mjs) over the analyzed dataset plus the frontend in public/.
// Dependency-free (node:http) so the route handlers can move into another Node app (Express, Functions) unchanged.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, resolve, extname, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { paths, ROOT } from "./store.mjs";
import { routes } from "./routes.mjs";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
const PAGES = { "/": "index.html", "/re-review": "re-review.html" };

function datasetLoader(datasetPath) {
  let cached = null;
  let mtime = 0;
  return async () => {
    const s = await stat(datasetPath);
    if (!cached || s.mtimeMs !== mtime) {
      cached = JSON.parse(await readFile(datasetPath, "utf8"));
      mtime = s.mtimeMs;
    }
    return cached;
  };
}

export function createApp({ datasetPath = paths.dataset, publicDir = join(ROOT, "public") } = {}) {
  const load = datasetLoader(datasetPath);
  const root = resolve(publicDir);
  const send = (res, status, body, type = "application/json; charset=utf-8") => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(body);
  };
  return async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, JSON.stringify({ error: "method not allowed" }));
      const route = routes[url.pathname];
      if (route) return send(res, 200, JSON.stringify(route(await load(), url.searchParams)));
      if (url.pathname.startsWith("/api/")) return send(res, 404, JSON.stringify({ error: "not found" }));
      const rel = PAGES[url.pathname] ?? decodeURIComponent(url.pathname.slice(1));
      const file = resolve(root, rel);
      if (!file.startsWith(root + sep) || !MIME[extname(file)]) return send(res, 404, "not found", "text/plain");
      return send(res, 200, await readFile(file), MIME[extname(file)]);
    } catch (e) {
      if (e.code === "ENOENT") return send(res, 404, JSON.stringify({ error: "not found" }));
      return send(res, 500, JSON.stringify({ error: e.message }));
    }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "127.0.0.1";
  createServer(createApp()).listen(port, host, () => console.log(`dashboard on http://${host}:${port}`));
}
