// Request handlers for the Cloudflare edition: POST /e (ingest) and /api/*
// (dashboard). Same routes, parameters and JSON as the Go services, so the
// dashboard in web/ and every SDK work unchanged.
import { originAllowed, sameKey, tzLabel, tzOffset } from "./config.js";
import { handleAccount } from "./accounts.js";
import { AdminError, allProjects, byReadKey, byWriteKey, createProject, updateProject } from "./projects.js";
import { MAX_EVENTS_PER_BATCH, normalize, parseBatch, readBody } from "./ingest.js";
import { ensureSchema, insertRows } from "./schema.js";
import * as store from "./store.js";
import { buildSEO } from "./seo.js";
import { buildInsights } from "./insights.js";
import { daysRange, previous } from "./time.js";
import { addUsage, forgetUsage, monthOf, overQuota } from "./usage.js";
import { ACCOUNTS_SCHEMA } from "./accounts.js";
import * as google from "./google.js";
import * as youtube from "./youtube.js";
import * as social from "./social.js";
import * as security from "./security.js";
import * as quota from "./quota.js";

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const text = (status, msg, headers = {}) => new Response(msg, { status, headers: { "Content-Type": "text/plain", ...headers } });

function db(env) {
  if (!env.DB) throw Object.assign(new Error("D1 binding DB is missing (Pages > Settings > Bindings)"), { status: 500 });
  return env.DB;
}

// ---- Ingest ------------------------------------------------------------------

// Events per IP per minute that one isolate accepts. A busy person sends a few dozen; scripts that flood the
// public write key (to fake numbers or use up the D1 free plan) get dropped.
export const MAX_EVENTS_PER_IP_MINUTE = 300;
const ipEvents = new Map();
export function ingestFlood(ip, n, now) {
  if (ipEvents.size > 20_000) ipEvents.clear();
  const a = ipEvents.get(ip);
  if (!a || a.reset <= now) { ipEvents.set(ip, { n, reset: now + 60_000 }); return n > MAX_EVENTS_PER_IP_MINUTE; }
  a.n += n;
  return a.n > MAX_EVENTS_PER_IP_MINUTE;
}

export async function handleIngest(request, env, waitUntil = () => {}) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": request.headers.get("Origin") || "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Content-Encoding, X-Api-Key",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
      },
    });
  }
  if (request.method !== "POST") return text(405, "method not allowed", { Allow: "POST, OPTIONS" });
  const receivedAt = Date.now();

  let parsed;
  try {
    parsed = parseBatch(await readBody(request));
  } catch (e) {
    return text(e.status || 400, e.message);
  }
  const url = new URL(request.url);
  // One address sending far more than a person can (per isolate, so a soft cap): drop quietly, answer like success.
  if (ingestFlood(request.headers.get("CF-Connecting-IP") || "local", parsed.events.length, receivedAt)) return new Response(null, { status: 204 });
  const key = request.headers.get("X-Api-Key") || url.searchParams.get("k") || parsed.apiKey;
  const proj = key ? await byWriteKey(env, key) : null;
  if (!proj) return text(401, "unknown project key");

  const origin = request.headers.get("Origin") || "";
  // The dashboard's own "send test event" button posts from this origin.
  const originOK = !origin || origin === url.origin || originAllowed(proj.origins, origin);
  const cors = origin && originOK ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {};

  if (!parsed.events.length || parsed.events.length > MAX_EVENTS_PER_BATCH) {
    return text(400, `batch must hold 1 to ${MAX_EVENTS_PER_BATCH} events`, cors);
  }
  // Answer like success so scrapers learn nothing; drop the events.
  if (!originOK) return new Response(null, { status: 204 });

  const sentAtRaw = parsed.sentAt || url.searchParams.get("sent_at") || "";
  const sentAt = sentAtRaw ? Date.parse(sentAtRaw) : 0;
  const meta = {
    receivedAt,
    sentAt: Number.isFinite(sentAt) ? sentAt : 0,
    userAgent: request.headers.get("User-Agent") || "",
    country: request.cf?.country || request.headers.get("CF-IPCountry") || "",
  };
  const rows = [];
  for (const ev of parsed.events) {
    try {
      rows.push(normalize(ev, proj.appId, meta));
    } catch {
      // Invalid events are dropped, like the Go collector's dead-letter path.
    }
  }
  try {
    const d = db(env);
    await ensureSchema(d);
    const off = tzOffset(env);
    if (proj.ownerId && (await overQuota(d, proj.ownerId, receivedAt, off))) {
      return text(402, "monthly event quota reached", cors);
    }
    await insertRows(d, proj.appId, rows);
    if (proj.ownerId) await addUsage(d, proj.ownerId, rows.length, receivedAt, off).catch((e) => console.error("usage failed", e && e.message));
    // Now and then, delete rows past the retention period.
    if (Math.random() < 0.005) waitUntil(store.deleteOld(d, proj.appId, proj.retentionDays, receivedAt).catch(() => {}));
  } catch (e) {
    console.error("insert failed", e && e.message);
    return text(503, "temporarily unavailable", { "Retry-After": "5", ...cors });
  }
  return new Response(null, { status: 204, headers: cors });
}

