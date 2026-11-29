import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi } from "../lib/api.js";
import { tiktokGains } from "../lib/social.js";

const DAY = 86400_000;
const ok = (j) => new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } });

// fakeTikTok answers the TikTok v2 API. state.followers etc. change between syncs.
function fakeTikTok(state) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    assert.equal(u.host, "open.tiktokapis.com");
    if (u.pathname === "/v2/oauth/token/") {
      const p = new URLSearchParams(String(init.body));
      assert.equal(p.get("client_key"), "tkey");
      assert.equal(p.get("client_secret"), "tsecret");
      if (p.get("grant_type") === "authorization_code") {
        assert.equal(p.get("code"), "kcode");
        assert.equal(p.get("redirect_uri"), "https://a.pages.dev/api/social/tiktok/callback");
        return ok({ access_token: "acc1", refresh_token: "ref1", expires_in: 86400, open_id: "oid1" });
      }
      assert.equal(p.get("grant_type"), "refresh_token");
      if (state.badRefresh) return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Refresh token is invalid" }), { status: 400 });
      assert.equal(p.get("refresh_token"), state.refresh);
      state.refreshed = (state.refreshed || 0) + 1;
      state.access = "acc" + (state.refreshed + 1);
      state.refresh = "ref" + (state.refreshed + 1);
      return ok({ access_token: state.access, refresh_token: state.refresh, expires_in: 86400, open_id: "oid1" });
    }
    assert.equal(init.headers?.Authorization, "Bearer " + state.access);
    if (u.pathname === "/v2/user/info/") {
      return ok({ data: { user: { open_id: "oid1", display_name: "Chess Game", username: "chessgameth", follower_count: state.followers, likes_count: state.likes, video_count: 3 } }, error: { code: "ok" } });
    }
    if (u.pathname === "/v2/video/list/") {
      const body = JSON.parse(init.body);
      const page = body.cursor ? 2 : 1;
      const videos = page === 1
        ? [{ id: "v1", title: "Pawn EP.1", create_time: 1764000000, share_url: "https://www.tiktok.com/@chessgameth/video/v1", view_count: state.views, like_count: 5, comment_count: 1, share_count: 0 },
          { id: "v2", title: "Opening trap", create_time: 1763900000, share_url: "https://www.tiktok.com/@chessgameth/video/v2", view_count: 100, like_count: 2, comment_count: 0, share_count: 1 }]
        : [{ id: "v3", video_description: "Old clip", create_time: 1763000000, share_url: "javascript:alert(1)", view_count: 50 }];
      return ok({ data: { videos, cursor: 123, has_more: page === 1 }, error: { code: "ok" } });
    }
    throw new Error("unexpected " + u.pathname);
  };
  return { calls, fetchFn };
}

async function call(e, method, path, { key = "rk_test", admin, now } = {}) {
  const headers = {};
  if (admin) headers["X-Admin-Key"] = admin;
  else if (key) headers["X-Read-Key"] = key;
  const res = await handleApi(new Request("https://a.pages.dev/api/" + path, { method, headers, redirect: "manual" }), e, now);
  if (res.status === 302) return { status: 302, location: res.headers.get("Location") };
  const j = await res.json();
  return { status: res.status, data: j.data, error: j.error };
}

const env = () => ({
  DB: fakeD1(), PROJECTS: "2|pk_test|rk_test|*|||395|Chess", TZ_OFFSET_MINUTES: "0", ADMIN_KEY: "admin_secret",
  TIKTOK_CLIENT_KEY: "tkey", TIKTOK_CLIENT_SECRET: "tsecret",
});

test("tiktokGains: daily gain from running totals, a missed day lands on the next", () => {
  const g = tiktokGains([
    { day: "2026-11-01", metric: "views", value: 100 },
    { day: "2026-11-02", metric: "views", value: 130 },
    { day: "2026-11-04", metric: "views", value: 200 },
  ]);
  assert.equal(g.has("2026-11-01"), false);
  assert.equal(g.get("2026-11-02").views, 30);
  assert.equal(g.get("2026-11-04").views, 70);
});

test("tiktok: connect, daily snapshots, gains, token refresh, cron", async (t) => {
  const now = Date.parse("2026-11-29T09:00:00Z");
  const s = { access: "acc1", refresh: "ref1", followers: 10, likes: 40, views: 500 };
  const tk = fakeTikTok(s);
  t.mock.method(globalThis, "fetch", tk.fetchFn);
  const e = env();

  let r = await call(e, "GET", "social?days=7", { now });
  assert.equal(r.data.tiktok.ready, true);
  assert.equal(r.data.tiktok.linked, false);

  r = await call(e, "POST", "admin/social/tiktok/2/connect", { admin: "admin_secret", now });
  const auth = new URL(r.data.url);
  assert.equal(auth.host, "www.tiktok.com");
  assert.equal(auth.searchParams.get("client_key"), "tkey");
  assert.match(auth.searchParams.get("scope"), /user\.info\.stats/);
  assert.match(auth.searchParams.get("scope"), /video\.list/);
  r = await call(e, "GET", `social/tiktok/callback?code=kcode&state=${encodeURIComponent(auth.searchParams.get("state"))}`, { key: "", now });
  assert.match(r.location, /social=tiktok/);
  assert.match(r.location, /chessgameth/);
  const stored = e.DB.raw.prepare("SELECT token FROM social_links WHERE provider = 'tiktok'").get();
  assert.ok(stored.token.startsWith("v1.") && !stored.token.includes("ref1"), "tokens are encrypted");

  r = await call(e, "GET", "social?days=7", { now });
  let k = r.data.tiktok;
  assert.equal(k.error, "");
  assert.equal(k.name, "@chessgameth");
  assert.equal(k.followers, 10);
  assert.deepEqual(k.current, { followers: 10, likes: 40, videos: 3, views: 650 });
  assert.equal(k.totals.views, 0, "one snapshot has no gain yet");
  assert.equal(k.posts.length, 3);
  assert.equal(k.posts[0].views, 500);

  // Next day: the access token has expired, so the cron refreshes it, then
  // records new totals. The gain is the difference.
  s.followers = 13; s.likes = 52; s.views = 580;
  const next = now + DAY;
  r = await call(e, "POST", "cron", { key: "", now: next });
  assert.equal(r.status, 200, r.error);
  assert.equal(r.data.done, "tiktok #2");
  assert.equal(r.data.error, "");
  assert.equal(r.data.remaining, 0);
  assert.equal(s.refreshed, 1);
  r = await call(e, "POST", "cron", { key: "", now: next + 60_000 });
  assert.equal(r.data.done, null, "nothing due right after a sync");

  r = await call(e, "GET", "social?days=7", { now: next });
  k = r.data.tiktok;
  assert.equal(k.totals.views, 80);
  assert.equal(k.totals.followers, 3);
  assert.equal(k.totals.likes, 12);
  assert.equal(k.trend.length, 7);
  assert.equal(k.trend[6].value, 80);
  assert.equal(k.current.followers, 13);

  // A refresh token that no longer works shows "reconnect" instead of failing.
  s.badRefresh = true;
  r = await call(e, "POST", "admin/social/tiktok/2/sync", { admin: "admin_secret", now: next + 2 * DAY });
  assert.match(r.data.error, /เชื่อมใหม่/);
});

test("cron: GET is refused and nothing linked means nothing to do", async () => {
  const e = env();
  let r = await call(e, "GET", "cron", { key: "" });
  assert.equal(r.status, 405);
  r = await call(e, "POST", "cron", { key: "" });
  assert.deepEqual(r.data, { done: null, error: "", remaining: 0 });
});
