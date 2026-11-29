// Facebook Page and Threads import. The owner links each account once from
// the admin page (Meta OAuth). gstats keeps the access token in D1,
// encrypted with a key derived from that provider's app secret, and pulls:
//   facebook: Page followers, daily Page insights (views, viewers,
//             engagement, follows, unfollows, video views, Page views) and the
//             latest posts with reactions, comments and shares
//   threads:  followers, daily views, likes/replies/reposts/quotes for the
//             last 7, 28 and 90 days, and the latest posts with their numbers
//   instagram: followers, daily reach, views/likes/comments/shares/saves for
//             the last 7 and 28 days, and the latest posts with their numbers
//             (professional accounts only, via Instagram Login)
//   tiktok:   followers, total likes, video count and the latest videos with
//             views, likes, comments and shares. TikTok only gives running
//             totals, so each sync keeps that day's totals and the report
//             works out the daily gain from one day to the next.
// Page tokens made from a long-lived user token do not expire. Threads tokens
// last 60 days, so every sync refreshes one that is more than 7 days old.
// TikTok access tokens last 24 hours and are refreshed with the refresh token
// (365 days, renewed on every refresh).
// Data is pulled into D1 like youtube.js: a sync runs when someone opens the
// Social tab (at most every SYNC_EVERY_MS) or presses "sync now".
import { DAY, localDay, localMidnight } from "./time.js";
import { makeState, readState, seal, unseal } from "./youtube.js";