// ---- Dashboard API -------------------------------------------------------------

class BadRequest extends Error {}

// Dashboard answers are cached twice: in memory per isolate, and in the api_cache table that every isolate shares
// (one row read per hit). D1's free plan counts rows read (5M a day) and every miss scans the range's events again,
// so a dashboard opened often (or served by many isolates) must not recompute each time. Seconds per route; live
// stays in memory only.
const cache = new Map();
const inflight = new Map(); // cache key -> promise of the answer body being computed now (null if none came)
export const TTL = {
  overview: 300, trend: 300, breakdown: 300, events: 600, funnel: 300, retention: 3600,
  live: 3, quota: 600, seo: 600, vitals: 900, insights: 1800, sources: 600, hours: 600, shop: 1800, foryou: 1800, notebook: 1800,
};
const SHARED_MIN_TTL = 60;

// Daily read budget. The longer TTLs above can't stop a busy day (many dashboard loads, many date ranges) from using
// up D1's 5M rows, and once that happens every read fails until 00:00 UTC. So the rows each computed answer read are
// added up per UTC day (the day D1 counts), and the more has been spent the older an answer may be reused:
export const BUDGET = {
  soft: 2_000_000, // from here an expired answer up to softAge old is served again
  hard: 3_500_000, // from here any stored answer is served
  stop: 4_300_000, // from here nothing new is computed (room is left for ingest and the other tabs)
  softAge: 3_600_000,
};
const KEEP_STALE_MS = 2 * 86_400_000;
export const readsKey = (now) => `reads:${new Date(now).toISOString().slice(0, 10)}`;
const QUOTA_MSG = "โควตาอ่านฐานข้อมูลของวันนี้ใกล้หมด/หมดแล้ว ข้อมูลจะกลับมาหลัง 07:00 น. (เวลาไทย)";

async function spentToday(d, now) {
  const row = await d.prepare("SELECT v FROM meta WHERE k = ?").bind(readsKey(now)).first();
  return Number(row?.v) || 0;
}
const addSpent = (d, rows, now) => d.prepare(
  "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = CAST(v AS INTEGER) + CAST(excluded.v AS INTEGER)",
).bind(readsKey(now), String(rows)).run();

// For tests: forget the in-memory cache, like a fresh isolate.
export function resetMemoryCache() {
  cache.clear();
}

// meter wraps a D1 binding and adds up the rows each query read (D1 reports it in meta.rows_read), so each answer
// can say what it cost in the X-Rows-Read header.
function meter(d) {
  const m = { rows: 0 };
  const wrap = (st) => ({
    bind: (...a) => wrap(st.bind(...a)),
    all: async () => {
      const res = await st.all();
      m.rows += Number(res?.meta?.rows_read) || 0;
      return res;
    },
    first: (...a) => st.first(...a),
    run: (...a) => st.run(...a),
  });
  m.db = { prepare: (sql) => wrap(d.prepare(sql)), batch: (x) => d.batch(x) };
  return m;
}

function intParam(q, name, def, lo, hi, msg) {
  const s = q.get(name);
  if (s == null || s === "") return def;
  const v = Number(s);
  if (!Number.isInteger(v) || v < lo || v > hi) throw new BadRequest(msg);
  return v;
}

export async function handleApi(request, env, now = Date.now(), waitUntil = (p) => p.catch(() => {})) {
  const url = new URL(request.url);
  const route = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  if (route === "admin" || route.startsWith("admin/")) return handleAdmin(request, env, route.slice(6), now);
  if (route.startsWith("account/")) return handleAccount(request, env, route.slice(8), now);
  if (route === "youtube/callback") return youtubeCallback(request, env, now);
  if (route === "cron") return handleCron(request, env, now);
  const sc = /^social\/(facebook|threads|instagram|tiktok)\/callback$/.exec(route);
  if (sc) return socialCallback(request, env, sc[1], now);
  const key = request.headers.get("X-Read-Key") || url.searchParams.get("key") || "";
  const proj = key ? await byReadKey(env, key) : null;
  if (!proj) return json(401, { error: "invalid read key" });
  const off = tzOffset(env);

  if (route === "config") {
    return json(200, { app_id: proj.appId, name: proj.name, write_key: proj.writeKey, collector_url: url.origin, timezone: tzLabel(off) });
  }
  if (route === "google" || route === "google/sync") return handleGoogle(request, env, route, proj, off, now, waitUntil);
  if (route === "youtube" || route === "youtube/sync") return handleYouTube(request, env, route, proj, off, now, waitUntil);
  if (route === "social" || route === "social/sync") return handleSocial(request, env, route, proj, off, now, waitUntil);
  if (route === "security") {
    if (request.method !== "GET") return json(405, { error: "use GET (saving a round needs the admin key: PUT /api/admin/security/{app_id})" });
    try {
      return json(200, { data: await security.report(db(env), proj.appId), computed_at: new Date(now).toISOString() });
    } catch (e) {
      console.error("security failed", e && e.message);
      return json(e.status || 500, { error: e.status ? e.message : "query failed" });
    }
  }
  if (!TTL[route]) return json(404, { error: "not found" });

  const q = new URLSearchParams(url.searchParams);
  q.delete("key");
  q.sort();
  const ck = `${proj.appId}|${route}?${q}`;
  const hdr = (x, extra = {}) => ({ "Content-Type": "application/json", "X-Cache": x, ...extra });
  const hit = cache.get(ck);
  if (hit && hit.exp > now) return new Response(hit.body, { headers: hdr("hit") });
  // The same question already being worked out in this isolate (a dashboard reloaded or a filter clicked again
  // while its answers were still being computed) waits for that answer instead of reading the events again:
  // on 2027-01-02 one 5-minute burst ran the same breakdown 52 times and read 1.1M rows.
  const running = inflight.get(ck);
  if (running) {
    const body = await running;
    if (body) return new Response(body, { headers: hdr("wait") });
  }
  let finish;
  inflight.set(ck, new Promise((r) => (finish = r)));
  let answer = null;
  try {
    const res = await answerMiss(request, env, now, waitUntil, route, url, proj, off, ck, hdr);
    answer = res.answer;
    return res.response;
  } finally {
    inflight.delete(ck);
    finish(answer);
  }
}

