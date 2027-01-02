// D1 queries behind the dashboard API. Each one mirrors a method of the Go
// Store (internal/query/store.go, seo.go) and returns the same JSON shape.
// Every query is scoped by app_id and uses bound parameters only.
import { DAY, fillSeries, localDay, localMonday } from "./time.js";
import { rate, VITAL_NAMES } from "./seo.js";

const offMs = (off) => off * 60000;
const dayExpr = "date((ts + ?) / 1000, 'unixepoch')";
const hourExpr = "strftime('%Y-%m-%d %H:00', (ts + ?) / 1000, 'unixepoch')";

// Dimensions a breakdown may group by (column names or fixed expressions, never user input).
export const DIMENSIONS = {
  pathname: "pathname", referrer_domain: "referrer_domain", utm_source: "utm_source",
  country_code: "country_code", device_type: "device_type", browser: "browser", event: "event",
  utm_medium: "utm_medium", utm_campaign: "utm_campaign",
  player_type: "COALESCE(json_extract(props, '$.player_type'), '')",
  player_stage: "COALESCE(json_extract(props, '$.player_stage'), '')",
  first_src: "COALESCE(json_extract(props, '$.first_src'), '')",
  day_n: "COALESCE(json_extract(props, '$.day_n'), '')",
  lang: "COALESCE(json_extract(props, '$.lang'), '')",
  device_lang: "lower(substr(COALESCE(json_extract(props, '$.dl'), ''), 1, 2))",
};

// Who is counted. "real" leaves out bots (by user agent or a scripted browser)
// and traffic a site marks as its own with the player_type property: the
// owner's devices, the site's own automation and bots it spotted itself.
// "all" counts everything. Fixed SQL, never user input.
export const INTERNAL_TYPES = ["owner", "our_bot", "outside_bot"];
// A visitor is also left out entirely when any of their events was a bot (the bots table, filled at ingest; see
// isBotRow in schema.js). appId is a number from the project list, never user input.
export { SLOW_FCP_MS } from "./schema.js";
//
// aud may end with a country part: "real:TH" keeps events from Thailand, "real:-TH" events from any other known
// country (an unknown country counts as neither). The code is checked to be two capital letters (see geoAud in api.js).
export function audSQL(aud, appId) {
  const [who, geo] = String(aud || "").split(":");
  let sql = "";
  if (geo && /^-?[A-Z]{2}$/.test(geo)) {
    sql = geo[0] === "-" ? ` AND country_code != '${geo.slice(1)}' AND country_code != ''` : ` AND country_code = '${geo}'`;
  }
  if (who !== "real") return sql;
  return sql + ` AND device_type != 'Bot' AND COALESCE(json_extract(props, '$.player_type'), '') NOT IN (${INTERNAL_TYPES.map((t) => `'${t}'`).join(", ")})` +
    ` AND distinct_id NOT IN (SELECT distinct_id FROM bots WHERE app_id = ${Number(appId)})`;
}

async function all(db, sql, ...args) {
  const res = await db.prepare(sql).bind(...args).all();
  return res.results || [];
}

async function first(db, sql, ...args) {
  return (await all(db, sql, ...args))[0] || {};
}

// A bounce is a session with one page view and no game or custom event, so a
// player who stays on one page and plays is not counted as bouncing.
export async function overview(db, appId, r, aud = "all") {
  const a = await first(db,
    `SELECT COUNT(DISTINCT distinct_id) AS v, COALESCE(SUM(event = '$pageview'), 0) AS pv, COUNT(*) AS e
     FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ?`, appId, r.from, r.to);
  const s = await first(db,
    `SELECT COUNT(*) AS n, COALESCE(SUM(pv <= 1 AND ce = 0), 0) AS b, AVG((en - st) / 1000.0) AS avg
     FROM (SELECT session_id, MIN(ts) AS st, MAX(ts) AS en, SUM(event = '$pageview') AS pv,
                  SUM(substr(event, 1, 1) != '$') AS ce
           FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND session_id != ''
           GROUP BY session_id)`, appId, r.from, r.to);
  const n = s.n || 0;
  return {
    visitors: a.v || 0, pageviews: a.pv || 0, events: a.e || 0, sessions: n,
    bounce_rate: n ? (s.b || 0) / n : 0, avg_session_secs: s.avg || 0,
  };
}

