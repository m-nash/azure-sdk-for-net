// Minimal SVG charts: stacked bars with optional overlay lines over weeks or days, and per-language comparison bars.
export const COLORS = { ok: "#3fb950", warn: "#d29922", bad: "#f85149", info: "#a371f7", neutral: "#6e7781", accent: "#4aa3ff", teal: "#39c5bb", pink: "#f778ba" };

export const fmt = (n, d = 0) =>
  n == null || Number.isNaN(n) ? "–" : Number(n).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d });
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * rows: [{ week, partial?, ... }] (or another x field via `xKey`); bars/lines: [{ name, color, value: (row) => number | null }].
 * Rows with `partial` (a week the range cuts) draw faded bars and hollow points. `width` is the drawing width in SVG
 * units: use about 1240 for full-width panels so text keeps its size.
 * percent: draw each row's bars as shares of that row's bar total (always 100%), with a label above the bar: the total,
 * or `topLabel(row, total)` when given.
 */
export function weeklyChart(el, rows, { bars = [], lines = [], height = 230, width = 620, unit = "", percent = false, xKey = "week", topLabel = null, xLabel = null, max: fixedMax = null } = {}) {
  const W = width, H = height, P = { l: 46, r: 10, t: percent ? 22 : 12, b: 38 };
  const labelOf = xLabel ?? ((r) => r[xKey].slice(5));
  const totals = rows.map((r) => bars.reduce((s, b) => s + (b.value(r) || 0), 0));
  const lineVals = lines.flatMap((ln) => rows.map((r) => ln.value(r) ?? 0));
  const max = percent ? 1 : fixedMax ?? Math.max(1e-9, ...totals, ...lineVals) * 1.05;
  const slot = (W - P.l - P.r) / Math.max(1, rows.length);
  const x = (i) => P.l + i * slot + slot * 0.1;
  const bw = slot * 0.8;
  const y = (v) => H - P.b - (v / max) * (H - P.t - P.b);
  const suffix = (r) => (r.partial ? " (partial)" : "");
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">`;
  for (let k = 0; k <= 4; k++) {
    const v = (max * k) / 4;
    const label = percent ? `${fmt(v * 100)}%` : `${fmt(v, max < 10 ? 1 : 0)}${unit}`;
    s += `<line x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}" stroke="#26323f"/><text x="${P.l - 6}" y="${y(v) + 4}" text-anchor="end">${label}</text>`;
  }
  const every = Math.ceil(rows.length / 9);
  rows.forEach((r, i) => {
    let acc = 0;
    const total = totals[i];
    const fade = r.partial ? ` fill-opacity="0.4"` : "";
    for (const b of bars) {
      const raw = b.value(r) || 0;
      if (!raw) continue;
      const v = percent ? raw / total : raw;
      const tip = percent ? `${fmt(v * 100, 1)}% (${fmt(raw)} of ${fmt(total)})` : `${fmt(raw, 1)}${unit}`;
      s += `<rect x="${x(i)}" y="${y(acc + v)}" width="${bw}" height="${Math.max(0, y(acc) - y(acc + v))}" fill="${b.color}"${fade}><title>${r[xKey]}${suffix(r)} · ${esc(b.name)}: ${tip}</title></rect>`;
      acc += v;
    }
    if (percent && total) s += `<text x="${x(i) + bw / 2}" y="${P.t - 2}" text-anchor="middle" style="font-size:10px">${esc(topLabel ? topLabel(r, total) : fmt(total))}</text>`;
    if (i % every === 0) s += `<text x="${x(i) + bw / 2}" y="${H - P.b + 14}" text-anchor="middle">${esc(labelOf(r))}</text>`;
  });
  // Long daily series get invisible markers: the line stays readable and each point still has a tooltip.
  const markers = rows.length <= 40;
  for (const ln of lines) {
    const pts = rows.map((r, i) => [x(i) + bw / 2, ln.value(r), r]).filter((p) => p[1] != null);
    if (!pts.length) continue;
    s += `<polyline fill="none" stroke="${ln.color}" stroke-width="${markers ? 2 : 1.5}" points="${pts.map(([px, v]) => `${px},${y(v)}`).join(" ")}"/>`;
    for (const [px, v, r] of pts) {
      const tip = `<title>${r[xKey]}${suffix(r)} · ${esc(ln.name)}: ${fmt(v, unit === "%" ? 1 : 2)}${unit}</title>`;
      s += !markers
        ? `<circle cx="${px}" cy="${y(v)}" r="4" fill="transparent">${tip}</circle>`
        : r.partial
          ? `<circle cx="${px}" cy="${y(v)}" r="3" fill="#16202c" stroke="${ln.color}" stroke-width="1.5">${tip}</circle>`
          : `<circle cx="${px}" cy="${y(v)}" r="2.5" fill="${ln.color}">${tip}</circle>`;
    }
  }
  s += "</svg>";
  s += `<div class="legend">${[...bars, ...lines].map((b) => `<span><span class="sw" style="background:${b.color}"></span>${esc(b.name)}</span>`).join("")}</div>`;
  el.innerHTML = s;
}