// Lock for one answer being computed: taken if free or older than LOCK_MS (a crashed compute can't block for long).
export const LOCK_MS = 30_000;
const LOCK_POLLS = 24, LOCK_POLL_MS = 500;
const lockKey = (ck) => "lock:" + ck;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function takeLock(d, ck, now) {
  try {
    const res = await d.prepare(
      "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE CAST(meta.v AS INTEGER) < ?",
    ).bind(lockKey(ck), String(now + LOCK_MS), now).run();
    return Number(res?.meta?.changes) > 0;
  } catch {
    return null; // no lock: just compute
  }
}

async function answerMiss(request, env, now, waitUntil, route, url, proj, off, ck, hdr) {
  const R = (response, answer = null) => ({ response, answer });
  const shared = TTL[route] >= SHARED_MIN_TTL;
  let data;
  let m;
  try {
    const d = db(env);
    await ensureSchema(d);
    let old = null;
    if (shared) {
      const row = await d.prepare("SELECT body, exp FROM api_cache WHERE k = ?").bind(ck).first().catch(() => null);
      if (row && row.exp > now) {
        cache.set(ck, { body: row.body, exp: Math.min(row.exp, now + TTL[route] * 1000) });
        return R(new Response(row.body, { headers: hdr("shared") }), row.body);
      }
      old = row;
    }
    // The quota card reads a few rows and is most needed when the budget is nearly spent, so it is never held back.
    const spent = route === "quota" ? 0 : await spentToday(d, now);
    if (old) {
      const age = now - (old.exp - TTL[route] * 1000);
      if (spent >= BUDGET.hard || (spent >= BUDGET.soft && age < BUDGET.softAge)) {
        return R(new Response(old.body, { headers: hdr("stale") }));
      }
    }
    if (spent >= BUDGET.stop) return R(json(503, { error: QUOTA_MSG }));
    // Another isolate may be working out this very answer right now (requests of one page load are spread over
    // isolates, so the in-memory wait above can't see it). A short lock row in meta says so: then poll the shared
    // cache for its answer (one row read each) instead of reading the events again.
    if (shared) {
      const held = await takeLock(d, ck, now);
      if (held === false) {
        for (let i = 0; i < LOCK_POLLS; i++) {
          await sleep(LOCK_POLL_MS);
          const row = await d.prepare("SELECT body, exp FROM api_cache WHERE k = ?").bind(ck).first().catch(() => null);
          if (row && row.exp > now) return R(new Response(row.body, { headers: hdr("wait") }), row.body);
        }
      }
    }
    m = meter(d);
    data = await compute(route, url.searchParams, m.db, proj.appId, off, now, { env, proj });
  } catch (e) {
    if (e instanceof BadRequest) return R(json(400, { error: e.message }));
    console.error("query failed", route, e && e.message);
    if (/exceeded|quota|daily (row|read)|rows read limit/i.test((e && e.message) || "")) return R(json(503, { error: QUOTA_MSG }));
    return R(json(e.status || 500, { error: e.status ? e.message : "query failed" }));
  }
  // Count what this answer cost (skipping tiny reads, so live polling doesn't write a row every few seconds).
  if (m.rows >= 1000) waitUntil(addSpent(env.DB, m.rows, now).catch((e) => console.error("budget save failed", e && e.message)));
  const body = JSON.stringify({ data, computed_at: new Date(now).toISOString() });
  const exp = now + TTL[route] * 1000;
  if (cache.size > 2000) cache.clear();
  cache.set(ck, { body, exp });
  if (shared) {
    const d = env.DB;
    const save = d.prepare("INSERT OR REPLACE INTO api_cache (k, body, exp) VALUES (?, ?, ?)").bind(ck, body, exp).run()
      .then(() => d.prepare("DELETE FROM meta WHERE k = ?").bind(lockKey(ck)).run())
      .then(() => (Math.random() < 0.02 ? d.prepare("DELETE FROM api_cache WHERE exp < ?").bind(now - KEEP_STALE_MS).run() : null));
    waitUntil(save.catch((e) => console.error("cache save failed", e && e.message)));
  }
  return R(new Response(body, { headers: hdr("miss", { "X-Rows-Read": String(m.rows) }) }), body);
}

