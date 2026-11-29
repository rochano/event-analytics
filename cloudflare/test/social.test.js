import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi } from "../lib/api.js";

const DAY = 86400_000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const ok = (j) => new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } });
const fail = (status, code, message) => new Response(JSON.stringify({ error: { code, message } }), { status });

// fakeMeta answers the Graph API (Facebook) and the Threads API.
function fakeMeta(opts = {}) {
  const calls = [];
  const series = (q, value) => {
    const values = [];
    // Meta stamps each day with the next day's date.
    for (let t = Number(q.get("since")) * 1000 + DAY; t <= Number(q.get("until")) * 1000; t += DAY) {
      values.push({ value, end_time: day(t) + "T08:00:00+0000" });
    }
    return values;
  };
  const fetchFn = async (url, init) => {
    url = String(url);
    calls.push(url);
    const u = new URL(url);
    const q = u.searchParams;
    if (u.host === "graph.facebook.com") {
      const path = u.pathname.replace("/v25.0", "");
      if (path === "/oauth/access_token") {
        if (q.get("code")) {
          assert.equal(q.get("redirect_uri"), "https://a.pages.dev/api/social/facebook/callback");
          return ok({ access_token: "short_user" });
        }
        assert.equal(q.get("fb_exchange_token"), "short_user");
        return ok({ access_token: "long_user" });
      }
      if (path === "/me/accounts") {
        if (opts.noAccounts) return ok({ data: [] });
        return ok({ data: [
          { id: "111", name: "Chess Game TH", access_token: "page_111", followers_count: 150 },
          { id: "222", name: "Other Page", access_token: "page_222", followers_count: 5 },
        ] });
      }
      if (path === "/debug_token") {
        assert.equal(q.get("access_token"), "123|msecret");
        return ok({ data: { granular_scopes: [{ scope: "pages_show_list", target_ids: ["111"] }, { scope: "read_insights", target_ids: ["111"] }] } });
      }
      const pageId = path.split("/")[1];
      const token = q.get("access_token");
      if (token === "long_user" && path === `/${pageId}`) {
        return ok({ id: pageId, name: "Chess Game TH", access_token: "page_" + pageId, followers_count: 150 });
      }
      assert.equal(token, "page_" + pageId);
      if (opts.revoked) return fail(400, 190, "Error validating access token");
      if (path === `/${pageId}`) return ok({ id: pageId, name: pageId === "111" ? "Chess Game TH" : "Other Page", followers_count: pageId === "111" ? 155 : 6 });
      if (path === `/${pageId}/insights`) {
        const metrics = q.get("metric").split(",");
        if (metrics.includes("page_views_total")) return fail(400, 100, "(#100) The value must be a valid insights metric");
        return ok({ data: metrics.map((name) => ({ name, period: "day", values: series(q, name === "page_media_view" ? 40 : 2) })) });
      }
      if (path === `/${pageId}/posts` && opts.noUserContent && q.get("fields").includes("reactions")) {
        return fail(400, 10, "(#10) This endpoint requires the 'pages_read_user_content' permission");
      }
      if (path === `/${pageId}/posts`) {
        return ok({ data: [{ id: "111_1", message: "Pawn EP.1", created_time: "2026-11-20T10:00:00+0000", permalink_url: "https://facebook.com/1",
          shares: { count: 3 }, reactions: { summary: { total_count: 12 } }, comments: { summary: { total_count: 4 } } }] });
      }
    }
    if (u.host === "graph.threads.net") {
      if (u.pathname === "/oauth/access_token") {
        const p = new URLSearchParams(String(init.body));
        assert.equal(p.get("code"), "tcode");
        assert.equal(p.get("redirect_uri"), "https://a.pages.dev/api/social/threads/callback");
        return ok({ access_token: "th_short", user_id: 9 });
      }
      if (u.pathname === "/access_token") {
        assert.equal(q.get("grant_type"), "th_exchange_token");
        return ok({ access_token: "th_long", expires_in: 5184000 });
      }
      if (u.pathname === "/refresh_access_token") return ok({ access_token: "th_new", expires_in: 5184000 });
      const token = q.get("access_token");
      assert.ok(token === "th_long" || token === "th_new", token);
      if (u.pathname === "/v1.0/me") return ok({ id: "9", username: "rochano.mould" });
      if (u.pathname === "/v1.0/me/threads_insights") {
        const m = q.get("metric");
        if (m === "followers_count") return ok({ data: [{ name: "followers_count", total_value: { value: 42 } }] });
        if (m === "views") return ok({ data: [{ name: "views", values: series(q, 30) }] });
        const days = (Number(q.get("until")) - Number(q.get("since"))) / 86400;
        return ok({ data: m.split(",").map((name) => ({ name, total_value: { value: days } })) });
      }
      if (u.pathname === "/v1.0/me/threads") return ok({ data: [{ id: "p1", text: "hello", timestamp: "2026-11-25T00:00:00+0000", permalink: "https://threads.net/p1" }] });
      if (u.pathname === "/v1.0/p1/insights") return ok({ data: [{ name: "views", values: [{ value: 99 }] }, { name: "likes", values: [{ value: 5 }] }] });
    }
    throw new Error("unexpected fetch " + url);
  };
  return { calls, fetchFn };
}