export async function activeNow(db, appId, now, aud = "all") {
  const r = await first(db, `SELECT COUNT(DISTINCT distinct_id) AS n FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts > ?`, appId, now - 5 * 60000);
  return r.n || 0;
}

export async function trend(db, appId, r, event, interval, off, aud = "all") {
  const bucket = interval === "hour" ? hourExpr : dayExpr;
  const rows = await all(db,
    `SELECT ${bucket} AS t, COUNT(*) AS events, COUNT(DISTINCT distinct_id) AS users
     FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND (? = '' OR event = ?)
     GROUP BY t`, offMs(off), appId, r.from, r.to, event, event);
  const got = {};
  for (const x of rows) got[x.t] = x;
  return fillSeries(got, r, interval, off);
}

export async function breakdown(db, appId, r, dim, event, limit, aud = "all") {
  const col = DIMENSIONS[dim];
  if (!col) throw new Error("unknown dim");
  const rows = await all(db,
    `SELECT ${col} AS value, COUNT(*) AS events, COUNT(DISTINCT distinct_id) AS users
     FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND (? = '' OR event = ?)
     GROUP BY value ORDER BY events DESC LIMIT ?`, appId, r.from, r.to, event, event, limit);
  return rows.map((x) => ({ value: x.value ?? "", events: x.events, users: x.users }));
}

// eventNames lists event names, most frequent first, with "order": the
// average position of the event among each user's first occurrences
// (1 = usually first). The dashboard uses it to guess funnel steps in order.
export async function eventNames(db, appId, r, limit = 100, aud = "all") {
  const rows = await breakdown(db, appId, r, "event", "", limit, aud);
  if (!rows.length) return rows;
  const ord = await all(db,
    `WITH f AS (
       SELECT distinct_id AS d, event AS e, MIN(ts) AS t FROM events
       WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? GROUP BY d, e
     ), n AS (
       SELECT e, ROW_NUMBER() OVER (PARTITION BY d ORDER BY t) AS rn FROM f
     )
     SELECT e AS value, AVG(rn) AS pos FROM n GROUP BY e`, appId, r.from, r.to);
  const pos = new Map(ord.map((x) => [x.value, x.pos]));
  return rows.map((x) => ({ ...x, order: Math.round((pos.get(x.value) || 0) * 100) / 100 }));
}

// funnel counts users who did the steps in order within window seconds,
// like ClickHouse windowFunnel: the deepest step reached from any start.
export async function funnel(db, appId, r, steps, window, aud = "all") {
  const rows = await all(db,
    `SELECT distinct_id AS d, event AS e, ts FROM events
     WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND event IN (${steps.map(() => "?").join(", ")})
     ORDER BY distinct_id, ts LIMIT 500000`, appId, r.from, r.to, ...steps);
  const atLevel = new Array(steps.length + 1).fill(0);
  let i = 0;
  while (i < rows.length) {
    let j = i;
    while (j < rows.length && rows[j].d === rows[i].d) j++;
    atLevel[funnelLevel(rows.slice(i, j), steps, window * 1000)]++;
    i = j;
  }
  const out = [];
  let cum = 0;
  for (let k = steps.length; k >= 1; k--) {
    cum += atLevel[k];
    out[k - 1] = { event: steps[k - 1], users: cum };
  }
  return out;
}

export function funnelLevel(evs, steps, windowMs) {
  let best = 0;
  for (let i = 0; i < evs.length && best < steps.length; i++) {
    if (evs[i].e !== steps[0]) continue;
    let level = 1;
    for (let j = i + 1; j < evs.length && level < steps.length && evs[j].ts - evs[i].ts <= windowMs; j++) {
      if (evs[j].e === steps[level]) level++;
    }
    best = Math.max(best, level);
  }
  return best;
}