// geoAud adds a country filter to aud ("real:TH", "all:-TH"); anything but an optional "-" and two letters is refused.
export function geoAud(aud, geo) {
  if (!geo) return aud;
  const g = String(geo).toUpperCase();
  if (!/^-?[A-Z]{2}$/.test(g)) throw new BadRequest("geo must be a country code like TH, or -TH for every other country");
  return `${aud}:${g}`;
}

async function compute(route, q, d, appId, off, now, ctx = {}) {
  const days = () => intParam(q, "days", 30, 1, 400, "days must be 1..400");
  // Real visitors by default; aud=all also counts bots and the site's own traffic.
  // geo=TH keeps visitors' events from Thailand, geo=-TH from other countries (any two-letter code works).
  const aud = geoAud(q.get("aud") === "all" ? "all" : "real", q.get("geo"));
  switch (route) {
    case "overview": {
      const r = daysRange(now, days(), off);
      const [current, prev, active] = await Promise.all([
        store.overview(d, appId, r, aud), store.overview(d, appId, previous(r), aud), store.activeNow(d, appId, now, aud),
      ]);
      return { current, previous: prev, active_now: active };
    }
    case "trend": {
      const r = daysRange(now, days(), off);
      return store.trend(d, appId, r, q.get("event") || "", q.get("interval") === "hour" ? "hour" : "day", off, aud);
    }
    case "breakdown": {
      const r = daysRange(now, days(), off);
      const dim = q.get("dim") || "";
      if (!store.DIMENSIONS[dim]) throw new BadRequest("unknown dim");
      let limit = Number(q.get("limit"));
      if (!Number.isInteger(limit) || limit <= 0 || limit > 100) limit = 10;
      return store.breakdown(d, appId, r, dim, q.get("event") || "", limit, aud);
    }
    case "events":
      return store.eventNames(d, appId, daysRange(now, days(), off), 100, aud);
    case "funnel": {
      const r = daysRange(now, days(), off);
      const steps = (q.get("steps") || "").split(",").map((s) => s.trim()).filter(Boolean);
      if (steps.length < 2 || steps.length > 8) throw new BadRequest("steps: give 2 to 8 comma-separated event names");
      const window = intParam(q, "window", 86400, 60, 30 * 86400, "window must be 60..2592000 seconds");
      return store.funnel(d, appId, r, steps, window, aud);
    }
    case "retention":
      return store.retention(d, appId, now, intParam(q, "weeks", 8, 2, 26, "weeks must be 2..26"), off, aud);
    case "live": {
      let limit = Number(q.get("limit"));
      if (!Number.isInteger(limit) || limit <= 0 || limit > 200) limit = 30;
      const [events, active] = await Promise.all([store.live(d, appId, now, limit, aud), store.activeNow(d, appId, now, aud)]);
      return { events, active_now: active };
    }
    case "quota": {
      // Free-plan usage meter: Firebase + D1 from their own APIs when set up, else gstats' own counters.
      const ids = (await allProjects(ctx.env).catch(() => [])).map((p) => p.appId);
      const own = await quota.ownCounters(d, ids, appId, now, readsKey(now));
      return quota.report(ctx.env, ctx.proj, now, own);
    }
    case "seo": {
      const r = daysRange(now, days(), off);
      const [cur, prev] = await Promise.all([store.visits(d, appId, r, off, aud), store.visits(d, appId, previous(r), off, aud)]);
      return buildSEO(cur, prev, r, off);
    }
    case "sources": {
      const by = q.get("by") || "source";
      if (!["source", "country", "device", "lang"].includes(by)) throw new BadRequest("by must be source, country, device or lang");
      return store.sources(d, appId, daysRange(now, days(), off), by, off, aud);
    }
    case "hours":
      return store.hours(d, appId, daysRange(now, days(), off), q.get("event") || "", off, aud, q.get("touched") === "1");
    case "shop":
      return store.shopEffect(d, appId, daysRange(now, days(), off), off, aud);
    case "foryou":
      return store.forYou(d, appId, daysRange(now, days(), off), off, aud);
    case "notebook":
      return store.notebook(d, appId, daysRange(now, days(), off), off, aud);
    case "vitals":
      return store.vitals(d, appId, daysRange(now, days(), off), aud);
    case "insights": {
      const n = days();
      const r = daysRange(now, n, off);
      const p = previous(r);
      const [cur, prev, vc, vp, vitals, eventsCur, eventsPrev, daily, cohorts] = await Promise.all([
        store.overview(d, appId, r, aud), store.overview(d, appId, p, aud),
        store.visits(d, appId, r, off, aud), store.visits(d, appId, p, off, aud),
        store.vitals(d, appId, r, aud),
        store.breakdown(d, appId, r, "event", "", 100, aud), store.breakdown(d, appId, p, "event", "", 100, aud),
        store.trend(d, appId, daysRange(now, 9, off), "", "day", off, aud),
        store.retention(d, appId, now, 5, off, aud),
      ]);
      return buildInsights({
        days: n, cur, prev, seo: buildSEO(vc, vp, r, off), vitals, eventsCur, eventsPrev,
        daily: daily.slice(0, -1), // drop today, which is not over yet
        cohorts,
      });
    }
  }
  throw new BadRequest("unknown route");
}