async function call(e, method, path, { key = "rk_test", admin, now, body } = {}) {
  const headers = {};
  if (admin) headers["X-Admin-Key"] = admin;
  else if (key) headers["X-Read-Key"] = key;
  if (body) headers["Content-Type"] = "application/json";
  const res = await handleApi(new Request("https://a.pages.dev/api/" + path, { method, headers, redirect: "manual", body: body ? JSON.stringify(body) : undefined }), e, now);
  if (res.status === 302) return { status: 302, location: res.headers.get("Location") };
  const j = await res.json();
  return { status: res.status, data: j.data, error: j.error };
}

const env = () => ({
  DB: fakeD1(), PROJECTS: "2|pk_test|rk_test|*|||395|Chess", TZ_OFFSET_MINUTES: "420", ADMIN_KEY: "admin_secret",
  META_APP_ID: "123", META_APP_SECRET: "msecret", THREADS_APP_ID: "456", THREADS_APP_SECRET: "tsecret",
});

async function connect(e, provider, code, now) {
  const r = await call(e, "POST", `admin/social/${provider}/2/connect`, { admin: "admin_secret", now });
  assert.equal(r.status, 200, r.error);
  const auth = new URL(r.data.url);
  assert.equal(auth.searchParams.get("redirect_uri"), `https://a.pages.dev/api/social/${provider}/callback`);
  const state = auth.searchParams.get("state");
  return call(e, "GET", `social/${provider}/callback?code=${code}&state=${encodeURIComponent(state)}`, { key: "", now });
}

test("facebook: connect, sync with a retired metric, pick a page, unlink", async (t) => {
  const now = Date.parse("2026-11-29T09:00:00Z");
  t.mock.method(globalThis, "fetch", fakeMeta().fetchFn);
  const e = env();

  let r = await call(e, "GET", "social?days=30", { now });
  assert.equal(r.status, 200, r.error);
  assert.equal(r.data.facebook.linked, false);
  assert.equal(r.data.facebook.ready, true);

  r = await call(e, "POST", "admin/social/facebook/2/connect", { admin: "nope", now });
  assert.equal(r.status, 401);
  r = await call(e, "GET", "social/facebook/callback?code=x&state=bad.sig", { key: "", now });
  assert.match(r.location, /social_error=/);

  e.META_CONFIG_ID = "cfg1";
  r = await call(e, "POST", "admin/social/facebook/2/connect", { admin: "admin_secret", now });
  assert.equal(new URL(r.data.url).searchParams.get("config_id"), "cfg1");
  assert.equal(new URL(r.data.url).searchParams.get("scope"), null);
  delete e.META_CONFIG_ID;

  r = await connect(e, "facebook", "fcode", now);
  assert.match(r.location, /^\/admin\.html\?social=facebook/);
  const stored = e.DB.raw.prepare("SELECT token, choices FROM social_links WHERE app_id = 2").get();
  assert.ok(stored.token.startsWith("v1.") && !stored.choices.includes("page_111"), "tokens are encrypted");

  r = await call(e, "GET", "social?days=30", { now });
  const f = r.data.facebook;
  assert.equal(f.name, "Chess Game TH");
  assert.equal(f.followers, 155);
  assert.equal(f.error, "");
  assert.deepEqual(f.skipped, ["page_views_total"]);
  assert.equal(f.trend.length, 30);
  assert.equal(f.totals.page_media_view, 40 * 30);
  assert.equal(f.posts[0].reactions, 12);
  assert.equal(r.data.threads.linked, false);

  r = await call(e, "GET", "admin/social", { admin: "admin_secret", now });
  assert.deepEqual(r.data.projects[0].facebook.pages.map((p) => p.name), ["Chess Game TH", "Other Page"]);
  assert.equal(r.data.ready.threads, true);

  r = await call(e, "POST", "admin/social/facebook/2/page", { admin: "admin_secret", now: now + 1000, body: { page_id: "222" } });
  assert.equal(r.status, 200, r.error);
  assert.equal(r.data.name, "Other Page");
  assert.equal(r.data.followers, 6);

  t.mock.method(globalThis, "fetch", fakeMeta({ revoked: true }).fetchFn);
  r = await call(e, "POST", "admin/social/facebook/2/sync", { admin: "admin_secret", now: now + 3600_000 });
  assert.match(r.data.error, /เชื่อมใหม่/);

  r = await call(e, "DELETE", "admin/social/facebook/2", { admin: "admin_secret", now });
  assert.equal(r.data.linked, false);
  assert.equal(e.DB.raw.prepare("SELECT COUNT(*) AS n FROM social_daily").get().n, 0);
});