export const SOCIAL_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS social_links (
    app_id     INTEGER NOT NULL,
    provider   TEXT    NOT NULL,              -- facebook | threads
    account_id TEXT    NOT NULL,
    name       TEXT    NOT NULL DEFAULT '',
    token      TEXT    NOT NULL,              -- encrypted
    token_at   INTEGER NOT NULL DEFAULT 0,    -- when the token was issued or refreshed
    choices    TEXT    NOT NULL DEFAULT '',   -- facebook: encrypted JSON of every Page the person manages
    followers  INTEGER NOT NULL DEFAULT 0,
    extra      TEXT    NOT NULL DEFAULT '{}', -- posts and window totals
    synced_at  INTEGER NOT NULL DEFAULT 0,
    lock_until INTEGER NOT NULL DEFAULT 0,
    error      TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (app_id, provider)
  )`,
  `CREATE TABLE IF NOT EXISTS social_daily (
    app_id INTEGER NOT NULL, provider TEXT NOT NULL, day TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
    PRIMARY KEY (app_id, provider, day, metric)
  ) WITHOUT ROWID`,
];

export const PROVIDERS = ["facebook", "threads", "instagram", "tiktok"];
export const SYNC_EVERY_MS = 6 * 3600_000;
export const MANUAL_EVERY_MS = 10 * 60_000;
const LOCK_MS = 2 * 60_000;
const FIRST_DAYS = 90; // Meta allows 90 days per request
const RECENT_DAYS = 7;
const WINDOWS = [7, 28, 90];
const REFRESH_AFTER_MS = 7 * DAY;
const GRAPH = "https://graph.facebook.com/v25.0";
const THREADS = "https://graph.threads.net/v1.0";
const TIKTOK = "https://open.tiktokapis.com/v2";
const IG = "https://graph.instagram.com/v23.0";
const IG_SCOPES = "instagram_business_basic,instagram_business_manage_insights";
const IG_WINDOWS = [7, 28]; // Instagram allows at most 30 days per request
const IG_FIRST_DAYS = 30;
const TIKTOK_SCOPES = "user.info.basic,user.info.profile,user.info.stats,video.list";
const TIKTOK_PAGES = 5; // 20 videos per page
// Running totals kept once a day; the report turns them into daily gains.
export const TIKTOK_TOTALS = ["followers", "likes", "videos", "views"];
// Page metrics with period=day. Meta retires metrics from time to time, so
// each one that Meta rejects is skipped instead of failing the sync.
export const FB_METRICS = [
  "page_media_view", "page_total_media_view_unique", "page_post_engagements",
  "page_daily_follows_unique", "page_daily_unfollows_unique", "page_video_views", "page_views_total",
];
const FB_SCOPES = "pages_show_list,pages_read_engagement,read_insights";
const THREADS_SCOPES = "threads_basic,threads_manage_insights";

const ready = new WeakSet();
export async function ensureSocial(db) {
  if (ready.has(db)) return;
  await db.batch(SOCIAL_SCHEMA.map((s) => db.prepare(s)));
  ready.add(db);
}

export class SocialError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function client(env, provider) {
  const [idKey, secretKey] = provider === "threads" ? ["THREADS_APP_ID", "THREADS_APP_SECRET"]
    : provider === "tiktok" ? ["TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_SECRET"]
    : provider === "instagram" ? ["INSTAGRAM_APP_ID", "INSTAGRAM_APP_SECRET"] : ["META_APP_ID", "META_APP_SECRET"];
  const id = String(env[idKey] || "").trim();
  const secret = String(env[secretKey] || "").trim();
  return id && secret ? { id, secret } : null;
}

const needClient = (env, provider) => {
  const c = client(env, provider);
  if (!c) {
    const keys = { threads: "THREADS_APP_ID และ THREADS_APP_SECRET", tiktok: "TIKTOK_CLIENT_KEY และ TIKTOK_CLIENT_SECRET", instagram: "INSTAGRAM_APP_ID และ INSTAGRAM_APP_SECRET" }[provider] || "META_APP_ID และ META_APP_SECRET";
    throw new SocialError(503, `ยังไม่ได้ตั้ง ${keys} ใน Cloudflare`);
  }
  return c;
};

export const redirectUri = (origin, provider) => `${origin}/api/social/${provider}/callback`;

export async function authUrl(env, origin, provider, appId, now = Date.now()) {
  const c = needClient(env, provider);
  const state = await makeState(String(env.ADMIN_KEY).trim(), appId, now);
  if (provider === "instagram") {
    return "https://www.instagram.com/oauth/authorize?" + new URLSearchParams({
      client_id: c.id, redirect_uri: redirectUri(origin, provider), scope: IG_SCOPES, response_type: "code", state,
    });
  }
  if (provider === "tiktok") {
    return "https://www.tiktok.com/v2/auth/authorize/?" + new URLSearchParams({
      client_key: c.id, redirect_uri: redirectUri(origin, provider), scope: TIKTOK_SCOPES, response_type: "code", state,
    });
  }
  if (provider === "threads") {
    return "https://threads.net/oauth/authorize?" + new URLSearchParams({
      client_id: c.id, redirect_uri: redirectUri(origin, provider), scope: THREADS_SCOPES, response_type: "code", state,
    });
  }
  // Facebook Login for Business apps ignore scope and take the permissions
  // from a login configuration instead (META_CONFIG_ID).
  const configId = String(env.META_CONFIG_ID || "").trim();
  return "https://www.facebook.com/v25.0/dialog/oauth?" + new URLSearchParams({
    client_id: c.id, redirect_uri: redirectUri(origin, provider), response_type: "code", state,
    ...(configId ? { config_id: configId } : { scope: FB_SCOPES }),
  });
}

// ---- Meta calls ------------------------------------------------------------------

async function metaJSON(url, init) {
  const res = await fetch(url, init);
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) {
    const e = j.error || {};
    const err = new SocialError(res.status >= 400 ? res.status : 502, explain(e));
    err.code = e.code;
    throw err;
  }
  return j;
}

function explain(e) {
  const msg = e.message || "unknown error";
  if (e.code === 190) return `สิทธิ์หมดอายุหรือถูกยกเลิก กด "เชื่อมใหม่" ในหน้า admin: ${msg}`;
  if (e.code === 10 || e.code === 200 || e.code === 283) return `ไม่มีสิทธิ์อ่านข้อมูลนี้ ลองกด "เชื่อมใหม่" แล้วอนุญาตทุกข้อ: ${msg}`;
  if (e.code === 4 || e.code === 17 || e.code === 32 || e.code === 613) return "Meta จำกัดจำนวนครั้ง รอสักครู่แล้วลองใหม่";
  return `Meta ตอบ: ${msg}`;
}

// ---- TikTok calls ----------------------------------------------------------------

async function tiktokJSON(url, init) {
  const res = await fetch(url, init);
  const j = await res.json().catch(() => ({}));
  const e = j.error || {};
  // OAuth errors come back as { error: "invalid_grant", error_description }.
  const code = typeof j.error === "string" ? j.error : e.code;
  if (!res.ok || (code && code !== "ok")) {
    const msg = j.error_description || e.message || code || "unknown error";
    let text = `TikTok ตอบ: ${msg}`;
    if (/access_token_invalid|invalid_grant|token/i.test(code || "")) text = `สิทธิ์หมดอายุหรือถูกยกเลิก กด "เชื่อมใหม่" ในหน้า admin: ${msg}`;
    else if (/scope_not_authorized|scope_permission_missed/.test(code || "")) text = `ไม่มีสิทธิ์อ่านข้อมูลนี้ กด "เชื่อมใหม่" แล้วอนุญาตทุกข้อ: ${msg}`;
    else if (/rate_limit/.test(code || "")) text = "TikTok จำกัดจำนวนครั้ง รอสักครู่แล้วลองใหม่";
    const err = new SocialError(res.status >= 400 ? res.status : 502, text);
    err.code = code;
    throw err;
  }
  return j;
}

function tiktokToken(c, params) {
  return tiktokJSON(`${TIKTOK}/oauth/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: c.id, client_secret: c.secret, ...params }),
  });
}