// ---- Daily auto sync (no key) ----------------------------------------------------

// POST /api/cron: an outside scheduler (the GitHub Actions workflow in
// .github/workflows/gstats-cron.yml) calls this so the numbers are pulled every
// day even when nobody opens the dashboard. Each call runs at most one sync
// that is due (same 6-hour rule as opening a tab), so it is safe to leave
// public: calling it more often does nothing extra. It returns how many jobs
// are still due so the caller knows to call again.
export async function cronJobs(env, now) {
  const d = db(env);
  const jobs = [];
  const sa = google.serviceAccount(env);
  if (sa && !sa.error) {
    for (const l of await google.allLinks(d)) if (google.due(l, now)) jobs.push({ name: `google #${l.app_id}`, at: l.synced_at, run: () => google.syncProject(env, l.app_id, now) });
  }
  if (youtube.oauthClient(env)) {
    for (const l of await youtube.allLinks(d)) if (youtube.due(l, now)) jobs.push({ name: `youtube #${l.app_id}`, at: l.synced_at, run: () => youtube.syncProject(env, l.app_id, now) });
  }
  for (const l of await social.allLinks(d)) {
    if (social.client(env, l.provider) && social.due(l, now)) jobs.push({ name: `${l.provider} #${l.app_id}`, at: l.synced_at, run: () => social.syncProject(env, l.app_id, l.provider, now) });
  }
  // A link that has never synced and keeps failing stays due; run it last so
  // it cannot block the others.
  return jobs.sort((a, b) => (a.at ? 0 : 1) - (b.at ? 0 : 1));
}

async function handleCron(request, env, now) {
  if (request.method !== "POST") return json(405, { error: "use POST" });
  try {
    const jobs = await cronJobs(env, now);
    const job = jobs[0];
    let error = "";
    if (job) {
      try {
        const link = await job.run();
        error = link?.error || "";
      } catch (e) {
        error = (e && e.message) || "sync failed";
      }
    }
    return json(200, { data: { done: job ? job.name : null, error, remaining: Math.max(0, jobs.length - 1) } });
  } catch (e) {
    console.error("cron failed", e && e.message);
    return json(500, { error: "cron failed" });
  }
}

// ---- Google Search Console and GA4 (read key) ---------------------------------

// GET /api/google?days=N: stored Search Console and GA4 numbers, and a sync in
// the background when one is due. POST /api/google/sync: sync now (at most
// every 10 minutes, or one backfill chunk at a time) and return the status.
async function handleGoogle(request, env, route, proj, off, now, waitUntil) {
  try {
    const d = db(env);
    await google.ensureGoogle(d);
    const link = await google.getLink(d, proj.appId);
    const canSync = google.serviceAccount(env) && !google.serviceAccount(env).error;
    if (route === "google/sync") {
      if (request.method !== "POST") return json(405, { error: "use POST" });
      let after = link;
      if (canSync && google.due(link, now, google.MANUAL_EVERY_MS)) after = await google.syncProject(env, proj.appId, now);
      return json(200, { data: google.statusOf(env, after, now) });
    }
    const q = new URL(request.url).searchParams;
    const days = intParam(q, "days", 30, 1, 400, "days must be 1..400");
    if (canSync && google.due(link, now) && !google.needsBackfill(link, now)) {
      waitUntil(google.syncProject(env, proj.appId, now).catch((e) => console.error("google sync failed", e && e.message)));
    }
    return json(200, { data: await google.report(env, proj.appId, daysRange(now, days, off), off, now), computed_at: new Date(now).toISOString() });
  } catch (e) {
    if (e instanceof BadRequest) return json(400, { error: e.message });
    if (e instanceof google.GoogleError) return json(e.status, { error: e.message });
    console.error("google failed", e && e.message);
    return json(500, { error: "query failed" });
  }
}

// ---- YouTube (read key) ----------------------------------------------------------

// GET /api/youtube?days=N: stored channel numbers, and a sync in the
// background when one is due. POST /api/youtube/sync: sync now (at most every
// 10 minutes, or right away while the first sync has not finished).
async function handleYouTube(request, env, route, proj, off, now, waitUntil) {
  try {
    const d = db(env);
    await youtube.ensureYouTube(d);
    const link = await youtube.getLink(d, proj.appId);
    const canSync = !!youtube.oauthClient(env);
    if (route === "youtube/sync") {
      if (request.method !== "POST") return json(405, { error: "use POST" });
      let after = link;
      if (canSync && link && (!link.synced_at || youtube.due(link, now, youtube.MANUAL_EVERY_MS))) after = await youtube.syncProject(env, proj.appId, now);
      return json(200, { data: youtube.statusOf(env, after, now) });
    }
    const q = new URL(request.url).searchParams;
    const days = intParam(q, "days", 30, 1, 400, "days must be 1..400");
    if (canSync && link && link.synced_at && youtube.due(link, now)) {
      waitUntil(youtube.syncProject(env, proj.appId, now).catch((e) => console.error("youtube sync failed", e && e.message)));
    }
    return json(200, { data: await youtube.report(env, proj.appId, daysRange(now, days, off), off, now), computed_at: new Date(now).toISOString() });
  } catch (e) {
    if (e instanceof BadRequest) return json(400, { error: e.message });
    if (e instanceof youtube.YouTubeError) return json(e.status, { error: e.message });
    console.error("youtube failed", e && e.message);
    return json(500, { error: "query failed" });
  }
}

