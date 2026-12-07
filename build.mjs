// Builds data.json for the Wealth Analytica Portfolio X-ray.
// Sources (all public):
//   - AMFI expense ratios (TER) for every scheme, Regular and Direct
//   - AMFI NAV file, for every plan's ISINs
//   - fund-holdings-data catalogue (scheme -> portfolio id, category), and two index funds'
//     portfolios to tag Nifty 100 (large cap) and Nifty Midcap 150 (mid cap) stocks
// Output shape (what the X-ray page expects):
//   { v:{t:"as of 7 Dec 2026"}, c:[category,...], s:[[name,catIdx,terRegular,terDirect,portfolioId],...],
//     i:{ISIN:(schemeIdx<<1)|isDirect}, b:{stockISIN:"L"|"M"} }
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import zlib from "node:zlib";

const AMFI = "https://www.amfiindia.com";
const NAVALL = "https://portal.amfiindia.com/spages/NAVAll.txt";
const HOLD = "https://raw.githubusercontent.com/kushagra-agarwal-a/fund-holdings-data/main/";
const UA = { "User-Agent": "Mozilla/5.0 (wa-xray-data monthly refresh)", "Accept": "application/json,text/plain,*/*", "Referer": AMFI + "/ter-of-mf-schemes" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, type = "json", tries = 4) {
  for (let k = 1; ; k++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(45000) });
      if (!r.ok) throw new Error(r.status + " " + url);
      return type === "json" ? await r.json() : await r.text();
    } catch (e) { console.warn("  retry", k, url.slice(0, 90), e.message); if (k >= tries) throw e; await sleep(/\b429\b/.test(e.message) ? 30000 * k : 2000 * k); }
  }
}
const num = (x) => { const v = parseFloat(x); return isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null; };
const norm = (s) => String(s || "").toLowerCase().replace(/\((formerly|erstwhile)[^)]*\)/g, " ").replace(/&/g, " and ")
  .replace(/\b(the|fund|scheme|plan|mutual|an?|of)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
const tokens = (s) => norm(s).split(" ").filter(Boolean);
function sim(a, b) { const A = new Set(a), B = new Set(b); let n = 0; for (const w of A) if (B.has(w)) n++; return A.size + B.size ? 2 * n / (A.size + B.size) : 0; }

// ---------- 1. AMFI TER: latest month, latest date per scheme ----------
function fyOf(d) { const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1; return m >= 4 ? `${y}-${y + 1}` : `${y - 1}-${y}`; }
async function terRows() {
  const now = new Date();
  for (const fy of [fyOf(now), fyOf(new Date(now.getTime() - 40 * 864e5))]) {
    console.log("TER year", fy);
    let months = await get(`${AMFI}/api/populate-ter-month?year=${fy}`).catch((e) => { console.warn("  months failed:", e.message); return null; });
    months = Array.isArray(months) ? (months[0]?.MonthNumber ? months : months[0]?.data) : months?.data;
    if (!Array.isArray(months) || !months.length) continue;
    for (const m of months.slice(0, 2)) {           // latest month; previous one if latest is empty
      console.log("TER month", m.MonthNumber);
      const rows = [];
      for (let page = 1; page <= 400; page++) {
        let d = await get(`${AMFI}/api/populate-te-rdata-revised?MF_ID=All&Month=${m.MonthNumber}&strCat=-1&strType=-1&page=${page}&pageSize=100`, "json", 8);
        d = Array.isArray(d) ? d[0]?.data : d;
        const data = d?.data || [];
        rows.push(...data);
        const pc = d?.meta?.pageCount || 0;
        if (page % 20 === 1) console.log("  TER page", page, "of", pc);
        if (!data.length || page >= pc) break;
        await sleep(1500);   // be gentle: AMFI rate-limits fast clients
      }
      if (rows.length) return rows;
    }
  }
  throw new Error("No TER data from AMFI");
}

// ---------- 2. AMFI NAV file: scheme code -> all ISINs ----------
async function navIsins() {
  const out = new Map();
  try {
    const txt = await get(NAVALL, "text");
    for (const line of txt.split(/\r?\n/)) {
      const p = line.split(";");
      if (p.length < 6 || !/^\d+$/.test(p[0].trim())) continue;
      const isins = [p[1], p[2]].map((x) => x.trim().toUpperCase()).filter((x) => /^INF[A-Z0-9]{9}$/.test(x));
      out.set(p[0].trim(), { isins, name: p[3].trim() });
    }
  } catch (e) { console.warn("NAVAll.txt unavailable:", e.message); }
  return out;
}

// The snapshot built into the website's X-ray code: used once to seed carry.json
async function siteSnapshot() {
  try {
    const h = await get("https://www.wealthanalytica.in/wealth-toolkit", "text", 2);
    const m = h.match(/var DATA_B64 = "([^"]+)"/);
    return m ? JSON.parse(zlib.inflateSync(Buffer.from(m[1], "base64")).toString("utf8")) : null;
  } catch (e) { console.warn("Website snapshot unavailable:", e.message); return null; }
}

