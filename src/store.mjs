// Data locations and JSON helpers shared by the collectors, the analysis and the server.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The raw cache is large and regenerable; keeping it out of the (OneDrive-synced) project avoids sync churn and the
// file locks that break atomic writes.
export const DATA = process.env.DASHBOARD_DATA_DIR
  ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "code-review-efficacy-dashboard", "data");

/** The combined dataset the server reads. */
export const paths = { dataset: join(DATA, "dataset.json") };

/** Raw collector cache for one repo key from config.repos (e.g. "net"). */
export function repoPaths(key) {
  const dir = join(DATA, key);
  return {
    dir,
    prs: join(dir, "prs"),
    runs: join(dir, "runs"),
    prIndex: join(dir, "pr-index.json"),
    fileChanges: join(dir, "file-changes.json"),
    compareCache: join(dir, "compare-cache.json"),
    conversationReviews: join(dir, "conversation-reviews.json"),
  };
}

export function loadConfig() {
  return JSON.parse(readFileSync(join(ROOT, "config.json"), "utf8"));
}

/** { key, label, owner, name, full, workflows, conversationReviewers } for a repo key. */
export function repoInfo(cfg, key) {
  const r = cfg.repos[key];
  if (!r) throw new Error(`Unknown repo key '${key}'. Known: ${Object.keys(cfg.repos).join(", ")}`);
  const [owner, name] = r.repo.split("/");
  return { key, label: r.label, owner, name, full: r.repo, workflows: r.workflows ?? {}, conversationReviewers: r.conversationReviewers ?? [] };
}

export function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

// Writes through a temp file so an interrupted run never leaves a truncated JSON file behind.
export function writeJson(path, value, pretty = false) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, pretty ? 1 : 0));
  renameSync(tmp, path);
}