// retention returns weekly cohorts by first-seen week. The first sighting comes from the seen table (any event,
// whoever counted it), so only the weeks shown are read from events; who is counted is decided by the days part.
export async function retention(db, appId, now, weeks, off, aud = "all") {
  const from = localMonday(now, off) - 7 * (weeks - 1) * DAY;
  const fromDay = localDay(from, off);
  const o = offMs(off);
  const rows = await all(db,
    `WITH cohort AS (
       SELECT distinct_id, date((first_ts + ?) / 1000, 'unixepoch', 'weekday 0', '-6 days') AS cw
       FROM seen WHERE app_id = ? AND first_ts >= ? AND cw >= ?
     ), days AS (
       SELECT DISTINCT distinct_id, date((ts + ?) / 1000, 'unixepoch') AS d
       FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ?
     )
     SELECT c.cw AS w,
            CAST(ROUND((julianday(date(days.d, 'weekday 0', '-6 days')) - julianday(c.cw)) / 7) AS INTEGER) AS n,
            COUNT(DISTINCT days.distinct_id) AS u
     FROM days JOIN cohort AS c ON c.distinct_id = days.distinct_id
     GROUP BY w, n HAVING n >= 0 AND n < ?`, o, appId, from - DAY, fromDay, o, appId, from, weeks);
  const byWeek = {};
  for (const x of rows) {
    (byWeek[x.w] ||= new Array(weeks).fill(0))[x.n] = x.u;
  }
  const out = [];
  for (let i = 0; i < weeks; i++) {
    const w = localDay(from + 7 * i * DAY, off);
    const cells = byWeek[w] || new Array(weeks).fill(0);
    out.push({ week: w, size: cells[0], users: cells.slice(0, weeks - i) });
  }
  return out;
}

export async function live(db, appId, now, limit, aud = "all") {
  const rows = await all(db,
    `SELECT ts, event, distinct_id, pathname, country_code, device_type, props FROM events
     WHERE app_id = ?${audSQL(aud, appId)} AND ts > ? ORDER BY ts DESC LIMIT ?`, appId, now - DAY, limit);
  return rows.map((x) => ({
    timestamp: new Date(x.ts).toISOString(), event: x.event, distinct_id: x.distinct_id, pathname: x.pathname,
    country: x.country_code, device: x.device_type, properties: x.props,
  }));
}

// visits groups sessions that started in r by day, landing page and
// first-touch source. SQLite returns the other columns from the row that
// holds MIN(ts), which gives first-touch values without argMin.
export async function visits(db, appId, r, off, aud = "all") {
  const rows = await all(db,
    `SELECT date((st + ?) / 1000, 'unixepoch') AS d, landing, ref, src, um, COUNT(*) AS sessions, SUM(bounced) AS bounces
     FROM (
       SELECT session_id, MIN(ts) AS st, pathname AS landing, referrer_domain AS ref,
              utm_source AS src, utm_medium AS um,
              (SUM(event = '$pageview') <= 1 AND SUM(substr(event, 1, 1) != '$') = 0) AS bounced
       FROM events
       WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND session_id != '' AND event NOT IN ('$web_vitals', '$pageleave')
       GROUP BY session_id
       HAVING st >= ?
     )
     GROUP BY d, landing, ref, src, um LIMIT 100000`, offMs(off), appId, r.from - DAY, r.to, r.from);
  return rows.map((x) => ({
    day: x.d, landing: x.landing, referrer: x.ref, utmSource: x.src, utmMedium: x.um,
    sessions: x.sessions, bounces: x.bounces || 0,
  }));
}

// vitals returns p75 Core Web Vitals from $web_vitals events.
export async function vitals(db, appId, r, aud = "all") {
  const rows = await all(db,
    `SELECT device_type AS device, pathname AS page,
            ${VITAL_NAMES.map((m) => `json_extract(props, '$.${m}') AS ${m}`).join(", ")}
     FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND event = '$web_vitals' LIMIT 100000`, appId, r.from, r.to);
  const group = (keyOf, limit) => {
    const g = new Map();
    for (const x of rows) {
      const k = keyOf(x);
      if (!g.has(k)) g.set(k, []);
      g.get(k).push(x);
    }
    return [...g.entries()]
      .sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
      .slice(0, limit)
      .map(([key, list]) => ({ key, views: list.length, vitals: p75s(list) }));
  };
  const overall = rows.length ? p75s(rows) : [];
  return { overall, by_device: group((x) => x.device || "", 5), by_page: group((x) => x.page || "", 10) };
}