// The token column holds sealed JSON: { access, refresh, exp }.
const tiktokSeal = (c, t, now) => seal(c.secret, JSON.stringify({ access: t.access_token, refresh: t.refresh_token, exp: now + (Number(t.expires_in) || 86400) * 1000 }));

async function tiktokUser(access) {
  const fields = "open_id,display_name,username,follower_count,likes_count,video_count";
  const j = await tiktokJSON(`${TIKTOK}/user/info/?fields=${fields}`, { headers: { Authorization: `Bearer ${access}` } });
  return j.data?.user || {};
}

const q = (o) => new URLSearchParams(o).toString();
const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => dayStr(Date.parse(day + "T00:00:00Z") + n * DAY);
const unix = (day) => Math.floor(Date.parse(day + "T00:00:00Z") / 1000);
// Meta stamps a daily value with the end of that day (Pacific time), which
// falls on the next UTC date.
const valueDay = (endTime) => addDays(String(endTime).slice(0, 10), -1);

// ---- Links -----------------------------------------------------------------------

export async function getLink(db, appId, provider) {
  await ensureSocial(db);
  return db.prepare("SELECT * FROM social_links WHERE app_id = ? AND provider = ?").bind(appId, provider).first();
}

export async function allLinks(db) {
  await ensureSocial(db);
  return (await db.prepare("SELECT * FROM social_links ORDER BY app_id, provider").all()).results || [];
}

export async function unlink(env, appId, provider) {
  const db = env.DB;
  await ensureSocial(db);
  await db.batch([
    db.prepare("DELETE FROM social_links WHERE app_id = ? AND provider = ?").bind(appId, provider),
    db.prepare("DELETE FROM social_daily WHERE app_id = ? AND provider = ?").bind(appId, provider),
  ]);
}

async function saveLink(db, appId, provider, row) {
  const cur = await getLink(db, appId, provider);
  const stmts = [];
  if (cur && cur.account_id !== row.account_id) {
    stmts.push(db.prepare("DELETE FROM social_daily WHERE app_id = ? AND provider = ?").bind(appId, provider));
  }
  stmts.push(db.prepare(
    `INSERT INTO social_links (app_id, provider, account_id, name, token, token_at, choices, followers, extra, synced_at, lock_until, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, 0, '')
     ON CONFLICT (app_id, provider) DO UPDATE SET account_id = excluded.account_id, name = excluded.name, token = excluded.token,
       token_at = excluded.token_at, choices = excluded.choices, followers = excluded.followers, extra = '{}', synced_at = 0, lock_until = 0, error = ''`,
  ).bind(appId, provider, row.account_id, row.name, row.token, row.token_at, row.choices || "", row.followers || 0));
  await db.batch(stmts);
}

