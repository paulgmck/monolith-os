/* Statistik-Seite: Druckstunden je Monat, Filament je Material,
 * Ergebnis der Drucke und Kosten (Filament + Strom).
 * aggregateJobs() ist rein und unter Node testbar (tests/test_stats.js). */
"use strict";

const COST_KEY = "costs";
const COST_DEFAULTS = { kg: 20, kwh: 0.35, watt: 120 };
const MONTHS_DE = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
const G_PER_MM_175 = Math.PI * 0.875 * 0.875 * 1.24e-3;   // PLA, 1,75 mm: ~3 g pro Meter

function jobGrams(j) {
  const m = j.metadata || {};
  const used = +j.filament_used || 0;
  if (+m.filament_weight_total > 0 && +m.filament_total > 0) return (m.filament_weight_total * used) / m.filament_total;
  if (+m.filament_weight_total > 0 && j.status === "completed" && !m.filament_total) return +m.filament_weight_total;
  return used * G_PER_MM_175;
}

function jobMaterial(j) {
  const t = String((j.metadata || {}).filament_type || "").split(";")[0].trim().toUpperCase();
  return t || "Unbekannt";
}

function jobCost(j, c) {
  const g = jobGrams(j);
  const h = (+j.print_duration || 0) / 3600;
  return { filament: (g / 1000) * c.kg, power: (h * c.watt / 1000) * c.kwh };
}

/** jobs: Moonraker-Verlauf; c: Preise; now: Sekunden. Letzte 12 Monate. */
function aggregateJobs(jobs, c, now) {
  const d = new Date(now * 1000);
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const m = new Date(d.getFullYear(), d.getMonth() - i, 1);
    months.push({ y: m.getFullYear(), m: m.getMonth(), label: MONTHS_DE[m.getMonth()], hours: 0, jobs: 0, grams: 0 });
  }
  const first = new Date(months[0].y, months[0].m, 1).getTime() / 1000;
  const mats = {};
  const out = { completed: 0, cancelled: 0, error: 0 };
  const cost = { filament: 0, power: 0, jobs: 0 };
  for (const j of jobs || []) {
    if (j.status === "in_progress" || !(j.start_time >= first)) continue;
    const t = new Date(j.start_time * 1000);
    const mo = months.find((x) => x.y === t.getFullYear() && x.m === t.getMonth());
    const g = jobGrams(j);
    if (mo) { mo.hours += (+j.print_duration || 0) / 3600; mo.jobs++; mo.grams += g; }
    const mat = jobMaterial(j);
    mats[mat] = mats[mat] || { grams: 0, meters: 0, jobs: 0 };
    mats[mat].grams += g; mats[mat].meters += (+j.filament_used || 0) / 1000; mats[mat].jobs++;
    if (j.status === "completed") out.completed++;
    else if (j.status === "cancelled") out.cancelled++;
    else out.error++;
    const jc = jobCost(j, c);
    cost.filament += jc.filament; cost.power += jc.power; cost.jobs++;
  }
  const materials = Object.entries(mats).map(([name, v]) => Object.assign({ name }, v)).sort((a, b) => b.grams - a.grams);
  return { months, materials, outcome: out, cost };
}

const euro = (v) => v.toLocaleString("de-DE", { style: "currency", currency: "EUR", minimumFractionDigits: v < 10 ? 2 : 0, maximumFractionDigits: v < 10 ? 2 : 0 });
const kg = (g) => (g >= 1000 ? (g / 1000).toLocaleString("de-DE", { maximumFractionDigits: 2 }) + " kg" : Math.round(g) + " g");

if (typeof module !== "undefined") module.exports = { aggregateJobs, jobGrams, jobMaterial, jobCost, COST_DEFAULTS };

class Stats {
  constructor() {
    this.jobs = [];
    this.costs = Object.assign({}, COST_DEFAULTS);
    this.agg = null;
    this.loadedCosts = false;
    if (window.ResizeObserver) {
      this.ro = new ResizeObserver(() => { if (this.agg) this.renderMonths(); });
      const el = document.querySelector("#st-months");
      if (el) this.ro.observe(el);
    }
  }

  q(sel) { return document.querySelector(sel); }