function p75s(list) {
  const out = [];
  for (const m of VITAL_NAMES) {
    const vals = [];
    for (const x of list) {
      const v = typeof x[m] === "number" ? x[m] : typeof x[m] === "string" && x[m].trim() !== "" ? Number(x[m]) : NaN;
      if (Number.isFinite(v) && v >= 0) vals.push(v);
    }
    if (!vals.length) continue;
    const p = quantile(vals, 0.75);
    out.push({ metric: m, p75: p, rating: rate(m, p), samples: vals.length });
  }
  return out;
}

export function quantile(vals, q) {
  const s = [...vals].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

// deleteOld removes rows past the project's retention (run now and then).
export async function deleteOld(db, appId, retentionDays, now) {
  await db.prepare("DELETE FROM events WHERE app_id = ? AND ts < ?").bind(appId, now - retentionDays * DAY).run();
}

// ---- Where visitors come from, and how long they stay ----------------------------

// sourceOf names a visitor's channel as "source/medium": the first_src property a
// site sends (the game remembers the very first visit's channel on the device),
// else the first event's utm tags, else its referring site, else "direct".
export function sourceOf(firstSrc, utmSource, utmMedium, referrer) {
  if (firstSrc) return String(firstSrc).slice(0, 40);
  const clean = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 24);
  const s = clean(utmSource), m = clean(utmMedium);
  if (s) return m ? `${s}/${m}` : s;
  const host = String(referrer || "").replace(/^(www|m|l|lm)\./, "");
  if (!host || host === "$direct") return "direct";
  const known = [
    [/(^|\.)google\./, "google/organic"], [/(^|\.)bing\.com$/, "bing/organic"], [/(^|\.)facebook\.com$/, "facebook/referral"],
    [/(^|\.)instagram\.com$/, "instagram/referral"], [/(^|\.)youtube\.com$|^youtu\.be$/, "youtube/referral"],
    [/(^|\.)tiktok\.com$/, "tiktok/referral"], [/(^|\.)line\.me$/, "line/referral"], [/(^|\.)threads\.(net|com)$/, "threads/referral"],
    [/^t\.co$|(^|\.)x\.com$|(^|\.)twitter\.com$/, "x/referral"], [/chatgpt\.com$|openai\.com$|perplexity\.ai$|gemini\.google\.com$/, "ai/referral"],
  ];
  for (const [re, name] of known) if (re.test(host)) return name;
  return `${clean(host)}/referral`;
}

// A visitor's time: the "active" seconds the site reports in visit_time events (time
// the page was on screen and touched in the last 30 s) when it sends them, else the
// span from first to last event of each session (0 for a one-page visit).
export async function visitorStats(db, appId, r, off, aud = "all") {
  const w = `WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ?`;
  const [base, srcs, spans, langs] = await Promise.all([
    // Bare columns come from the row that holds MIN(ts): the visitor's first event in the range.
    all(db, `SELECT distinct_id AS d, MIN(ts) AS t0, utm_source AS us, utm_medium AS um, referrer_domain AS ref,
                    country_code AS cc, device_type AS dev,
                    COUNT(DISTINCT date((ts + ?) / 1000, 'unixepoch')) AS days,
                    SUM(event = 'game_start') AS gs, SUM(event = 'game_end') AS ge,
                    SUM(COALESCE(json_extract(props, '$.player_type'), '') = 'human') AS hum,
                    SUM(event = 'visit_time') AS vt,
                    SUM(CASE WHEN event = 'visit_time' THEN COALESCE(json_extract(props, '$.active'), 0) ELSE 0 END) AS act
             FROM events ${w} GROUP BY distinct_id LIMIT 100000`, offMs(off), appId, r.from, r.to),
    all(db, `SELECT distinct_id AS d, json_extract(props, '$.first_src') AS fs FROM events
             ${w} AND json_extract(props, '$.first_src') IS NOT NULL GROUP BY distinct_id LIMIT 100000`, appId, r.from, r.to),
    all(db, `SELECT d, SUM(span) AS span FROM (
               SELECT distinct_id AS d, session_id, (MAX(ts) - MIN(ts)) / 1000.0 AS span FROM events
               ${w} AND session_id != '' AND event NOT IN ('$web_vitals', '$pageleave') GROUP BY distinct_id, session_id
             ) GROUP BY d LIMIT 100000`, appId, r.from, r.to),
    // The game's language on any event (the SDK's own $pageview carries none). Own query: a MAX() next to MIN(ts) above
    // would change which row the bare columns come from.
    all(db, `SELECT distinct_id AS d, MAX(json_extract(props, '$.lang')) AS lg FROM events
             ${w} AND json_extract(props, '$.lang') IS NOT NULL GROUP BY distinct_id LIMIT 100000`, appId, r.from, r.to),
  ]);
  const lg = new Map(langs.map((x) => [x.d, x.lg]));
  const fs = new Map(srcs.map((x) => [x.d, x.fs]));
  const sp = new Map(spans.map((x) => [x.d, x.span || 0]));
  return base.map((x) => ({
    id: x.d, first: x.t0, source: sourceOf(fs.get(x.d), x.us, x.um, x.ref), country: x.cc || "", device: x.dev || "", lang: lg.get(x.d) || "",
    days: x.days || 0, games: x.gs || 0, finished: x.ge || 0, human: (x.hum || 0) > 0,
    secs: x.vt ? Number(x.act) || 0 : sp.get(x.d) || 0, measured: !!x.vt,
  }));
}

