// YouTube channel import. Unlike Search Console and GA4, YouTube does not let
// a service account read a channel, so the channel owner signs in once with
// Google (OAuth) from the admin page. gstats keeps the refresh token in D1,
// encrypted with a key derived from GOOGLE_OAUTH_CLIENT_SECRET, and pulls:
//   - channel totals (subscribers, views, videos) from the YouTube Data API
//   - daily views, watch time, subscribers, likes, comments and shares, and
//     daily views per traffic source, from the YouTube Analytics API
//   - the top videos of the last 7, 28 and 90 days
// Data is pulled into D1 and served from there, like google.js: a sync runs
// when someone opens the YouTube tab (at most every SYNC_EVERY_MS) or presses
// "sync now", and each sync is a handful of small requests.
import { DAY, localDay, localMidnight } from "./time.js";

export const YOUTUBE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS youtube_links (
    app_id        INTEGER PRIMARY KEY,
    channel_id    TEXT    NOT NULL,
    title         TEXT    NOT NULL DEFAULT '',
    refresh_token TEXT    NOT NULL,             -- encrypted, see seal()
    subscribers   INTEGER NOT NULL DEFAULT 0,
    views         INTEGER NOT NULL DEFAULT 0,
    videos        INTEGER NOT NULL DEFAULT 0,
    top           TEXT    NOT NULL DEFAULT '{}', -- {"7":[...],"28":[...],"90":[...]}
    synced_at     INTEGER NOT NULL DEFAULT 0,
    lock_until    INTEGER NOT NULL DEFAULT 0,
    error         TEXT    NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS yt_daily (
    app_id INTEGER NOT NULL, day TEXT NOT NULL,
    views INTEGER NOT NULL, minutes REAL NOT NULL, subs_gained INTEGER NOT NULL, subs_lost INTEGER NOT NULL,
    likes INTEGER NOT NULL, comments INTEGER NOT NULL, shares INTEGER NOT NULL,
    PRIMARY KEY (app_id, day)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS yt_sources (
    app_id INTEGER NOT NULL, day TEXT NOT NULL, source TEXT NOT NULL,
    views INTEGER NOT NULL, minutes REAL NOT NULL,
    PRIMARY KEY (app_id, day, source)
  ) WITHOUT ROWID`,
];

export const SYNC_EVERY_MS = 6 * 3600_000;
export const MANUAL_EVERY_MS = 10 * 60_000;
const LOCK_MS = 2 * 60_000;
const FIRST_DAYS = 180; // first sync: enough for "90 days vs the 90 before"
const RECENT_DAYS = 7; // later syncs: YouTube revises the last days
const TOP_WINDOWS = [7, 28, 90];
const STATE_TTL_MS = 15 * 60_000;
export const SCOPES = "https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

const ready = new WeakSet();
export async function ensureYouTube(db) {
  if (ready.has(db)) return;
  await db.batch(YOUTUBE_SCHEMA.map((s) => db.prepare(s)));
  ready.add(db);
}

export class YouTubeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// oauthClient returns the OAuth client from the environment, or null.
export function oauthClient(env) {
  const id = String(env.GOOGLE_OAUTH_CLIENT_ID || "").trim();
  const secret = String(env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim();
  return id && secret ? { id, secret } : null;
}

export const redirectUri = (origin) => origin + "/api/youtube/callback";

// ---- Small crypto helpers ------------------------------------------------------

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function unb64url(s) {
  const bin = atob(String(s).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

async function aesKey(secret) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode("gstats-youtube|" + secret));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function seal(secret, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), enc.encode(text));
  return `v1.${b64url(iv)}.${b64url(ct)}`;
}

export async function unseal(secret, sealed) {
  const [v, iv, ct] = String(sealed).split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("bad token");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64url(iv) }, await aesKey(secret), unb64url(ct));
  return new TextDecoder().decode(pt);
}

// The OAuth "state" says which project to link, and is signed with ADMIN_KEY
// so only someone on the admin page can start a link.
export async function makeState(adminKey, appId, now = Date.now()) {
  const body = b64url(enc.encode(JSON.stringify({ a: appId, e: now + STATE_TTL_MS })));
  return `${body}.${await hmac(adminKey, body)}`;
}

export async function readState(adminKey, state, now = Date.now()) {
  const [body, sig] = String(state || "").split(".");
  if (!body || !sig || sig !== (await hmac(adminKey, body))) return null;
  try {
    const j = JSON.parse(new TextDecoder().decode(unb64url(body)));
    return Number.isInteger(j.a) && j.e > now ? j.a : null;
  } catch {
    return null;
  }
}

export async function authUrl(env, origin, appId, now = Date.now()) {
  const c = oauthClient(env);
  if (!c) throw new YouTubeError(503, "ยังไม่ได้ตั้ง GOOGLE_OAUTH_CLIENT_ID และ GOOGLE_OAUTH_CLIENT_SECRET ใน Cloudflare");
  const q = new URLSearchParams({
    client_id: c.id,
    redirect_uri: redirectUri(origin),
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent select_account", // always return a refresh token
    include_granted_scopes: "true",
    state: await makeState(String(env.ADMIN_KEY).trim(), appId, now),
  });
  return "https://accounts.google.com/o/oauth2/v2/auth?" + q;
}

// ---- Google calls --------------------------------------------------------------

async function tokenCall(params) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) {
    if (j.error === "invalid_grant") throw new YouTubeError(401, "สิทธิ์เข้าช่อง YouTube หมดอายุหรือถูกยกเลิก กด \"เชื่อมช่องใหม่\" ในหน้า admin");
    throw new YouTubeError(502, `Google ไม่ให้ token: ${j.error_description || j.error || res.status}`);
  }
  return j;
}

async function getJSON(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new YouTubeError(res.status, explain(res.status, j.error?.message || ""));
  return j;
}

function explain(status, msg) {
  if (status === 403 && /not enabled|has not been used|disabled/i.test(msg)) return `ยังไม่ได้เปิด API ใน Google Cloud: ${msg}`;
  if (status === 401 || status === 403) return `ไม่มีสิทธิ์อ่านช่องนี้ ลองกด "เชื่อมช่องใหม่": ${msg}`;
  if (status === 429) return "Google จำกัดจำนวนครั้ง รอสักครู่แล้วลองใหม่";
  return `YouTube ตอบ ${status}: ${msg}`;
}

const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => dayStr(Date.parse(day + "T00:00:00Z") + n * DAY);

async function analytics(token, params) {
  const q = new URLSearchParams({ ids: "channel==MINE", ...params });
  const j = await getJSON("https://youtubeanalytics.googleapis.com/v2/reports?" + q, token);
  return j.rows || [];
}

// ---- Links -----------------------------------------------------------------------

export async function getLink(db, appId) {
  await ensureYouTube(db);
  return db.prepare("SELECT * FROM youtube_links WHERE app_id = ?").bind(appId).first();
}

export async function allLinks(db) {
  await ensureYouTube(db);
  return (await db.prepare("SELECT * FROM youtube_links ORDER BY app_id").all()).results || [];
}

export async function unlink(env, appId) {
  const db = env.DB;
  const link = await getLink(db, appId);
  if (link) {
    // Give the permission back to the owner too (best effort).
    const c = oauthClient(env);
    if (c) {
      try {
        const rt = await unseal(c.secret, link.refresh_token);
        await fetch("https://oauth2.googleapis.com/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: rt }) });
      } catch {}
    }
  }
  await db.batch(["youtube_links", "yt_daily", "yt_sources"].map((t) => db.prepare(`DELETE FROM ${t} WHERE app_id = ?`).bind(appId)));
}

// finishConnect runs on Google's redirect back: it trades the code for a
// refresh token, finds the channel and saves the link. Linking another
// channel to the same project clears the old channel's numbers.
export async function finishConnect(env, origin, code, state, now = Date.now()) {
  const c = oauthClient(env);
  if (!c || !env.ADMIN_KEY) throw new YouTubeError(503, "ยังไม่ได้ตั้งค่า OAuth ใน Cloudflare");
  const appId = await readState(String(env.ADMIN_KEY).trim(), state, now);
  if (appId == null) throw new YouTubeError(400, "ลิงก์เชื่อมช่องหมดอายุ กลับไปหน้า admin แล้วกดใหม่");
  const tok = await tokenCall({ grant_type: "authorization_code", code, client_id: c.id, client_secret: c.secret, redirect_uri: redirectUri(origin) });
  if (!tok.refresh_token) throw new YouTubeError(400, "Google ไม่ส่ง refresh token มา ลองกดเชื่อมใหม่อีกครั้ง");
  const ch = await getJSON("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true", tok.access_token);
  const item = ch.items?.[0];
  if (!item) throw new YouTubeError(404, "บัญชี Google นี้ยังไม่มีช่อง YouTube (ถ้ามีหลายช่อง ให้เลือกช่องตอนล็อกอิน)");
  const db = env.DB;
  const cur = await getLink(db, appId);
  const stmts = [];
  if (cur && cur.channel_id !== item.id) {
    stmts.push(db.prepare("DELETE FROM yt_daily WHERE app_id = ?").bind(appId), db.prepare("DELETE FROM yt_sources WHERE app_id = ?").bind(appId));
  }
  const s = item.statistics || {};
  stmts.push(db.prepare(
    `INSERT INTO youtube_links (app_id, channel_id, title, refresh_token, subscribers, views, videos, top, synced_at, lock_until, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 0, 0, '')
     ON CONFLICT (app_id) DO UPDATE SET channel_id = excluded.channel_id, title = excluded.title, refresh_token = excluded.refresh_token,
       subscribers = excluded.subscribers, views = excluded.views, videos = excluded.videos, top = '{}', synced_at = 0, lock_until = 0, error = ''`,
  ).bind(appId, item.id, item.snippet?.title || "", await seal(c.secret, tok.refresh_token), Number(s.subscriberCount) || 0, Number(s.viewCount) || 0, Number(s.videoCount) || 0));
  await db.batch(stmts);
  return { appId, title: item.snippet?.title || "" };
}

// ---- Sync ------------------------------------------------------------------------

export function due(link, now = Date.now(), every = SYNC_EVERY_MS) {
  if (!link || link.lock_until > now) return false;
  return now - link.synced_at >= every;
}

async function replaceRange(db, table, cols, appId, from, to, rows) {
  const stmts = [db.prepare(`DELETE FROM ${table} WHERE app_id = ? AND day BETWEEN ? AND ?`).bind(appId, from, to)];
  if (rows.length) {
    const pick = cols.map((c, i) => `json_extract(value, '$[${i}]')`).join(", ");
    stmts.push(db.prepare(`INSERT OR REPLACE INTO ${table} (app_id, ${cols.join(", ")}) SELECT ?, ${pick} FROM json_each(?)`)
      .bind(appId, JSON.stringify(rows)));
  }
  await db.batch(stmts);
}

async function topVideos(token, today) {
  const out = {};
  const ids = new Set();
  for (const n of TOP_WINDOWS) {
    const rows = await analytics(token, {
      startDate: addDays(today, -n + 1), endDate: today,
      metrics: "views,estimatedMinutesWatched,likes", dimensions: "video", sort: "-views", maxResults: "10",
    });
    out[n] = rows.map((r) => ({ id: r[0], views: Number(r[1]) || 0, minutes: Number(r[2]) || 0, likes: Number(r[3]) || 0 }));
    out[n].forEach((v) => ids.add(v.id));
  }
  if (ids.size) {
    const j = await getJSON("https://www.googleapis.com/youtube/v3/videos?part=snippet&id=" + [...ids].slice(0, 50).join(","), token);
    const title = new Map((j.items || []).map((v) => [v.id, v.snippet?.title || ""]));
    for (const n of TOP_WINDOWS) out[n].forEach((v) => { v.title = title.get(v.id) || v.id; });
  }
  return out;
}

export async function syncProject(env, appId, now = Date.now()) {
  const db = env.DB;
  await ensureYouTube(db);
  const c = oauthClient(env);
  if (!c) throw new YouTubeError(503, "ยังไม่ได้ตั้ง GOOGLE_OAUTH_CLIENT_ID และ GOOGLE_OAUTH_CLIENT_SECRET ใน Cloudflare");
  const res = await db.prepare("UPDATE youtube_links SET lock_until = ? WHERE app_id = ? AND lock_until < ?").bind(now + LOCK_MS, appId, now).run();
  const link = await getLink(db, appId);
  if (!link) return null;
  if (res?.meta?.changes === 0) return link; // someone else is syncing

  const today = dayStr(now);
  const from = link.synced_at ? addDays(today, -RECENT_DAYS + 1) : addDays(today, -FIRST_DAYS + 1);
  let err = "";
  const set = { subscribers: link.subscribers, views: link.views, videos: link.videos, title: link.title, top: link.top };
  try {
    let rt;
    try {
      rt = await unseal(c.secret, link.refresh_token);
    } catch {
      throw new YouTubeError(401, "อ่าน token ของช่องไม่ได้ (เปลี่ยน client secret?) กด \"เชื่อมช่องใหม่\" ในหน้า admin");
    }
    const token = (await tokenCall({ grant_type: "refresh_token", refresh_token: rt, client_id: c.id, client_secret: c.secret })).access_token;

    const ch = await getJSON("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=" + encodeURIComponent(link.channel_id), token);
    const item = ch.items?.[0];
    if (item) {
      const s = item.statistics || {};
      Object.assign(set, { subscribers: Number(s.subscriberCount) || 0, views: Number(s.viewCount) || 0, videos: Number(s.videoCount) || 0, title: item.snippet?.title || link.title });
    }

    const daily = await analytics(token, {
      startDate: from, endDate: today, dimensions: "day", sort: "day",
      metrics: "views,estimatedMinutesWatched,subscribersGained,subscribersLost,likes,comments,shares",
    });
    await replaceRange(db, "yt_daily", ["day", "views", "minutes", "subs_gained", "subs_lost", "likes", "comments", "shares"], appId, from, today,
      daily.map((r) => [r[0], ...r.slice(1, 8).map((v) => Number(v) || 0)]));

    const sources = await analytics(token, {
      startDate: from, endDate: today, dimensions: "day,insightTrafficSourceType", metrics: "views,estimatedMinutesWatched",
    });
    await replaceRange(db, "yt_sources", ["day", "source", "views", "minutes"], appId, from, today,
      sources.map((r) => [r[0], String(r[1] || "UNKNOWN"), Number(r[2]) || 0, Number(r[3]) || 0]));

    set.top = JSON.stringify(await topVideos(token, today));
  } catch (e) {
    err = e.message || "sync failed";
  }
  await db.prepare("UPDATE youtube_links SET synced_at = ?, lock_until = 0, error = ?, subscribers = ?, views = ?, videos = ?, title = ?, top = ? WHERE app_id = ?")
    .bind(!err || link.synced_at ? now : 0, err.slice(0, 500), set.subscribers, set.views, set.videos, set.title, set.top, appId).run();
  return getLink(db, appId);
}

// ---- Report ----------------------------------------------------------------------

export function statusOf(env, link, now = Date.now()) {
  return {
    ready: !!oauthClient(env),
    linked: !!link,
    channel_id: link?.channel_id || "",
    title: link?.title || "",
    subscribers: link?.subscribers || 0,
    views: link?.views || 0,
    videos: link?.videos || 0,
    synced_at: link?.synced_at ? new Date(link.synced_at).toISOString() : null,
    syncing: !!(link && link.lock_until > now),
    error: link?.error || "",
  };
}

const totalsSQL = `SELECT SUM(views) AS views, SUM(minutes) AS minutes, SUM(subs_gained) AS subs_gained, SUM(subs_lost) AS subs_lost,
  SUM(likes) AS likes, SUM(comments) AS comments, SUM(shares) AS shares FROM yt_daily WHERE app_id = ? AND day BETWEEN ? AND ?`;
const totalsOf = (r) => ({
  views: r?.views || 0, minutes: r?.minutes || 0, subs_gained: r?.subs_gained || 0, subs_lost: r?.subs_lost || 0,
  likes: r?.likes || 0, comments: r?.comments || 0, shares: r?.shares || 0,
});

export async function report(env, appId, r, off, now = Date.now()) {
  const db = env.DB;
  const link = await getLink(db, appId);
  const out = { ...statusOf(env, link, now), totals: null };
  if (!link) return out;
  let from = localDay(r.from, off);
  let to = localDay(r.to - 1, off);
  const n = Math.round((localMidnight(r.to - 1, off) - localMidnight(r.from, off)) / DAY) + 1;
  // YouTube Analytics lags 2-3 days: use the last n days it has.
  const last = (await db.prepare("SELECT MAX(day) AS day FROM yt_daily WHERE app_id = ?").bind(appId).first())?.day || null;
  if (last && last < to) {
    to = last;
    from = addDays(last, -n + 1);
  }
  const pFrom = addDays(from, -n), pTo = addDays(from, -1);
  const srcSQL = `SELECT source, SUM(views) AS views, SUM(minutes) AS minutes FROM yt_sources WHERE app_id = ? AND day BETWEEN ? AND ? GROUP BY source`;
  const [cur, prev, daily, src, prevSrc] = await Promise.all([
    db.prepare(totalsSQL).bind(appId, from, to).first(),
    db.prepare(totalsSQL).bind(appId, pFrom, pTo).first(),
    db.prepare("SELECT day, views, minutes FROM yt_daily WHERE app_id = ? AND day BETWEEN ? AND ? ORDER BY day").bind(appId, from, to).all(),
    db.prepare(srcSQL).bind(appId, from, to).all(),
    db.prepare(srcSQL).bind(appId, pFrom, pTo).all(),
  ]);
  const byDay = new Map((daily.results || []).map((d) => [d.day, d]));
  const trend = [];
  for (let d = from; d <= to; d = addDays(d, 1)) trend.push({ t: d, views: byDay.get(d)?.views || 0, minutes: byDay.get(d)?.minutes || 0 });
  const prevBy = new Map((prevSrc.results || []).map((s) => [s.source, s.views]));
  let top = {};
  try {
    top = JSON.parse(link.top || "{}");
  } catch {}
  const topDays = TOP_WINDOWS.reduce((a, w) => (Math.abs(w - n) < Math.abs(a - n) ? w : a)); // the closest window
  out.from = from;
  out.to = to;
  out.last_day = last;
  out.totals = totalsOf(cur);
  out.previous = totalsOf(prev);
  out.trend = trend;
  out.sources = (src.results || []).map((s) => ({ source: s.source, views: s.views, minutes: s.minutes, previous: prevBy.get(s.source) || 0 }))
    .sort((a, b) => b.views - a.views);
  out.top_days = topDays;
  out.top = top[topDays] || [];
  return out;
}