// GET /api/youtube/callback: Google sends the channel owner back here after
// they allow access. The signed state says which project to link.
async function youtubeCallback(request, env, now) {
  const url = new URL(request.url);
  const back = (q) => new Response(null, { status: 302, headers: { Location: "/admin.html?" + new URLSearchParams(q) + "#youtube", "Cache-Control": "no-store" } });
  if (url.searchParams.get("error")) return back({ youtube_error: "ไม่ได้อนุญาตให้เข้าถึงช่อง (" + url.searchParams.get("error") + ")" });
  try {
    db(env);
    await youtube.ensureYouTube(env.DB);
    const r = await youtube.finishConnect(env, url.origin, url.searchParams.get("code") || "", url.searchParams.get("state") || "", now);
    try {
      await youtube.syncProject(env, r.appId, now);
    } catch {}
    return back({ youtube: "ok", channel: r.title });
  } catch (e) {
    console.error("youtube connect failed", e && e.message);
    return back({ youtube_error: e instanceof youtube.YouTubeError ? e.message : "เชื่อมช่องไม่สำเร็จ" });
  }
}

// ---- Facebook Page and Threads (read key) -----------------------------------------

// GET /api/social?days=N: stored Page and Threads numbers, with a background
// sync when one is due. POST /api/social/sync: sync both now (at most every
// 10 minutes, or right away while the first sync has not finished).
async function handleSocial(request, env, route, proj, off, now, waitUntil) {
  try {
    const d = db(env);
    await social.ensureSocial(d);
    const links = await Promise.all(social.PROVIDERS.map(async (p) => [p, await social.getLink(d, proj.appId, p)]));
    if (route === "social/sync") {
      if (request.method !== "POST") return json(405, { error: "use POST" });
      const out = {};
      for (const [p, link] of links) {
        let after = link;
        if (social.client(env, p) && link && (!link.synced_at || social.due(link, now, social.MANUAL_EVERY_MS))) after = await social.syncProject(env, proj.appId, p, now);
        out[p] = social.statusOf(env, p, after, now);
      }
      return json(200, { data: out });
    }
    const q = new URL(request.url).searchParams;
    const days = intParam(q, "days", 30, 1, 400, "days must be 1..400");
    for (const [p, link] of links) {
      if (social.client(env, p) && link && link.synced_at && social.due(link, now)) {
        waitUntil(social.syncProject(env, proj.appId, p, now).catch((e) => console.error(p + " sync failed", e && e.message)));
      }
    }
    return json(200, { data: await social.report(env, proj.appId, daysRange(now, days, off), off, now), computed_at: new Date(now).toISOString() });
  } catch (e) {
    if (e instanceof BadRequest) return json(400, { error: e.message });
    if (e instanceof social.SocialError) return json(e.status, { error: e.message });
    console.error("social failed", e && e.message);
    return json(500, { error: "query failed" });
  }
}

// GET /api/social/{provider}/callback: Meta sends the owner back here.
async function socialCallback(request, env, provider, now) {
  const url = new URL(request.url);
  const back = (q) => new Response(null, { status: 302, headers: { Location: "/admin.html?" + new URLSearchParams(q) + "#social", "Cache-Control": "no-store" } });
  if (url.searchParams.get("error")) {
    return back({ social_error: "ไม่ได้อนุญาตให้เข้าถึง (" + (url.searchParams.get("error_description") || url.searchParams.get("error")) + ")" });
  }
  try {
    db(env);
    const r = await social.finishConnect(env, url.origin, provider, url.searchParams.get("code") || "", url.searchParams.get("state") || "", now);
    try {
      await social.syncProject(env, r.appId, provider, now);
    } catch {}
    return back({ social: provider, account: r.name });
  } catch (e) {
    console.error(provider + " connect failed", e && e.message);
    return back({ social_error: e instanceof social.SocialError ? e.message : "เชื่อมไม่สำเร็จ" });
  }
}

function clearCache(appId, d) {
  for (const k of cache.keys()) if (k.startsWith(appId + "|")) cache.delete(k);
  // "}" sorts right after "|", so this range holds every shared key of the project.
  if (d) return d.prepare("DELETE FROM api_cache WHERE k >= ? AND k < ?").bind(appId + "|", appId + "}").run().catch(() => {});
}

// ---- Admin: list, add and edit projects (needs the ADMIN_KEY secret) -----------

const publicProject = (p) => ({
  app_id: p.appId, name: p.name || "", write_key: p.writeKey, read_key: p.readKey,
  origins: p.origins, retention_days: p.retentionDays, source: p.source, editable: p.source === "db",
});