// sources groups visitors by channel (by = source | country | device | lang, the game's language on any event: the SDK's own $pageview has none): how many came,
// how many really touched the page, started and finished a game, came back on another
// day, and their median time (of the ones who touched the page).
export async function sources(db, appId, r, by, off, aud = "all") {
  const list = await visitorStats(db, appId, r, off, aud);
  const key = by === "country" ? (v) => v.country || "?" : by === "device" ? (v) => v.device || "?" :
    by === "lang" ? (v) => v.lang || "?" : (v) => v.source;
  const home = top(list.map((x) => x.country));
  const groups = new Map();
  for (const v of list) {
    const k = key(v);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(v);
  }
  const rows = [...groups.entries()].map(([value, vs]) => {
    const touched = vs.filter((v) => v.human || v.games);
    const secs = touched.map((v) => v.secs);
    return {
      value, visitors: vs.length, human: touched.length,
      played: vs.filter((v) => v.games > 0).length, finished: vs.filter((v) => v.finished > 0).length,
      returned: vs.filter((v) => v.days > 1).length,
      median_secs: secs.length ? quantile(secs, 0.5) : 0,
      total_secs: secs.reduce((a, b) => a + b, 0),
      measured: touched.filter((v) => v.measured).length,
      top_country: top(vs.map((v) => v.country)), home, home_share: vs.filter((v) => v.country === home).length / vs.length,
    };
  });
  rows.sort((a, b) => b.human - a.human || b.visitors - a.visitors);
  return rows.slice(0, 30);
}

function top(values) {
  const n = new Map();
  for (const v of values) if (v) n.set(v, (n.get(v) || 0) + 1);
  let best = "", c = 0;
  for (const [k, x] of n) if (x > c) { best = k; c = x; }
  return best;
}

// hours counts visitors by local hour of the day (0-23) and weekday (0 = Sunday),
// for one event or (event = "") every event but web vitals.
// touched keeps only visitors who touched the page (player_type human) or started a game.
export async function hours(db, appId, r, event, off, aud = "all", touched = false) {
  const o = offMs(off);
  const cond = (event ? "event = ?" : "event NOT IN ('$web_vitals', '$pageleave') AND ? = ''") + (touched ?
    ` AND distinct_id IN (SELECT distinct_id FROM events WHERE app_id = ${Number(appId)} AND ts >= ${Number(r.from)} AND ts < ${Number(r.to)}` +
    ` AND (event = 'game_start' OR json_extract(props, '$.player_type') = 'human'))` : "");
  const [h, wd] = await Promise.all([
    all(db, `SELECT CAST(strftime('%H', (ts + ?) / 1000, 'unixepoch') AS INTEGER) AS k, COUNT(*) AS events, COUNT(DISTINCT distinct_id) AS users
             FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND ${cond} GROUP BY k`, o, appId, r.from, r.to, event),
    all(db, `SELECT CAST(strftime('%w', (ts + ?) / 1000, 'unixepoch') AS INTEGER) AS k, COUNT(*) AS events, COUNT(DISTINCT distinct_id) AS users
             FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND ${cond} GROUP BY k`, o, appId, r.from, r.to, event),
  ]);
  const fill = (rows, n) => {
    const out = Array.from({ length: n }, (_, k) => ({ k, events: 0, users: 0 }));
    for (const x of rows) if (x.k >= 0 && x.k < n) out[x.k] = { k: x.k, events: x.events, users: x.users };
    return out;
  };
  return { hours: fill(h, 24), weekdays: fill(wd, 7) };
}

