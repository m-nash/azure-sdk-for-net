// Shared GitHub API helpers: REST + GraphQL with retry, backoff and rate-limit awareness.
import { execFileSync } from "node:child_process";

let token = null;
// Resolved on first use: commands that never call GitHub (analyze) run without credentials.
const auth = () => (token ??= process.env.GH_TOKEN || process.env.GITHUB_TOKEN || execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim());
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const stats = { rest: 0, gql: 0, restRemaining: null, gqlRemaining: null, restReset: 0, gqlReset: 0 };
// Keep headroom for the user's other sessions (pr-monitor, inbox) that share this per-user budget.
const FLOOR = { rest: Number(process.env.REST_FLOOR ?? 1000), gql: Number(process.env.GQL_FLOOR ?? 800) };

async function waitForReset(resetEpochSec, label) {
  const ms = Math.max(0, resetEpochSec * 1000 - Date.now()) + 5000;
  console.error(`[${label}] rate limit exhausted; sleeping ${Math.round(ms / 1000)}s until reset`);
  await sleep(ms);
}
async function respectFloor(kind) {
  const remaining = kind === "rest" ? stats.restRemaining : stats.gqlRemaining;
  const reset = kind === "rest" ? stats.restReset : stats.gqlReset;
  if (remaining !== null && remaining < FLOOR[kind] && reset * 1000 > Date.now()) {
    console.error(`[${kind}] ${remaining} left (< reserve ${FLOOR[kind]}); pausing until reset`);
    await waitForReset(reset, kind);
    if (kind === "rest") stats.restRemaining = null; else stats.gqlRemaining = null;
  }
}

export async function rest(pathOrUrl, { raw = false, accept } = {}) {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `https://api.github.com${pathOrUrl}`;
  await respectFloor("rest");
  for (let attempt = 1; attempt <= 7; attempt++) {
    stats.rest++;
    let res;
    try {
      res = await fetch(url, {
        headers: {
          Authorization: `token ${auth()}`,
          Accept: accept ?? "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        redirect: "follow",
      });
    } catch (e) {
      console.error(`rest fetch error (${attempt}) ${url}: ${e.message}`);
      await sleep(2000 * attempt);
      continue;
    }
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (remaining !== null) stats.restRemaining = Number(remaining);
    if (res.headers.get("x-ratelimit-reset")) stats.restReset = Number(res.headers.get("x-ratelimit-reset"));
    if (res.ok) return raw ? res.text() : res.json();
    const body = await res.text();
    if (res.status === 404 || res.status === 410) return null;
    if ((res.status === 403 || res.status === 429) && remaining === "0") {
      await waitForReset(Number(res.headers.get("x-ratelimit-reset")), "rest");
      continue;
    }
    if (res.status >= 500 || res.status === 429 || (res.status === 403 && /secondary rate limit|abuse/i.test(body))) {
      const retryAfter = Number(res.headers.get("retry-after")) || 0;
      const wait = Math.max(retryAfter * 1000, Math.min(90000, 3000 * 2 ** attempt));
      console.error(`rest retry ${attempt} ${res.status} ${url} in ${wait}ms`);
      await sleep(wait);
      continue;
    }
    throw new Error(`REST ${res.status} ${url}: ${body.slice(0, 300)}`);
  }
  throw new Error(`REST exhausted retries: ${url}`);
}

export async function gql(query, variables = {}) {
  await respectFloor("gql");
  for (let attempt = 1; attempt <= 7; attempt++) {
    stats.gql++;
    let res;
    try {
      res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: { Authorization: `bearer ${auth()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
      });
    } catch (e) {
      console.error(`gql fetch error (${attempt}): ${e.message}`);
      await sleep(3000 * attempt);
      continue;
    }
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (remaining !== null) stats.gqlRemaining = Number(remaining);
    if (res.headers.get("x-ratelimit-reset")) stats.gqlReset = Number(res.headers.get("x-ratelimit-reset"));
    if (res.ok) {
      const j = await res.json();
      if (j.data && !j.errors) return j.data;
      const msg = JSON.stringify(j.errors ?? j).slice(0, 400);
      if (/RATE_LIMITED/i.test(msg)) {
        await waitForReset(Number(res.headers.get("x-ratelimit-reset")), "gql");
        continue;
      }
      // Partial data (e.g. one aliased PR missing) goes back to the caller with its errors attached.
      if (j.data) return Object.assign(j.data, { __errors: j.errors });
      console.error(`gql errors (${attempt}): ${msg}`);
      await sleep(4000 * attempt);
      continue;
    }
    const body = await res.text();
    if ((res.status === 403 || res.status === 429) && remaining === "0") {
      await waitForReset(Number(res.headers.get("x-ratelimit-reset")), "gql");
      continue;
    }
    const wait = Math.min(90000, 4000 * 2 ** attempt);
    console.error(`gql ${res.status} (${attempt}) retry in ${wait}ms: ${body.slice(0, 200)}`);
    await sleep(wait);
  }
  throw new Error("GraphQL exhausted retries");
}

export const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