// Wrong admin keys per IP (per isolate): at most 10 tries in 10 minutes, so the key can't be guessed by brute force.
const adminFails = new Map();
function adminLocked(ip, now) {
  const a = adminFails.get(ip);
  return !!a && a.reset > now && a.n >= 10;
}
function adminFailed(ip, now) {
  if (adminFails.size > 10_000) adminFails.clear();
  const a = adminFails.get(ip);
  if (!a || a.reset <= now) adminFails.set(ip, { n: 1, reset: now + 10 * 60_000 });
  else a.n++;
}

async function handleAdmin(request, env, sub, now = Date.now()) {
  if (!env.ADMIN_KEY) return json(503, { error: "ยังไม่ได้ตั้ง ADMIN_KEY (Settings > Variables and Secrets)" });
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  if (adminLocked(ip, now)) return json(429, { error: "ลองหลายครั้งเกินไป รอสักครู่แล้วลองใหม่" });
  if (!sameKey(String(env.ADMIN_KEY).trim(), request.headers.get("X-Admin-Key") || "")) { adminFailed(ip, now); return json(401, { error: "รหัสผู้ดูแลไม่ถูกต้อง" }); }
  try {
    db(env);
    if (sub === "projects" && request.method === "GET") {
      return json(200, { data: (await allProjects(env)).map(publicProject) });
    }
    if (sub === "projects" && request.method === "POST") {
      return json(201, { data: publicProject(await createProject(env, await request.json().catch(() => ({})))) });
    }
    const m = /^projects\/(\d+)$/.exec(sub);
    if (m && request.method === "PATCH") {
      return json(200, { data: publicProject(await updateProject(env, Number(m[1]), await request.json().catch(() => ({})))) });
    }
    // Security check rounds: GET the latest, PUT one round (same date = update), DELETE one by date.
    const msec = /^security\/(\d+)(?:\/(\d{4}-\d{2}-\d{2}))?$/.exec(sub);
    if (msec) {
      const appId = Number(msec[1]);
      if (!(await allProjects(env)).some((p) => p.appId === appId)) throw new AdminError(404, "ไม่พบโปรเจกต์");
      if (!msec[2] && request.method === "GET") return json(200, { data: await security.latestRound(db(env), appId) });
      if (!msec[2] && request.method === "PUT") {
        try {
          return json(200, { data: await security.saveRound(db(env), appId, await request.json().catch(() => null), now) });
        } catch (e) {
          if (e instanceof security.SecurityError) throw new AdminError(400, e.message);
          throw e;
        }
      }
      if (msec[2] && request.method === "DELETE") {
        if (!(await security.deleteRound(db(env), appId, msec[2]))) throw new AdminError(404, "ไม่พบรอบตรวจวันนั้น");
        return json(200, { data: { deleted: msec[2] } });
      }
    }
    if (sub === "google" && request.method === "GET") {
      const links = new Map((await google.allLinks(db(env))).map((l) => [l.app_id, l]));
      const projects = await allProjects(env);
      const st = google.statusOf(env, null, now);
      return json(200, { data: {
        service_account: st.service_account, setup_error: st.setup_error,
        projects: projects.map((p) => ({ app_id: p.appId, name: p.name || "", ...google.statusOf(env, links.get(p.appId), now) })),
      } });
    }
    const mg = /^google\/(\d+)(\/sync)?$/.exec(sub);
    if (mg && !mg[2] && request.method === "PUT") {
      const appId = Number(mg[1]);
      if (!(await allProjects(env)).some((p) => p.appId === appId)) throw new AdminError(404, "ไม่พบโปรเจกต์");
      let link = await google.setLink(db(env), appId, await request.json().catch(() => ({})));
      // Try right away, so a missing permission shows up now.
      if (google.serviceAccount(env) && !google.serviceAccount(env).error && (link.gsc_site || link.ga4_property)) {
        link = await google.syncProject(env, appId, now);
      }
      await clearCache(appId, env.DB);
      return json(200, { data: { app_id: appId, ...google.statusOf(env, link, now) } });
    }
    if (mg && mg[2] && request.method === "POST") {
      const appId = Number(mg[1]);
      const link = await google.syncProject(env, appId, now);
      if (!link) throw new AdminError(404, "โปรเจกต์นี้ยังไม่ได้เชื่อม Google");
      await clearCache(appId, env.DB);
      return json(200, { data: { app_id: appId, ...google.statusOf(env, link, now) } });
    }
    // For an outside scheduler (e.g. a GitHub Actions cron): sync what is due.
    if (sub === "google/sync" && request.method === "POST") {
      const done = [];
      for (const l of await google.allLinks(db(env))) {
        if (done.length >= 3) break; // keep one request short; call again for more
        if (google.due(l, now)) done.push((await google.syncProject(env, l.app_id, now).catch(() => null))?.app_id ?? l.app_id);
      }
      return json(200, { data: { synced: done } });
    }
    if (sub === "youtube" && request.method === "GET") {
      const links = new Map((await youtube.allLinks(db(env))).map((l) => [l.app_id, l]));
      const projects = await allProjects(env);
      return json(200, { data: {
        ready: !!youtube.oauthClient(env),
        redirect_uri: youtube.redirectUri(new URL(request.url).origin),
        projects: projects.map((p) => ({ app_id: p.appId, name: p.name || "", ...youtube.statusOf(env, links.get(p.appId), now) })),
      } });
    }
    const my = /^youtube\/(\d+)(\/connect|\/sync)?$/.exec(sub);
    if (my) {
      const appId = Number(my[1]);
      if (!(await allProjects(env)).some((p) => p.appId === appId)) throw new AdminError(404, "ไม่พบโปรเจกต์");
      await youtube.ensureYouTube(db(env));
      if (my[2] === "/connect" && request.method === "POST") {
        return json(200, { data: { url: await youtube.authUrl(env, new URL(request.url).origin, appId, now) } });
      }
      if (my[2] === "/sync" && request.method === "POST") {
        const link = await youtube.syncProject(env, appId, now);
        if (!link) throw new AdminError(404, "โปรเจกต์นี้ยังไม่ได้เชื่อม YouTube");
        return json(200, { data: { app_id: appId, ...youtube.statusOf(env, link, now) } });
      }
      if (!my[2] && request.method === "DELETE") {
        await youtube.unlink(env, appId);
        return json(200, { data: { app_id: appId, ...youtube.statusOf(env, null, now) } });
      }
    }
    if (sub === "social" && request.method === "GET") {
      const all = await social.allLinks(db(env));
      const projects = await allProjects(env);
      const origin = new URL(request.url).origin;
      const rows = [];
      for (const p of projects) {
        const row = { app_id: p.appId, name: p.name || "" };
        for (const pr of social.PROVIDERS) {
          const link = all.find((l) => l.app_id === p.appId && l.provider === pr);
          row[pr] = social.statusOf(env, pr, link, now);
          if (pr === "facebook" && link) row[pr].pages = await social.pages(env, link);
        }
        rows.push(row);
      }
      return json(200, { data: {
        ready: Object.fromEntries(social.PROVIDERS.map((pr) => [pr, !!social.client(env, pr)])),
        redirect_uri: Object.fromEntries(social.PROVIDERS.map((pr) => [pr, social.redirectUri(origin, pr)])),
        projects: rows,
      } });
    }
    const ms = /^social\/(facebook|threads|instagram|tiktok)\/(\d+)(\/connect|\/sync|\/page)?$/.exec(sub);
    if (ms) {
      const provider = ms[1];
      const appId = Number(ms[2]);
      if (!(await allProjects(env)).some((p) => p.appId === appId)) throw new AdminError(404, "ไม่พบโปรเจกต์");
      await social.ensureSocial(db(env));
      const done = (link) => json(200, { data: { app_id: appId, ...social.statusOf(env, provider, link, now) } });
      if (ms[3] === "/connect" && request.method === "POST") {
        return json(200, { data: { url: await social.authUrl(env, new URL(request.url).origin, provider, appId, now) } });
      }
      if (ms[3] === "/sync" && request.method === "POST") {
        const link = await social.syncProject(env, appId, provider, now);
        if (!link) throw new AdminError(404, "โปรเจกต์นี้ยังไม่ได้เชื่อม");
        return done(link);
      }
      if (ms[3] === "/page" && provider === "facebook" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        await social.choosePage(env, appId, body.page_id);
        return done(await social.syncProject(env, appId, provider, now));
      }
      if (!ms[3] && request.method === "DELETE") {
        await social.unlink(env, appId, provider);
        return done(null);
      }
    }
    if (sub === "users" && request.method === "GET") {
      const d = db(env);
      await d.batch(ACCOUNTS_SCHEMA.map((q) => d.prepare(q)));
      const month = monthOf(Date.now(), tzOffset(env));
      const res = await d.prepare(
        `SELECT u.id, u.email, u.event_quota AS quota, u.created_at, COALESCE(g.events, 0) AS used,
                (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id) AS projects
         FROM users u LEFT JOIN usage g ON g.owner_id = u.id AND g.month = ?
         ORDER BY used DESC, u.id LIMIT 500`,
      ).bind(month).all().catch(() => ({ results: [] }));
      return json(200, { data: { month, users: res.results || [] } });
    }
    const mu = /^users\/(\d+)$/.exec(sub);
    if (mu && request.method === "PATCH") {
      const body = await request.json().catch(() => ({}));
      const q = Number(body.event_quota);
      if (!Number.isInteger(q) || q < 0 || q > 1e10) throw new AdminError(400, "โควตาต้องเป็นจำนวนเต็ม 0 ขึ้นไป");
      await db(env).prepare("UPDATE users SET event_quota = ? WHERE id = ?").bind(q, Number(mu[1])).run();
      forgetUsage(Number(mu[1]));
      return json(200, { data: { id: Number(mu[1]), event_quota: q } });
    }
    return json(404, { error: "not found" });
  } catch (e) {
    if (e instanceof AdminError || e instanceof google.GoogleError || e instanceof youtube.YouTubeError || e instanceof social.SocialError || e.status) return json(e.status || 400, { error: e.message });
    console.error("admin failed", e && e.message);
    return json(500, { error: "admin failed" });
  }
}