// shopEffect: do products shown inside a game change how players feel and act?
// Each "moment" where a product can appear (a game just ended, the daily puzzle was solved, a Live game was
// opened) is split into "with a product" (a shop_view at that place within 20 s) and "without" (the same moment
// with no product: other language, shop turned off, nothing to show). For both, what the player did next:
// played on (another game / puzzle / Live within 30 min), left (nothing in the game within 30 min; a product tap
// counts as doing something, a ✕ or feeling tap does not) and came back on a
// later day. Plus, per place: views, people, clicks, closes (✕), the one-tap feeling answers (shop_feel v=up|down)
// and the active seconds players spent after their first product (visit_time.after_shop).
// One range scan of the events that matter; small sites only (visitors' timelines are walked in memory).
export const SHOP_PLACES = { result: "game_end", puzzle: "puzzle_solved", live: "live_watch" };
const PLAY_ON = ["game_start", "puzzle_start", "live_watch", "road_lesson", "ghost_start", "online_room", "mine_start"];
const QUIET = ["$web_vitals", "$pageleave", "$pageview", "visit_time", "slow_tap", "shop_view", "shop_feed_view", "shop_feel", "shop_close", "shop_pin_close", "audio_stall", "audio_back"];
const NEAR_MS = 20_000, NEXT_MS = 30 * 60_000;

export async function shopEffect(db, appId, r, off, aud = "all") {
  const rows = await all(db,
    `SELECT distinct_id AS d, ts, event AS e, COALESCE(json_extract(props, '$.where'), '') AS w,
            COALESCE(json_extract(props, '$.v'), '') AS v, COALESCE(json_extract(props, '$.after_shop'), 0) AS a
     FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND event NOT IN ('$web_vitals', '$pageleave', 'slow_tap')
     ORDER BY distinct_id, ts LIMIT 200000`, appId, r.from, r.to);
  const o = offMs(off);
  const day = (ts) => Math.floor((ts + o) / DAY);
  const place = (x) => x.w || "result"; // the result card's events carried no where before it was added
  const out = {};
  const row = (p) => out[p] || (out[p] = {
    place: p, views: 0, viewers: new Set(), clickers: new Set(), closes: 0, feel_up: 0, feel_down: 0, after: new Map(),
    with: { moments: 0, play_on: 0, left: 0, back: 0 }, without: { moments: 0, play_on: 0, left: 0, back: 0 },
  });
  for (const p of Object.keys(SHOP_PLACES)) row(p);
  let i = 0;
  while (i < rows.length) {
    let j = i;
    while (j < rows.length && rows[j].d === rows[i].d) j++;
    const tl = rows.slice(i, j), id = rows[i].d, lastDay = day(tl[tl.length - 1].ts);
    for (const x of tl) {
      if (x.e === "shop_view") { const R = row(place(x)); R.views++; R.viewers.add(id); }
      else if (x.e === "shop_click") row(place(x)).clickers.add(id);
      else if (x.e === "shop_pin_close" || x.e === "shop_close") row(place(x)).closes++;
      else if (x.e === "shop_feel") { const R = row(place(x)); if (x.v === "up") R.feel_up++; else if (x.v === "down") R.feel_down++; }
      else if (x.e === "visit_time" && Number(x.a) > 0) { const R = row(place(x)); R.after.set(id, (R.after.get(id) || 0) + Number(x.a)); }
    }
    for (const [p, anchor] of Object.entries(SHOP_PLACES)) {
      for (let k = 0; k < tl.length; k++) {
        const m = tl[k];
        if (m.e !== anchor) continue;
        let shown = false, play = false, busy = false;
        for (let n = k + 1; n < tl.length && tl[n].ts - m.ts < NEXT_MS; n++) {
          const x = tl[n];
          if (x.e === "shop_view" && place(x) === p && x.ts - m.ts <= NEAR_MS) shown = true;
          if (PLAY_ON.includes(x.e)) play = true;
          if (!QUIET.includes(x.e)) busy = true;
        }
        const g = shown ? out[p].with : out[p].without;
        g.moments++;
        if (play) g.play_on++;
        if (!busy) g.left++;
        if (lastDay > day(m.ts)) g.back++;
      }
    }
    i = j;
  }
  return Object.values(out).map((R) => {
    const secs = [...R.after.values()];
    return {
      place: R.place, views: R.views, viewers: R.viewers.size, clickers: R.clickers.size, closes: R.closes,
      feel_up: R.feel_up, feel_down: R.feel_down, with: R.with, without: R.without,
      after_median_secs: secs.length ? quantile(secs, 0.5) : null, after_measured: secs.length,
    };
  });
}

