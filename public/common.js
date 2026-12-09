// Page helpers shared by both dashboards: element lookup, formatting, JSON fetch, URL-backed filters and the nav.
import { fmt, esc } from "./charts.js";

export const $ = (id) => document.getElementById(id);
export const pct = (v) => (v == null ? "–" : `${fmt(v * 100, 1)}%`);
export const pct0 = (v) => (v == null ? "–" : `${fmt(v * 100)}%`);
export const n2 = (v) => fmt(v, 2);

// The static build (GitHub Pages) has no server: it marks <html data-static> and runs the same route handlers in the
// page over data.json.
const isStatic = !!globalThis.document?.documentElement?.hasAttribute?.("data-static");
let local = null;
function localApi() {
  local ??= Promise.all([
    import("./src/routes.mjs"),
    fetch("data.json").then((res) => { if (!res.ok) throw new Error(`${res.status} data.json`); return res.json(); }),
  ]).then(([{ routes }, dataset]) => ({ routes, dataset }))
    .catch((e) => { local = null; throw e; });
  return local;
}

export async function getJson(url) {
  if (isStatic) {
    const { routes, dataset } = await localApi();
    const u = new URL(url, "http://static.invalid");
    if (!routes[u.pathname]) throw new Error(`404 ${url}`);
    return routes[u.pathname](dataset, u.searchParams);
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

/** Replaces a select's options ([value, label] pairs), keeping `keep` selected when it's still offered. */
export function setOptions(el, options, keep) {
  el.innerHTML = options.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join("");
  el.value = options.some(([value]) => value === keep) ? keep : options[0]?.[0] ?? "";
}

// Filters both dashboards share; the nav carries them across so switching keeps the range and filters.
const SHARED = ["days", "lib", "author", "minutes"];

/**
 * Filters kept in the page URL. `fields` maps query parameter → element id. Returns `query()` (current filters) and
 * `save()` (writes them to the URL and the nav links).
 */
export function urlFilters(fields) {
  const initial = new URLSearchParams(globalThis.location?.search ?? "");
  for (const [param, id] of Object.entries(fields)) if (initial.has(param)) $(id).value = initial.get(param);
  const query = () => {
    const q = new URLSearchParams();
    for (const [param, id] of Object.entries(fields)) {
      // The language list loads with the first response; until then keep the language from the URL.
      const v = param === "repo" && !$(id).value ? initial.get("repo") : $(id).value;
      if (v !== "" && v != null) q.set(param, v);
    }
    return q;
  };
  const save = () => {
    const q = query();
    globalThis.history?.replaceState(null, "", `?${q}`);
    const shared = new URLSearchParams([...q].filter(([k]) => SHARED.includes(k)));
    for (const [id, path] of [["nav-xl", "/"], ["nav-rr", "/re-review"]]) if ($(id)) $(id).href = `${path}?${shared}`;
  };
  return { query, save };
}