test("threads: connect, sync, window totals, token refresh", async (t) => {
  const now = Date.parse("2026-11-29T09:00:00Z");
  const m = fakeMeta();
  t.mock.method(globalThis, "fetch", m.fetchFn);
  const e = env();

  let r = await connect(e, "threads", "tcode", now);
  assert.match(r.location, /social=threads/);
  r = await call(e, "GET", "social?days=7", { now });
  const th = r.data.threads;
  assert.equal(th.name, "rochano.mould");
  assert.equal(th.followers, 42);
  assert.equal(th.window_days, 7);
  assert.equal(th.window_totals.likes, 7);
  assert.equal(th.totals.views, 30 * 7);
  assert.equal(th.posts[0].views, 99);
  assert.ok(!m.calls.some((u) => u.includes("refresh_access_token")));

  // Eight days later the token is refreshed before the sync.
  r = await call(e, "POST", "social/sync", { now: now + 8 * DAY });
  assert.equal(r.status, 200, r.error);
  assert.equal(r.data.threads.error, "");
  assert.ok(m.calls.some((u) => u.includes("refresh_access_token")));
  const row = e.DB.raw.prepare("SELECT token_at FROM social_links WHERE provider = 'threads'").get();
  assert.equal(row.token_at, now + 8 * DAY);
});

test("without Meta apps the tab explains the setup", async () => {
  const e = env();
  delete e.META_APP_SECRET;
  delete e.THREADS_APP_ID;
  const r = await call(e, "GET", "social?days=30");
  assert.equal(r.data.facebook.ready, false);
  assert.equal(r.data.threads.ready, false);
  const c = await call(e, "POST", "admin/social/threads/2/connect", { admin: "admin_secret" });
  assert.equal(c.status, 503);
});

test("facebook: a business-owned Page missing from /me/accounts is found from the token", async (t) => {
  const now = Date.parse("2026-11-29T09:00:00Z");
  t.mock.method(globalThis, "fetch", fakeMeta({ noAccounts: true }).fetchFn);
  const e = env();
  let r = await connect(e, "facebook", "fcode", now);
  assert.match(r.location, /social=facebook/);
  r = await call(e, "GET", "social?days=30", { now });
  assert.equal(r.data.facebook.name, "Chess Game TH");
  assert.equal(r.data.facebook.error, "");
});

test("facebook: without pages_read_user_content posts still list and insights still sync", async (t) => {
  const now = Date.parse("2026-11-29T09:00:00Z");
  t.mock.method(globalThis, "fetch", fakeMeta({ noUserContent: true }).fetchFn);
  const e = env();
  await connect(e, "facebook", "fcode", now);
  const r = await call(e, "GET", "social?days=30", { now });
  const f = r.data.facebook;
  assert.equal(f.error, "");
  assert.equal(f.totals.page_media_view, 1200);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].shares, 3);
  assert.equal(f.posts_note, "no_reactions");
});