async function main() {
  const prev = existsSync("data.json") ? JSON.parse(readFileSync("data.json", "utf8")) : null;
  // carry.json: last known name, category and expense ratios per portfolio id. Keeps funds whose fund house
  // has not yet published this month's TER, and links schemes whose names changed.
  const carry = existsSync("carry.json") ? JSON.parse(readFileSync("carry.json", "utf8")) : {};
  const seeds = [prev, Object.keys(carry).length ? null : await siteSnapshot()].filter(Boolean);
  for (const D of seeds) for (const r of D.s || []) if (r[4] && (r[2] || r[3]) && !carry[r[4]]) carry[r[4]] = [r[0], D.c[r[1]], r[2], r[3]];
  console.log("carry entries", Object.keys(carry).length);

  const [rows, catalog, nav] = await Promise.all([terRows(), get(HOLD + "catalog/amfi-lookup.json"), navIsins()]);

  // latest TER per scheme
  const ter = new Map();
  let latest = "";
  for (const r of rows) {
    const key = r.NSDLSchemeCode || r.Scheme_Name;
    const o = ter.get(key);
    if (!o || String(r.TER_Date) > String(o.TER_Date)) ter.set(key, r);
    if (String(r.TER_Date) > latest) latest = String(r.TER_Date);
  }

  // schemes from the TER list
  const cats = [], catIx = new Map();
  const cat = (c) => { c = String(c || "").replace(/\s+/g, " ").trim(); if (!catIx.has(c)) { catIx.set(c, cats.length); cats.push(c); } return catIx.get(c); };
  const s = [], byNorm = new Map(), byTok = [];
  for (const r of ter.values()) {
    const name = String(r.Scheme_Name || "").replace(/\s+/g, " ").trim(); if (!name) continue;
    const n = norm(name); if (byNorm.has(n)) continue;
    byNorm.set(n, s.length); byTok.push(tokens(name));
    s.push([name, cat(r.SchemeCat_Desc), num(r.R_TER), num(r.D_TER), ""]);
  }

  // TER schemes that carry.json already links to a portfolio id (handles renamed schemes)
  const pidByName = new Map(Object.entries(carry).map(([pid, v]) => [norm(v[0]), pid]));
  const pidIdx = new Map();
  s.forEach((r, k) => { const pid = pidByName.get(norm(r[0])); if (pid && !pidIdx.has(pid)) { r[4] = pid; pidIdx.set(pid, k); } });

  // link catalogue parents (portfolio ids) to TER schemes; add parents missing from the TER list
  const entries = Object.values(catalog);
  const parentIdx = new Map();
  for (const e of entries) {
    const p = e.parent_name; if (!p || parentIdx.has(p)) continue;
    let ix = pidIdx.get(String(e.portfolio_id));
    if (ix == null) ix = byNorm.get(norm(p));
    if (ix == null) { const t = tokens(p); let best = -1, bs = 0; byTok.forEach((bt, k) => { if (bt[0] !== t[0]) return; const v = sim(t, bt); if (v > bs) { bs = v; best = k; } }); if (bs >= 0.85) ix = best; }
    if (ix == null) {
      ix = s.length; byNorm.set(norm(p), ix); byTok.push(tokens(p));
      const c = String(e.category || "").replace(/^.*?\(\s*|\s*\)\s*$/g, "");
      s.push([p, cat(c), null, null, ""]);
    }
    if (!s[ix][4] && e.portfolio_id) { s[ix][4] = String(e.portfolio_id); pidIdx.set(s[ix][4], ix); }
    parentIdx.set(p, ix);
  }

  // fill expense ratios missing this month from the last known values, then remember this month's
  let carried = 0;
  for (const r of s) {
    if (r[2] || r[3]) { if (r[4]) carry[r[4]] = [r[0], cats[r[1]], r[2], r[3]]; continue; }
    const c = r[4] && carry[r[4]]; if (c && (c[2] || c[3])) { r[2] = c[2]; r[3] = c[3]; carried++; }
  }
  console.log("expense ratios carried forward from earlier months:", carried);

  // ISIN -> scheme (+ direct flag), using every ISIN the NAV file lists for the plan
  const i = {};
  for (const e of entries) {
    const ix = parentIdx.get(e.parent_name); if (ix == null) continue;
    const direct = /\bdirect\b/i.test(e.name) && !/\bregular\b/i.test(e.name) ? 1 : 0;
    const set = new Set([String(e.isin || "").toUpperCase()]);
    (nav.get(String(e.amfi_code))?.isins || []).forEach((x) => set.add(x));
    for (const isin of set) if (/^INF[A-Z0-9]{9}$/.test(isin) && i[isin] == null) i[isin] = (ix << 1) | direct;
  }

  // market-cap bands from index-fund portfolios (fallback: previous file)
  const b = {};
  async function band(re, tag) {
    const pids = [...new Set(entries.filter((e) => re.test(e.parent_name) && e.has_holdings !== false).map((e) => e.portfolio_id))];
    for (const pid of pids) {
      const p = await get(HOLD + "portfolios/latest/" + pid + ".json").catch(() => null);
      const eq = (p?.holdings || []).filter((h) => h.holding_type === "equity" && /^INE/.test(String(h.isin || "")));
      if (eq.length >= (tag === "L" ? 90 : 135)) { eq.forEach((h) => { const k = String(h.isin).toUpperCase().trim(); if (!b[k]) b[k] = tag; }); return true; }
    }
    return false;
  }
  const okL = await band(/nifty 100 index fund/i, "L");
  const okM = await band(/nifty midcap 150 index fund/i, "M");
  if ((!okL || !okM) && prev?.b) { console.warn("Using previous market-cap bands"); Object.assign(b, prev.b); }

  // sanity checks: never publish a broken file
  const withTer = s.filter((r) => r[2] || r[3]).length, withPid = s.filter((r) => r[4]).length;
  console.log(`schemes ${s.length}, with TER ${withTer}, with portfolio ${withPid}, ISINs ${Object.keys(i).length}, bands ${Object.keys(b).length}, categories ${cats.length}`);
  if (s.length < 1200 || withTer < 1000 || Object.keys(i).length < 4000 || Object.keys(b).length < 200) throw new Error("Sanity check failed; keeping the previous data.json");

  const d = new Date(latest || Date.now());
  const M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const out = { v: { t: `as of ${d.getUTCDate()} ${M[d.getUTCMonth()]} ${d.getUTCFullYear()}`, built: new Date().toISOString() }, c: cats, s, i, b };
  writeFileSync("data.json", JSON.stringify(out));
  writeFileSync("carry.json", JSON.stringify(carry));
  console.log("Wrote data.json", out.v.t);
}

main().catch((e) => { console.error(e); process.exit(1); });