// notebook: the game's weekly "thinking notebook" test (chess-src core/notebook.ts). Each device is put at random in
// group s (sees the card) or c (never does); every event carries nb=s|c, and both groups send notebook_ready when a week
// has enough in it for a card. Per group, for the people who got a notebook_ready: how many opened the card, shared it,
// and in the 7 days after their first notebook_ready, how many came back on a later day, finished games and active
// minutes. Plus arrivals: people who came in through a shared notebook link (utm_campaign=notebook). Small sites only.
export async function notebook(db, appId, r, off, aud = "all") {
  const rows = await all(db,
    `SELECT distinct_id AS d, ts, event AS e, json_extract(props, '$.nb') AS nb, COALESCE(json_extract(props, '$.active'), 0) AS act
     FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND json_extract(props, '$.nb') IN ('s', 'c')
     ORDER BY distinct_id, ts LIMIT 200000`, appId, r.from, r.to);
  const o = offMs(off), day = (ts) => Math.floor((ts + o) / DAY);
  const people = new Map();
  for (const x of rows) {
    let P = people.get(x.d);
    if (!P) people.set(x.d, P = { nb: x.nb, ready: 0, opened: 0, shares: 0, days: new Set(), games: 0, active: 0 });
    P.nb = x.nb;
    if (x.e === "notebook_ready" && !P.ready) { P.ready = x.ts; continue; }
    if (x.e === "notebook_open") P.opened++;
    if (x.e === "notebook_share") P.shares++;
    if (!P.ready || x.ts <= P.ready) continue;
    const d0 = day(P.ready), d = day(x.ts);
    if (d - d0 > 7) continue;
    if (d > d0) P.days.add(d);
    if (x.e === "game_end") P.games++;
    else if (x.e === "visit_time") P.active += Number(x.act) || 0;
  }
  const out = {};
  for (const arm of ["s", "c"]) out[arm] = { arm, people: 0, opened: 0, sharers: 0, shares: 0, back7: 0, games7: 0, active7_secs: 0 };
  for (const P of people.values()) {
    if (!P.ready) continue;
    const A = out[P.nb];
    A.people++; if (P.opened) A.opened++; if (P.shares) A.sharers++; A.shares += P.shares;
    if (P.days.size) A.back7++;
    A.games7 += P.games; A.active7_secs += P.active;
  }
  const came = await all(db,
    `SELECT COUNT(DISTINCT distinct_id) AS n FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND utm_campaign = 'notebook'`,
    appId, r.from, r.to);
  return {
    arms: ["s", "c"].map((arm) => {
      const A = out[arm];
      return {
        arm, people: A.people, opened: A.opened, sharers: A.sharers, shares: A.shares, back7: A.back7,
        games7_per_person: A.people ? Math.round(A.games7 / A.people * 10) / 10 : null,
        active7_min_per_person: A.people ? Math.round(A.active7_secs / A.people / 6) / 10 : null,
      };
    }),
    arrivals: Number(came[0]?.n) || 0,
  };
}

