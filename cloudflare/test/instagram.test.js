import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi } from "../lib/api.js";

const DAY = 86400_000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const ok = (j) => new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } });

function fakeIG(state = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    const q = u.searchParams;
    if (u.host === "api.instagram.com" && u.pathname === "/oauth/access_token") {
      const p = new URLSearchParams(String(init.body));
      assert.equal(p.get("client_id"), "789");
      assert.equal(p.get("code"), "icode");
      assert.equal(p.get("redirect_uri"), "https://a.pages.dev/api/social/instagram/callback");
      return ok({ data: [{ access_token: "ig_short", user_id: "17841", permissions: "instagram_business_basic" }] });
    }
    assert.equal(u.host, "graph.instagram.com");
    if (u.pathname === "/access_token") {
      assert.equal(q.get("grant_type"), "ig_exchange_token");
      assert.equal(q.get("access_token"), "ig_short");
      return ok({ access_token: "ig_long", expires_in: 5184000 });
    }
    if (u.pathname === "/refresh_access_token") {
      state.refreshed = true;
      return ok({ access_token: "ig_new", expires_in: 5184000 });
    }
    const path = u.pathname.replace("/v23.0", "");
    if (path === "/me") return ok({ user_id: "17841", username: "chessgameth", followers_count: 21, media_count: 2 });
    if (path === "/me/insights" && q.get("metric") === "reach") {
      const values = [];
      for (let t = Number(q.get("since")) * 1000 + DAY; t <= Number(q.get("until")) * 1000; t += DAY) values.push({ value: 5, end_time: day(t) + "T08:00:00+0000" });
      return ok({ data: [{ name: "reach", period: "day", values }] });
    }
    if (path === "/me/insights") {
      assert.equal(q.get("metric_type"), "total_value");
      return ok({ data: q.get("metric").split(",").map((name) => ({ name, total_value: { value: name === "views" ? 300 : 4 } })) });
    }
    if (path === "/me/media") {
      return ok({ data: [{ id: "m1", caption: "Pawn EP.1", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/m1/", timestamp: "2026-11-28T10:00:00+0000", like_count: 7, comments_count: 2 }] });
    }
    if (path === "/m1/insights") return ok({ data: [{ name: "views", values: [{ value: 120 }] }, { name: "reach", values: [{ value: 90 }] }, { name: "saved", values: [{ value: 3 }] }, { name: "shares", values: [{ value: 1 }] }] });
    throw new Error("unexpected " + u.host + u.pathname);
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

test("instagram: connect, daily reach, window totals, posts, token refresh", async (t) => {
  const now = Date.parse("2026-11-30T09:00:00Z");
  const st = {};
  t.mock.method(globalThis, "fetch", fakeIG(st).fetchFn);
  const e = { DB: fakeD1(), PROJECTS: "2|pk_test|rk_test|*|||395|Chess", TZ_OFFSET_MINUTES: "420", ADMIN_KEY: "admin_secret", INSTAGRAM_APP_ID: "789", INSTAGRAM_APP_SECRET: "isecret" };

  let r = await call(e, "POST", "admin/social/instagram/2/connect", { admin: "admin_secret", now });
  assert.equal(r.status, 200, r.error);
  const auth = new URL(r.data.url);
  assert.equal(auth.host, "www.instagram.com");
  assert.match(auth.searchParams.get("scope"), /instagram_business_manage_insights/);
  r = await call(e, "GET", `social/instagram/callback?code=icode&state=${encodeURIComponent(auth.searchParams.get("state"))}`, { key: "", now });
  assert.match(r.location, /social=instagram/);

  r = await call(e, "GET", "social?days=7", { now });
  const ig = r.data.instagram;
  assert.equal(ig.error, "");
  assert.equal(ig.name, "chessgameth");
  assert.equal(ig.followers, 21);
  assert.equal(ig.main, "reach");
  assert.equal(ig.totals.reach, 35);
  assert.equal(ig.window_days, 7);
  assert.equal(ig.window_totals.views, 300);
  assert.equal(ig.posts[0].views, 120);
  assert.equal(ig.posts[0].likes, 7);
  assert.ok(!st.refreshed);

  r = await call(e, "POST", "social/sync", { now: now + 8 * DAY });
  assert.equal(r.data.instagram.error, "");
  assert.ok(st.refreshed, "a week-old token is refreshed");
});
