// Keeps the raw collector cache between GitHub Actions runs as a release asset, so each nightly refresh only fetches
// what changed. A cold start costs about 7,000 REST calls, several hours at the Actions token's 1,000 an hour.
//   node tools/data-store.mjs restore [--repo owner/name] [--tag t]   unpack the store into the data folder
//   node tools/data-store.mjs save    [--repo owner/name] [--tag t]   pack the data folder's repo folders and replace it
// --repo defaults to $GITHUB_REPOSITORY. Without a store, restore leaves the data folder as it is (a cold start).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA, loadConfig, readJson, writeJson } from "../src/store.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const repo = option("--repo", process.env.GITHUB_REPOSITORY);
const tag = option("--tag", "pr-re-review-dashboard-data");
const ASSET = "data.tar.gz";
const PENDING = "data-pending.tar.gz";
const MARKER = join(DATA, "store.json");
// Git for Windows puts GNU tar on PATH, which reads "C:" as a remote host; the Windows tar doesn't.
const TAR = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();

async function api(method, url, { json, data } = {}) {
  const res = await fetch(url.startsWith("https://") ? url : `https://api.github.com${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
      ...(json ? { "Content-Type": "application/json" } : data ? { "Content-Type": "application/gzip" } : {}),
    },
    body: json ? JSON.stringify(json) : data,
  });
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? null : res.json();
}

// Asset downloads redirect to a storage host that must not receive the GitHub token.
async function download(asset) {
  const res = await fetch(asset.url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/octet-stream" }, redirect: "manual" });
  const blob = res.status >= 300 && res.status < 400 ? await fetch(res.headers.get("location")) : res;
  if (!blob.ok) throw new Error(`download ${asset.name}: ${blob.status} ${(await blob.text()).slice(0, 300)}`);
  return Buffer.from(await blob.arrayBuffer());
}

const repoDirs = () => Object.keys(loadConfig().repos).filter((k) => existsSync(join(DATA, k)));
function countFiles(dir) {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? countFiles(join(dir, e.name)) : 1;
  return n;
}
const storedFiles = () => repoDirs().reduce((n, k) => n + countFiles(join(DATA, k)), 0);
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

async function restore() {
  const release = await api("GET", `/repos/${repo}/releases/tags/${tag}`);
  // A save interrupted between deleting the old asset and renaming the new one leaves only the pending asset.
  const asset = release?.assets.find((a) => a.name === ASSET) ?? release?.assets.find((a) => a.name === PENDING);
  mkdirSync(DATA, { recursive: true });
  if (asset) {
    const file = join(DATA, ASSET);
    writeFileSync(file, await download(asset));
    execFileSync(TAR, ["-xzf", file, "-C", DATA], { stdio: "inherit" });
    rmSync(file);
  }
  const files = storedFiles();
  writeJson(MARKER, { restoredFiles: files, asset: asset?.name ?? null, restoredAt: new Date().toISOString() }, true);
  console.log(asset ? `Restored ${files} files (${mb(asset.size)}) from ${repo}@${tag}.` : `No data store at ${repo}@${tag}; starting from ${files} files.`);
}

async function save() {
  const marker = readJson(MARKER, null);
  if (!marker) throw new Error("Refusing to save: nothing was restored in this data folder, so the store could be replaced by less data. Run restore first.");
  const files = storedFiles();
  // The cache only grows; a big drop means a broken collection, which must not overwrite the store.
  if (files < marker.restoredFiles * 0.9) throw new Error(`Refusing to save ${files} files over the ${marker.restoredFiles} restored.`);
  const file = join(DATA, ASSET);
  execFileSync(TAR, ["-czf", file, "--exclude=*.tmp", "-C", DATA, ...repoDirs()], { stdio: "inherit" });
  const body = readFileSync(file);
  rmSync(file);
  const release = await api("GET", `/repos/${repo}/releases/tags/${tag}`)
    ?? await api("POST", `/repos/${repo}/releases`, { json: {
      tag_name: tag, name: "pr-re-review dashboard data", prerelease: true, make_latest: "false",
      body: "Raw collector cache for the nightly pr-re-review dashboard refresh (tools/data-store.mjs). Not a software release.",
    } });
  // Upload under a pending name first, so a failed upload never leaves the release without a complete store.
  for (const a of release.assets.filter((x) => x.name === PENDING)) await api("DELETE", `/repos/${repo}/releases/assets/${a.id}`);
  const uploaded = await api("POST", `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${PENDING}`, { data: body });
  for (const a of release.assets.filter((x) => x.name === ASSET)) await api("DELETE", `/repos/${repo}/releases/assets/${a.id}`);
  await api("PATCH", `/repos/${repo}/releases/assets/${uploaded.id}`, { json: { name: ASSET } });
  writeJson(MARKER, { ...marker, restoredFiles: files }, true);
  console.log(`Saved ${files} files (${mb(body.length)}) to ${repo}@${tag}.`);
}

const commands = { restore, save };
if (!commands[args[0]] || !repo) {
  console.log("usage: node tools/data-store.mjs <restore|save> [--repo owner/name] [--tag name]  (--repo defaults to $GITHUB_REPOSITORY)");
  process.exitCode = 1;
} else await commands[args[0]]();