  async loadCosts() {
    if (this.loadedCosts || !App.api) return;
    try {
      const r = await App.api.call("server.database.get_item", { namespace: "monolith_user", key: COST_KEY });
      this.costs = Object.assign({}, COST_DEFAULTS, r.value || {});
    } catch (e) { /* Standardpreise */ }
    this.loadedCosts = true;
  }

  async load() {
    if (!App.api) return;
    await this.loadCosts();
    try {
      const since = Date.now() / 1000 - 370 * 86400;
      const r = await App.api.call("server.history.list", { limit: 5000, since, order: "desc" });
      this.jobs = r.jobs || [];
    } catch (e) { this.jobs = []; }
    this.agg = aggregateJobs(this.jobs, this.costs, Date.now() / 1000);
    this.render();
  }

  render() {
    if (!this.agg) return;
    this.renderMonths();
    this.renderMaterials();
    this.renderOutcome();
    this.renderCosts();
  }

  renderMonths() {
    const box = this.q("#st-months");
    if (!box || box.closest(".tab[hidden]")) return;
    const M = this.agg.months;
    const W = Math.max(280, box.clientWidth || 600), H = 190;
    const padL = 34, padR = 8, padT = 10, padB = 24;
    const max = Math.max(1, ...M.map((m) => m.hours));
    const step = niceStep(max / 3);
    const top = Math.ceil(max / step) * step;
    const cw = (W - padL - padR) / M.length;
    const bw = Math.min(28, cw * 0.56);
    const y = (v) => padT + (H - padT - padB) * (1 - v / top);
    let grid = "";
    for (let v = 0; v <= top + 1e-9; v += step) {
      grid += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" class="st-grid"/>
        <text x="${padL - 6}" y="${y(v) + 4}" class="st-axis" text-anchor="end">${Math.round(v)}</text>`;
    }
    const bars = M.map((m, i) => {
      const x = padL + i * cw + (cw - bw) / 2;
      const h = Math.max(0, y(0) - y(m.hours));
      const r = Math.min(4, bw / 2, h);
      const path = h > 0 ? `M${x},${y(0)} V${y(0) - h + r} Q${x},${y(0) - h} ${x + r},${y(0) - h} H${x + bw - r} Q${x + bw},${y(0) - h} ${x + bw},${y(0) - h + r} V${y(0)} Z` : "";
      return `<g class="st-col" data-i="${i}">
        <rect x="${padL + i * cw}" y="${padT}" width="${cw}" height="${H - padT - padB}" class="st-hit"/>
        ${path ? `<path d="${path}" class="st-bar"/>` : ""}
        <text x="${padL + i * cw + cw / 2}" y="${H - 7}" class="st-axis" text-anchor="middle">${m.label}</text></g>`;
    }).join("");
    const total = M.reduce((s, m) => s + m.hours, 0);
    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Druckstunden je Monat, zusammen ${Math.round(total)} Stunden">${grid}${bars}</svg>
      <div class="chart-tip st-tip" hidden></div>`;
    const tip = box.querySelector(".st-tip");
    box.querySelectorAll(".st-col").forEach((g) => {
      g.onpointerenter = () => {
        const m = M[+g.dataset.i];
        box.querySelectorAll(".st-col").forEach((o) => o.classList.toggle("on", o === g));
        tip.innerHTML = `<b>${m.label} ${m.y}</b><br>${fmtHoursShort(m.hours)} · ${m.jobs} Druck${m.jobs === 1 ? "" : "e"}${m.grams ? " · " + kg(m.grams) : ""}`;
        tip.hidden = false;
        const i = +g.dataset.i;
        tip.style.left = Math.min(W - 150, Math.max(0, padL + i * cw + cw / 2 - 70)) + "px";
        tip.style.top = "0px";
      };
    });
    box.querySelector("svg").onpointerleave = () => { tip.hidden = true; box.querySelectorAll(".st-col").forEach((o) => o.classList.remove("on")); };
    this.q("#st-months-sum").textContent = `zusammen ${fmtHoursShort(total)} in 12 Monaten`;
  }

  renderMaterials() {
    const box = this.q("#st-materials");
    if (!box) return;
    const list = this.agg.materials;
    if (!list.length) { box.innerHTML = '<p class="muted small">Noch keine Drucke in den letzten 12 Monaten.</p>'; return; }
    const max = list[0].grams || 1;
    box.innerHTML = list.map((m) => `<div class="st-mat" title="${escapeHtml(m.name)}: ${kg(m.grams)}, ${Math.round(m.meters)} m, ${m.jobs} Drucke">
        <span class="st-mat-name">${escapeHtml(m.name)}</span>
        <span class="st-mat-track"><i style="width:${Math.max(2, (m.grams / max) * 100)}%"></i></span>
        <span class="st-mat-val">${kg(m.grams)} <small class="muted">· ${Math.round(m.meters)} m</small></span></div>`).join("");
  }

  renderOutcome() {
    const box = this.q("#st-outcome");
    if (!box) return;
    const o = this.agg.outcome;
    const n = o.completed + o.cancelled + o.error;
    if (!n) { box.innerHTML = ""; return; }
    const seg = (v, cls) => (v ? `<i class="${cls}" style="flex:${v}"></i>` : "");
    box.innerHTML = `<div class="st-stack" role="img" aria-label="${o.completed} fertig, ${o.cancelled} abgebrochen, ${o.error} Fehler">${seg(o.completed, "ok")}${seg(o.cancelled, "warn")}${seg(o.error, "err")}</div>
      <p class="st-legend small"><span><i class="ok"></i>Fertig ${o.completed}</span><span><i class="warn"></i>Abgebrochen ${o.cancelled}</span><span><i class="err"></i>Fehler ${o.error}</span></p>`;
  }

  renderCosts() {
    const box = this.q("#st-costs");
    if (!box) return;
    const c = this.agg.cost, p = this.costs;
    const sum = c.filament + c.power;
    const can = App.can("bediener");
    box.innerHTML = `
      <div class="tiles">
        <div class="tile"><span class="label">Zusammen (12 Monate)</span><span class="tile-value">${euro(sum)}</span></div>
        <div class="tile"><span class="label">Filament</span><span class="tile-value">${euro(c.filament)}</span></div>
        <div class="tile"><span class="label">Strom</span><span class="tile-value">${euro(c.power)}</span></div>
        <div class="tile"><span class="label">Pro Druck</span><span class="tile-value">${c.jobs ? euro(sum / c.jobs) : "–"}</span></div>
      </div>
      <form class="st-prices row tight" id="st-prices">
        <label class="small">Filament <input type="number" step="0.5" min="0" id="st-kg" value="${p.kg}" ${can ? "" : "disabled"}> €/kg</label>
        <label class="small">Strom <input type="number" step="0.01" min="0" id="st-kwh" value="${p.kwh}" ${can ? "" : "disabled"}> €/kWh</label>
        <label class="small">Drucker braucht <input type="number" step="10" min="0" id="st-watt" value="${p.watt}" ${can ? "" : "disabled"}> W</label>
        ${can ? '<button class="btn btn-small" type="submit">Übernehmen</button>' : ""}
      </form>
      <p class="muted small">Geschätzt aus Filamentverbrauch und Druckzeit. Ein Ender 3 braucht im Schnitt etwa 100–150 W (Bett geheizt).</p>`;
    const f = box.querySelector("#st-prices");
    f.onsubmit = async (e) => {
      e.preventDefault();
      const num = (id) => Math.max(0, parseFloat(String(box.querySelector(id).value).replace(",", ".")) || 0);
      this.costs = { kg: num("#st-kg"), kwh: num("#st-kwh"), watt: num("#st-watt") };
      try { await App.api.call("server.database.post_item", { namespace: "monolith_user", key: COST_KEY, value: this.costs }); }
      catch (err) { App.toast(err.message, true); }
      this.agg = aggregateJobs(this.jobs, this.costs, Date.now() / 1000);
      this.render();
      if (typeof renderJobs === "function" && window.lastJobs) renderJobs(window.lastJobs);
      App.toast("Preise übernommen");
    };
  }

  /** Kosten eines einzelnen Drucks für die Liste */
  costOf(j) { const c = jobCost(j, this.costs); return c.filament + c.power; }
}

function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 0.1))));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}
function fmtHoursShort(h) { return h >= 10 ? `${Math.round(h)} h` : `${h.toFixed(1).replace(".", ",")} h`; }