// finishConnect runs on Meta's redirect back: it trades the code for a
// long-lived token and saves the account.
export async function finishConnect(env, origin, provider, code, state, now = Date.now()) {
  const c = needClient(env, provider);
  if (!env.ADMIN_KEY) throw new SocialError(503, "ยังไม่ได้ตั้ง ADMIN_KEY");
  const appId = await readState(String(env.ADMIN_KEY).trim(), state, now);
  if (appId == null) throw new SocialError(400, "ลิงก์เชื่อมหมดอายุ กลับไปหน้า admin แล้วกดใหม่");
  const db = env.DB;
  await ensureSocial(db);
  const redirect = redirectUri(origin, provider);

  if (provider === "instagram") {
    const short = await metaJSON("https://api.instagram.com/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, grant_type: "authorization_code", redirect_uri: redirect, code }),
    });
    const shortToken = short.access_token || short.data?.[0]?.access_token;
    const long = await metaJSON("https://graph.instagram.com/access_token?" + q({ grant_type: "ig_exchange_token", client_secret: c.secret, access_token: shortToken }));
    const me = await metaJSON(`${IG}/me?` + q({ fields: "user_id,username,account_type,followers_count", access_token: long.access_token }));
    await saveLink(db, appId, provider, {
      account_id: String(me.user_id || me.id), name: me.username || "", token: await seal(c.secret, long.access_token), token_at: now, followers: me.followers_count || 0,
    });
    return { appId, name: me.username || "" };
  }

  if (provider === "tiktok") {
    const t = await tiktokToken(c, { code, grant_type: "authorization_code", redirect_uri: redirect });
    const u = await tiktokUser(t.access_token);
    const name = u.username ? "@" + u.username : u.display_name || "";
    await saveLink(db, appId, provider, {
      account_id: String(t.open_id || u.open_id || ""), name, token: await tiktokSeal(c, t, now), token_at: now, followers: u.follower_count || 0,
    });
    return { appId, name };
  }

  if (provider === "threads") {
    const short = await metaJSON("https://graph.threads.net/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, grant_type: "authorization_code", redirect_uri: redirect, code }),
    });
    const long = await metaJSON("https://graph.threads.net/access_token?" + q({ grant_type: "th_exchange_token", client_secret: c.secret, access_token: short.access_token }));
    const me = await metaJSON(`${THREADS}/me?` + q({ fields: "id,username", access_token: long.access_token }));
    await saveLink(db, appId, provider, { account_id: String(me.id), name: me.username || "", token: await seal(c.secret, long.access_token), token_at: now });
    return { appId, name: me.username || "" };
  }

  const short = await metaJSON(`${GRAPH}/oauth/access_token?` + q({ client_id: c.id, client_secret: c.secret, redirect_uri: redirect, code }));
  const long = await metaJSON(`${GRAPH}/oauth/access_token?` + q({ grant_type: "fb_exchange_token", client_id: c.id, client_secret: c.secret, fb_exchange_token: short.access_token }));
  let pages = (await metaJSON(`${GRAPH}/me/accounts?` + q({ fields: "id,name,access_token,followers_count", limit: "100", access_token: long.access_token }))).data || [];
  // Pages owned by a business portfolio can be missing from /me/accounts.
  // The token still lists the Pages the person picked, so ask for each one.
  if (!pages.length) pages = await grantedPages(c, long.access_token);
  if (!pages.length) throw new SocialError(404, "บัญชีนี้ยังไม่ได้ดูแลเพจไหน หรือไม่ได้เลือกเพจตอนอนุญาต ลองกดเชื่อมใหม่แล้วเลือกเพจ");
  const p = pages[0];
  const choices = pages.map((x) => ({ id: String(x.id), name: x.name || "", token: x.access_token, followers: x.followers_count || 0 }));
  await saveLink(db, appId, provider, {
    account_id: String(p.id), name: p.name || "", token: await seal(c.secret, p.access_token), token_at: now,
    choices: await seal(c.secret, JSON.stringify(choices)), followers: p.followers_count || 0,
  });
  return { appId, name: p.name || "" };
}

async function grantedPages(c, userToken) {
  const dbg = await metaJSON(`${GRAPH}/debug_token?` + q({ input_token: userToken, access_token: `${c.id}|${c.secret}` }));
  const ids = new Set();
  for (const g of dbg.data?.granular_scopes || []) {
    if (/^(pages_show_list|pages_read_engagement|read_insights)$/.test(g.scope)) for (const id of g.target_ids || []) ids.add(String(id));
  }
  if (!ids.size) {
    // "All current and future Pages" leaves no ids on the token: list the
    // Pages of the person's business portfolios instead (needs business_management).
    try {
      const b = await metaJSON(`${GRAPH}/me/businesses?` + q({ fields: "owned_pages.limit(25){id},client_pages.limit(25){id}", limit: "10", access_token: userToken }));
      for (const biz of b.data || []) for (const p of [...(biz.owned_pages?.data || []), ...(biz.client_pages?.data || [])]) ids.add(String(p.id));
    } catch {}
  }
  const out = [];
  for (const id of [...ids].slice(0, 10)) {
    try {
      const p = await metaJSON(`${GRAPH}/${id}?` + q({ fields: "id,name,access_token,followers_count", access_token: userToken }));
      if (p.access_token) out.push(p);
    } catch {}
  }
  return out;
}

// pages lists the Pages the person can pick from (no tokens).
export async function pages(env, link) {
  const c = client(env, "facebook");
  if (!c || !link?.choices) return [];
  try {
    return JSON.parse(await unseal(c.secret, link.choices)).map((x) => ({ id: x.id, name: x.name }));
  } catch {
    return [];
  }
}

export async function choosePage(env, appId, pageId) {
  const c = needClient(env, "facebook");
  const link = await getLink(env.DB, appId, "facebook");
  if (!link) throw new SocialError(404, "ยังไม่ได้เชื่อม Facebook");
  const list = JSON.parse(await unseal(c.secret, link.choices || "")) || [];
  const p = list.find((x) => x.id === String(pageId));
  if (!p) throw new SocialError(404, "ไม่พบเพจนี้");
  await saveLink(env.DB, appId, "facebook", {
    account_id: p.id, name: p.name, token: await seal(c.secret, p.token), token_at: Date.now(), choices: link.choices, followers: p.followers,
  });
  return getLink(env.DB, appId, "facebook");
}