/**
 * One metric across languages. items: [{ label, color, value, n? }]; a null value reads "n/a", and `n` (the sample
 * behind a rate) is printed under the label. `max` fixes the scale (1 for rates, so languages compare on 0–100%).
 */
export function compareBars(el, items, { format = (v) => fmt(v), max = null } = {}) {
  const W = 260, H = 150, P = { l: 4, r: 4, t: 18, b: items.some((i) => i.n != null) ? 32 : 20 };
  const vals = items.map((i) => i.value).filter((v) => v != null);
  const top = max ?? Math.max(1e-9, ...vals) * 1.1;
  const slot = (W - P.l - P.r) / Math.max(1, items.length);
  const bw = slot * 0.6;
  const y = (v) => H - P.b - (Math.min(v, top) / top) * (H - P.t - P.b);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img"><line x1="${P.l}" x2="${W - P.r}" y1="${H - P.b}" y2="${H - P.b}" stroke="#26323f"/>`;
  items.forEach((it, i) => {
    const cx = P.l + slot * i + slot / 2;
    const label = it.value == null ? "n/a" : format(it.value);
    if (it.value != null)
      s += `<rect x="${cx - bw / 2}" y="${y(it.value)}" width="${bw}" height="${Math.max(0, H - P.b - y(it.value))}" fill="${it.color}"><title>${esc(it.label)}: ${esc(label)}${it.n != null ? ` (n=${fmt(it.n)})` : ""}</title></rect>`;
    s += `<text class="val" x="${cx}" y="${(it.value == null ? H - P.b : y(it.value)) - 4}" text-anchor="middle">${esc(label)}</text>`;
    s += `<text x="${cx}" y="${H - P.b + 13}" text-anchor="middle">${esc(it.label)}</text>`;
    if (it.n != null) s += `<text x="${cx}" y="${H - P.b + 26}" text-anchor="middle" style="font-size:10px">n=${fmt(it.n)}</text>`;
  });
  el.innerHTML = s + "</svg>";
}

/**
 * Side-by-side bars per group, e.g. a rate for two kinds per language. groups: [{ label, values: [..], n?: [..] }];
 * series: [{ name, color }] in value order. A null value reads "n/a"; `n` (the sample behind each value) is in the tooltip.
 */
export function groupedBars(el, groups, { series, format = (v) => fmt(v), max = null, height = 250 } = {}) {
  const W = 620, H = height, P = { l: 10, r: 10, t: 20, b: 26 };
  const vals = groups.flatMap((g) => g.values).filter((v) => v != null);
  const top = max ?? Math.max(1e-9, ...vals) * 1.1;
  const slot = (W - P.l - P.r) / Math.max(1, groups.length);
  const bw = (slot * 0.7) / series.length;
  const y = (v) => H - P.b - (Math.min(v, top) / top) * (H - P.t - P.b);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img"><line x1="${P.l}" x2="${W - P.r}" y1="${H - P.b}" y2="${H - P.b}" stroke="#26323f"/>`;
  groups.forEach((g, i) => {
    const x0 = P.l + slot * i + slot * 0.15;
    g.values.forEach((v, j) => {
      const x = x0 + j * bw;
      const label = v == null ? "n/a" : format(v);
      const n = g.n?.[j] != null ? ` (n=${fmt(g.n[j])})` : "";
      if (v != null) s += `<rect x="${x + 2}" y="${y(v)}" width="${bw - 4}" height="${Math.max(0, H - P.b - y(v))}" fill="${series[j].color}"><title>${esc(g.label)} · ${esc(series[j].name)}: ${esc(label)}${n}</title></rect>`;
      s += `<text class="val" x="${x + bw / 2}" y="${(v == null ? H - P.b : y(v)) - 4}" text-anchor="middle">${esc(label)}</text>`;
    });
    s += `<text x="${x0 + (bw * series.length) / 2}" y="${H - P.b + 16}" text-anchor="middle">${esc(g.label)}</text>`;
  });
  s += "</svg>";
  s += `<div class="legend">${series.map((x) => `<span><span class="sw" style="background:${x.color}"></span>${esc(x.name)}</span>`).join("")}</div>`;
  el.innerHTML = s;
}

export function table(el, columns, rows) {
  const cls = (c) => [c.num ? "n" : "", c.nowrap ? "nw" : ""].join(" ").trim();
  el.innerHTML = `<table><tr>${columns.map((c) => `<th class="${cls(c)}">${esc(c.label)}</th>`).join("")}</tr>${rows
    .map((r) => `<tr>${columns.map((c) => `<td class="${cls(c)}">${c.html ? c.html(r) : esc(c.value(r))}</td>`).join("")}</tr>`)
    .join("")}</table>`;
}