// forYou: the game's "For you" test (chess-src core/for-you.ts). Each device is put at random in group p (the game
// orders Live rows, the menu stage and the result-card tile by what that person opens and stays with) or c (the old
// order), and every event carries fy=p|c. Per group: people, days they played, active minutes and finished games per
// played day, share of people who came back on another day, and per slot (rows / stage / promo) how often a showing
// was opened (feed_show -> feed_open) and how long an opened game was watched (feed_watch, liked = 45 s+ or to the end).
// A person keeps the group of their last event. One range scan; small sites only.
export const FY_SLOTS = ["rows", "stage", "promo"];
export async function forYou(db, appId, r, off, aud = "all") {
  const rows = await all(db,
    `SELECT distinct_id AS d, ts, event AS e, json_extract(props, '$.fy') AS fy, COALESCE(json_extract(props, '$.slot'), '') AS sl,
            COALESCE(json_extract(props, '$.secs'), 0) AS secs, COALESCE(json_extract(props, '$.done'), 0) AS done,
            COALESCE(json_extract(props, '$.active'), 0) AS act
     FROM events WHERE app_id = ?${audSQL(aud, appId)} AND ts >= ? AND ts < ? AND json_extract(props, '$.fy') IN ('p', 'c')
       AND event IN ('feed_show', 'feed_open', 'feed_watch', 'game_end', 'visit_time', 'game_start', 'puzzle_start', 'live_watch', 'return_visit')
     ORDER BY distinct_id, ts LIMIT 200000`, appId, r.from, r.to);
  const o = offMs(off), day = (ts) => Math.floor((ts + o) / DAY);
  const people = new Map();
  for (const x of rows) {
    let P = people.get(x.d);
    if (!P) people.set(x.d, P = { fy: x.fy, days: new Set(), active: 0, games: 0, slots: {} });
    P.fy = x.fy; P.days.add(day(x.ts));
    if (x.e === "visit_time") P.active += Number(x.act) || 0;
    else if (x.e === "game_end") P.games++;
    else if (x.e.startsWith("feed_") && FY_SLOTS.includes(x.sl)) {
      const S = P.slots[x.sl] || (P.slots[x.sl] = { shows: 0, opens: 0, watches: [], liked: 0 });
      if (x.e === "feed_show") S.shows++;
      else if (x.e === "feed_open") S.opens++;
      else { S.watches.push(Number(x.secs) || 0); if (Number(x.done) || Number(x.secs) >= 45) S.liked++; }
    }
  }
  const out = {};
  for (const arm of ["p", "c"]) out[arm] = { arm, people: 0, play_days: 0, active_secs: 0, games: 0, back: 0, slots: {} };
  for (const P of people.values()) {
    const A = out[P.fy];
    A.people++; A.play_days += P.days.size; A.active_secs += P.active; A.games += P.games;
    if (P.days.size > 1) A.back++;
    for (const [sl, S] of Object.entries(P.slots)) {
      const T = A.slots[sl] || (A.slots[sl] = { shows: 0, opens: 0, openers: 0, watched: 0, liked: 0, secs: [] });
      T.shows += S.shows; T.opens += S.opens; if (S.opens) T.openers++;
      T.watched += S.watches.length; T.liked += S.liked; T.secs.push(...S.watches);
    }
  }
  return ["p", "c"].map((arm) => {
    const A = out[arm];
    const slots = FY_SLOTS.map((sl) => {
      const T = A.slots[sl] || { shows: 0, opens: 0, openers: 0, watched: 0, liked: 0, secs: [] };
      return { slot: sl, shows: T.shows, opens: T.opens, openers: T.openers, watched: T.watched, liked: T.liked, median_secs: T.secs.length ? quantile(T.secs, 0.5) : null };
    });
    return {
      arm, people: A.people, play_days: A.play_days, back: A.back, games: A.games,
      active_min_per_day: A.play_days ? Math.round(A.active_secs / A.play_days / 6) / 10 : null,
      games_per_day: A.play_days ? Math.round(A.games / A.play_days * 10) / 10 : null,
      slots,
    };
  });
}