// ---- Sync ------------------------------------------------------------------------

export function due(link, now = Date.now(), every = SYNC_EVERY_MS) {
  if (!link || link.lock_until > now) return false;
  return now - link.synced_at >= every;
}

async function replaceDaily(db, appId, provider, from, to, rows) {
  const stmts = [db.prepare("DELETE FROM social_daily WHERE app_id = ? AND provider = ? AND day BETWEEN ? AND ?").bind(appId, provider, from, to)];
  if (rows.length) {
    stmts.push(db.prepare(
      `INSERT OR REPLACE INTO social_daily (app_id, provider, day, metric, value)
       SELECT ?, ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?)`,
    ).bind(appId, provider, JSON.stringify(rows)));
  }
  await db.batch(stmts);
}

function insightRows(data, from, to) {
  const rows = [];
  for (const m of data || []) {
    for (const v of m.values || []) {
      if (typeof v.value !== "number") continue;
      const d = valueDay(v.end_time);
      if (d >= from && d <= to) rows.push([d, m.name, v.value]);
    }
  }
  return rows;
}

async function syncFacebook(token, link, from, to) {
  const page = await metaJSON(`${GRAPH}/${link.account_id}?` + q({ fields: "name,followers_count,fan_count", access_token: token }));
  const range = { period: "day", since: String(unix(from)), until: String(unix(addDays(to, 1))), access_token: token };
  let data = [];
  let skipped = [];
  try {
    data = (await metaJSON(`${GRAPH}/${link.account_id}/insights?` + q({ ...range, metric: FB_METRICS.join(",") }))).data;
  } catch (e) {
    if (e.code !== 100) throw e;
    // One retired metric fails the whole call: ask one by one.
    for (const m of FB_METRICS) {
      try {
        data.push(...((await metaJSON(`${GRAPH}/${link.account_id}/insights?` + q({ ...range, metric: m }))).data || []));
      } catch (e2) {
        if (e2.code !== 100) throw e2;
        skipped.push(m);
      }
    }
  }
  // Reaction and comment counts need pages_read_user_content. Without it,
  // list the posts with shares only, and never fail the sync over posts.
  let posts = [];
  let postsNote = "";
  for (const fields of [
    "id,message,created_time,permalink_url,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)",
    "id,message,created_time,permalink_url,shares",
  ]) {
    try {
      posts = (await metaJSON(`${GRAPH}/${link.account_id}/posts?` + q({ fields, limit: "10", access_token: token }))).data || [];
      postsNote = fields.includes("reactions") ? "" : "no_reactions";
      break;
    } catch (e) {
      if (e.code !== 10 && e.code !== 200 && e.code !== 100) throw e;
      postsNote = "no_posts";
    }
  }
  return {
    name: page.name || link.name,
    followers: Number(page.followers_count ?? page.fan_count) || 0,
    rows: insightRows(data, from, to),
    extra: {
      skipped,
      posts_note: postsNote,
      posts: posts.map((p) => ({
        id: p.id, text: String(p.message || "").slice(0, 200), at: p.created_time, url: p.permalink_url,
        reactions: p.reactions?.summary?.total_count || 0, comments: p.comments?.summary?.total_count || 0, shares: p.shares?.count || 0,
      })),
    },
  };
}

const THREADS_TOTALS = ["likes", "replies", "reposts", "quotes"];

async function syncThreads(token, link, from, to, today) {
  const ins = (params) => metaJSON(`${THREADS}/me/threads_insights?` + q({ ...params, access_token: token }));
  const followers = (await ins({ metric: "followers_count" })).data?.[0]?.total_value?.value || 0;
  const minSince = 1712991600; // Threads keeps insights from 2024-04-13
  const since = (d) => String(Math.max(unix(d), minSince));
  const views = await ins({ metric: "views", since: since(from), until: String(unix(addDays(to, 1))) });
  const totals = {};
  for (const n of WINDOWS) {
    const j = await ins({ metric: THREADS_TOTALS.join(","), since: since(addDays(today, -n + 1)), until: String(unix(addDays(today, 1))) });
    totals[n] = Object.fromEntries((j.data || []).map((m) => [m.name, m.total_value?.value || 0]));
  }
  const list = (await metaJSON(`${THREADS}/me/threads?` + q({ fields: "id,text,timestamp,permalink,media_type", limit: "10", access_token: token }))).data || [];
  const posts = [];
  for (const p of list) {
    let m = {};
    try {
      const j = await metaJSON(`${THREADS}/${p.id}/insights?` + q({ metric: "views,likes,replies,reposts,quotes", access_token: token }));
      m = Object.fromEntries((j.data || []).map((x) => [x.name, x.values?.[0]?.value ?? x.total_value?.value ?? 0]));
    } catch {}
    posts.push({ id: p.id, text: String(p.text || "").slice(0, 200), at: p.timestamp, url: p.permalink, ...m });
  }
  return { followers, rows: insightRows(views.data, from, to), extra: { totals, posts } };
}

async function refreshThreads(c, link, token, now) {
  if (now - link.token_at < REFRESH_AFTER_MS) return null;
  const j = await metaJSON("https://graph.threads.net/refresh_access_token?" + q({ grant_type: "th_refresh_token", access_token: token }));
  return j.access_token ? { token: j.access_token, sealed: await seal(c.secret, j.access_token) } : null;
}

const IG_TOTALS = ["views", "likes", "comments", "shares", "saves", "total_interactions"];

async function syncInstagram(token, from, to, today) {
  const ins = (params) => metaJSON(`${IG}/me/insights?` + q({ ...params, access_token: token }));
  const me = await metaJSON(`${IG}/me?` + q({ fields: "username,followers_count,media_count", access_token: token }));
  const until = String(unix(addDays(to, 1)));
  const reach = await ins({ metric: "reach", period: "day", since: String(unix(from)), until });
  const totals = {};
  for (const n of IG_WINDOWS) {
    const since = String(unix(addDays(today, -n + 1)));
    try {
      const j = await ins({ metric: IG_TOTALS.join(","), period: "day", metric_type: "total_value", since, until: String(unix(addDays(today, 1))) });
      totals[n] = Object.fromEntries((j.data || []).map((m) => [m.name, m.total_value?.value || 0]));
    } catch (e) {
      if (e.code !== 100) throw e;
      totals[n] = {};
    }
  }
  const list = (await metaJSON(`${IG}/me/media?` + q({ fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count", limit: "10", access_token: token }))).data || [];
  const posts = [];
  for (const p of list) {
    let m = {};
    for (const metric of ["views,reach,saved,shares", "reach,saved"]) {
      try {
        const j = await metaJSON(`${IG}/${p.id}/insights?` + q({ metric, access_token: token }));
        m = Object.fromEntries((j.data || []).map((x) => [x.name, x.values?.[0]?.value ?? x.total_value?.value ?? 0]));
        break;
      } catch {}
    }
    posts.push({
      id: p.id, text: String(p.caption || "").slice(0, 200), at: p.timestamp, url: p.permalink, type: p.media_product_type || p.media_type || "",
      likes: p.like_count || 0, comments: p.comments_count || 0, views: m.views || 0, reach: m.reach || 0, saved: m.saved || 0, shares: m.shares || 0,
    });
  }
  return { name: me.username || "", followers: me.followers_count || 0, rows: insightRows(reach.data, from, to), extra: { totals, posts, media_count: me.media_count || 0 } };
}

async function refreshInstagram(c, link, token, now) {
  if (now - link.token_at < REFRESH_AFTER_MS) return null;
  const j = await metaJSON("https://graph.instagram.com/refresh_access_token?" + q({ grant_type: "ig_refresh_token", access_token: token }));
  return j.access_token ? { token: j.access_token, sealed: await seal(c.secret, j.access_token) } : null;
}

// syncTikTok returns today's running totals and the latest videos. A token
// that is about to expire is refreshed first (set.token is updated).
async function syncTikTok(c, raw, set, now, today) {
  let t;
  try {
    t = JSON.parse(raw);
  } catch {
    throw new SocialError(401, "อ่าน token ไม่ได้ กด \"เชื่อมใหม่\" ในหน้า admin");
  }
  if (!t.access || now > t.exp - 10 * 60_000) {
    const r = await tiktokToken(c, { grant_type: "refresh_token", refresh_token: t.refresh });
    if (!r.refresh_token) r.refresh_token = t.refresh;
    set.token = await tiktokSeal(c, r, now);
    set.token_at = now;
    t = { access: r.access_token };
  }
  const u = await tiktokUser(t.access);
  const fields = "id,title,video_description,create_time,share_url,view_count,like_count,comment_count,share_count";
  const videos = [];
  let cursor;
  for (let i = 0; i < TIKTOK_PAGES; i++) {
    const j = await tiktokJSON(`${TIKTOK}/video/list/?fields=${fields}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${t.access}`, "Content-Type": "application/json" },
      body: JSON.stringify(cursor ? { max_count: 20, cursor } : { max_count: 20 }),
    });
    videos.push(...(j.data?.videos || []));
    if (!j.data?.has_more) break;
    cursor = j.data.cursor;
  }
  const views = videos.reduce((a, v) => a + (Number(v.view_count) || 0), 0);
  const totals = { followers: u.follower_count || 0, likes: u.likes_count || 0, videos: u.video_count || 0, views };
  return {
    name: u.username ? "@" + u.username : u.display_name || set.name,
    followers: totals.followers,
    rows: TIKTOK_TOTALS.map((m) => [today, m, totals[m]]),
    extra: {
      totals,
      partial_views: videos.length < (u.video_count || 0),
      posts: videos.slice(0, 10).map((v) => ({
        id: v.id, text: String(v.title || v.video_description || "").slice(0, 200), at: v.create_time ? new Date(v.create_time * 1000).toISOString() : null,
        url: v.share_url, views: v.view_count || 0, likes: v.like_count || 0, comments: v.comment_count || 0, shares: v.share_count || 0,
      })),
    },
  };
}

export async function syncProject(env, appId, provider, now = Date.now()) {
  const db = env.DB;
  await ensureSocial(db);
  const c = needClient(env, provider);
  const res = await db.prepare("UPDATE social_links SET lock_until = ? WHERE app_id = ? AND provider = ? AND lock_until < ?").bind(now + LOCK_MS, appId, provider, now).run();
  const link = await getLink(db, appId, provider);
  if (!link) return null;
  if (res?.meta?.changes === 0) return link;

  const today = dayStr(now);
  const first = provider === "instagram" ? IG_FIRST_DAYS : FIRST_DAYS;
  const from = link.synced_at ? addDays(today, -RECENT_DAYS + 1) : addDays(today, -first + 1);
  let err = "";
  const set = { name: link.name, followers: link.followers, extra: link.extra, token: link.token, token_at: link.token_at };
  try {
    let token;
    try {
      token = await unseal(c.secret, link.token);
    } catch {
      throw new SocialError(401, "อ่าน token ไม่ได้ (เปลี่ยน app secret?) กด \"เชื่อมใหม่\" ในหน้า admin");
    }
    let got;
    let span = [from, today];
    if (provider === "tiktok") {
      got = await syncTikTok(c, token, set, now, today);
      set.name = got.name;
      span = [today, today]; // keep earlier days' totals
    } else if (provider === "instagram") {
      const r = await refreshInstagram(c, link, token, now);
      if (r) Object.assign(set, { token: r.sealed, token_at: now }), (token = r.token);
      got = await syncInstagram(token, from, today, today);
      set.name = got.name || link.name;
    } else if (provider === "threads") {
      const r = await refreshThreads(c, link, token, now);
      if (r) Object.assign(set, { token: r.sealed, token_at: now }), (token = r.token);
      got = await syncThreads(token, link, from, today, today);
      set.name = link.name;
    } else {
      got = await syncFacebook(token, link, from, today);
      set.name = got.name;
    }
    set.followers = got.followers;
    set.extra = JSON.stringify(got.extra);
    await replaceDaily(db, appId, provider, span[0], span[1], got.rows);
  } catch (e) {
    err = e.message || "sync failed";
  }
  await db.prepare("UPDATE social_links SET synced_at = ?, lock_until = 0, error = ?, name = ?, followers = ?, extra = ?, token = ?, token_at = ? WHERE app_id = ? AND provider = ?")
    .bind(!err || link.synced_at ? now : 0, err.slice(0, 500), set.name, set.followers, set.extra, set.token, set.token_at, appId, provider).run();
  return getLink(db, appId, provider);
}

// ---- Report ----------------------------------------------------------------------

export function statusOf(env, provider, link, now = Date.now()) {
  return {
    provider,
    ready: !!client(env, provider),
    linked: !!link,
    account_id: link?.account_id || "",
    name: link?.name || "",
    followers: link?.followers || 0,
    synced_at: link?.synced_at ? new Date(link.synced_at).toISOString() : null,
    syncing: !!(link && link.lock_until > now),
    error: link?.error || "",
  };
}

async function providerReport(env, appId, provider, r, off, now) {
  const db = env.DB;
  const link = await getLink(db, appId, provider);
  const out = statusOf(env, provider, link, now);
  if (!link) return out;
  if (provider === "tiktok") return tiktokReport(db, appId, link, out, r, off);
  let from = localDay(r.from, off);
  let to = localDay(r.to - 1, off);
  const n = Math.round((localMidnight(r.to - 1, off) - localMidnight(r.from, off)) / DAY) + 1;
  // Meta's daily numbers arrive a day late: use the last n days it has.
  const last = (await db.prepare("SELECT MAX(day) AS day FROM social_daily WHERE app_id = ? AND provider = ?").bind(appId, provider).first())?.day || null;
  if (last && last < to) {
    to = last;
    from = addDays(last, -n + 1);
  }
  const pFrom = addDays(from, -n), pTo = addDays(from, -1);
  const sumSQL = "SELECT metric, SUM(value) AS value FROM social_daily WHERE app_id = ? AND provider = ? AND day BETWEEN ? AND ? GROUP BY metric";
  const [cur, prev, daily] = await Promise.all([
    db.prepare(sumSQL).bind(appId, provider, from, to).all(),
    db.prepare(sumSQL).bind(appId, provider, pFrom, pTo).all(),
    db.prepare("SELECT day, metric, value FROM social_daily WHERE app_id = ? AND provider = ? AND day BETWEEN ? AND ? ORDER BY day").bind(appId, provider, from, to).all(),
  ]);
  const toMap = (rows) => Object.fromEntries((rows.results || []).map((x) => [x.metric, x.value]));
  const main = provider === "threads" ? "views" : provider === "instagram" ? "reach" : "page_media_view";
  const byDay = new Map();
  for (const x of daily.results || []) if (x.metric === main) byDay.set(x.day, x.value);
  const trend = [];
  for (let d = from; d <= to; d = addDays(d, 1)) trend.push({ t: d, value: byDay.get(d) || 0 });
  let extra = {};
  try {
    extra = JSON.parse(link.extra || "{}");
  } catch {}
  Object.assign(out, { from, to, last_day: last, totals: toMap(cur), previous: toMap(prev), main, trend, posts: extra.posts || [] });
  if (provider === "threads" || provider === "instagram") {
    const list = provider === "instagram" ? IG_WINDOWS : WINDOWS;
    const w = list.reduce((a, x) => (Math.abs(x - n) < Math.abs(a - n) ? x : a));
    out.window_days = w;
    out.window_totals = extra.totals?.[w] || {};
    if (provider === "instagram") out.media_count = extra.media_count || 0;
  } else {
    out.skipped = extra.skipped || [];
    out.posts_note = extra.posts_note || "";
  }
  return out;
}

// tiktokGains turns the stored running totals into a daily gain per metric.
// A day's gain is its total minus the total of the closest earlier day that
// has one, so a missed day's growth lands on the next day that was synced.
export function tiktokGains(rows) {
  const last = {};
  const out = new Map(); // day -> { metric: gain }
  for (const x of rows) {
    if (x.metric in last) {
      if (!out.has(x.day)) out.set(x.day, {});
      out.get(x.day)[x.metric] = x.value - last[x.metric];
    }
    last[x.metric] = x.value;
  }
  return out;
}

async function tiktokReport(db, appId, link, out, r, off) {
  const from = localDay(r.from, off);
  const to = localDay(r.to - 1, off);
  const n = Math.round((localMidnight(r.to - 1, off) - localMidnight(r.from, off)) / DAY) + 1;
  const pFrom = addDays(from, -n);
  const rows = (await db.prepare("SELECT day, metric, value FROM social_daily WHERE app_id = ? AND provider = 'tiktok' AND day <= ? ORDER BY day")
    .bind(appId, to).all()).results || [];
  const gains = tiktokGains(rows);
  const sum = (a, b) => {
    const o = Object.fromEntries(TIKTOK_TOTALS.map((m) => [m, 0]));
    for (const [d, g] of gains) if (d >= a && d <= b) for (const m in g) o[m] += g[m];
    return o;
  };
  const trend = [];
  for (let d = from; d <= to; d = addDays(d, 1)) trend.push({ t: d, value: gains.get(d)?.views || 0 });
  let extra = {};
  try {
    extra = JSON.parse(link.extra || "{}");
  } catch {}
  const first = rows[0]?.day || null;
  Object.assign(out, {
    from, to, last_day: rows.length ? rows[rows.length - 1].day : null, first_day: first,
    totals: sum(from, to), previous: sum(pFrom, addDays(from, -1)), main: "views", trend,
    current: extra.totals || {}, partial_views: !!extra.partial_views, posts: extra.posts || [],
  });
  return out;
}

export async function report(env, appId, r, off, now = Date.now()) {
  await ensureSocial(env.DB);
  const [facebook, threads, instagram, tiktok] = await Promise.all(PROVIDERS.map((p) => providerReport(env, appId, p, r, off, now)));
  return { facebook, threads, instagram, tiktok };
}
