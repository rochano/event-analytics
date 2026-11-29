import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi } from "../lib/api.js";

const DAY = 86400_000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const ok = (j) => new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } });

// fakeGraph answers graph.facebook.com for Facebook Login + Instagram on a Page.
function fakeGraph(opts = {}) {
  const fetchFn = async (url) => {
    const u = new URL(String(url));
    assert.equal(u.host, "graph.facebook.com");
    const q = u.searchParams;
    const path = u.pathname.replace("/v25.0", "");
    if (path === "/oauth/access_token") {
      if (q.get("code")) {
        assert.equal(q.get("redirect_uri"), "https://a.pages.dev/api/social/instagram/callback");
        return ok({ access_token: "short_user" });
      }
      return ok({ access_token: "long_user" });
    }
    if (path === "/me/accounts") {
      return ok({ data: [
        { id: "222", name: "No IG Page", access_token: "page_222" },
        { id: "111", name: "Chess Game TH", access_token: "page_111" },
      ] });
    }
    const tok = q.get("access_token");
    if (path === "/222") return ok({ id: "222" });
    if (path === "/111") {
      assert.equal(tok, "page_111");
      if (opts.noIG) return ok({ id: "111" });
      return ok({ id: "111", instagram_business_account: { id: "1784", username: "chessgameth", followers_count: 20 } });
    }
    assert.equal(tok, "page_111", "Instagram calls use the Page token");
    if (path === "/1784") return ok({ username: "chessgameth", followers_count: 21, media_count: 2 });
    if (path === "/1784/insights" && q.get("metric") === "reach") {
      const values = [];
      for (let t = Number(q.get("since")) * 1000 + DAY; t <= Number(q.get("until")) * 1000; t += DAY) values.push({ value: 5, end_time: day(t) + "T08:00:00+0000" });
      return ok({ data: [{ name: "reach", period: "day", values }] });
    }
    if (path === "/1784/insights") {
      assert.equal(q.get("metric_type"), "total_value");
      return ok({ data: q.get("metric").split(",").map((name) => ({ name, total_value: { value: name === "views" ? 300 : 4 } })) });
    }
    if (path === "/1784/media") {
      return ok({ data: [{ id: "m1", caption: "Pawn EP.1", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/m1/", timestamp: "2026-11-28T10:00:00+0000", like_count: 7, comments_count: 2 }] });
    }
    if (path === "/m1/insights") return ok({ data: [{ name: "views", values: [{ value: 120 }] }, { name: "reach", values: [{ value: 90 }] }, { name: "saved", values: [{ value: 3 }] }, { name: "shares", values: [{ value: 1 }] }] });
    throw new Error("unexpected " + path);
  };
  return { fetchFn };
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

const env = () => ({ DB: fakeD1(), PROJECTS: "2|pk_test|rk_test|*|||395|Chess", TZ_OFFSET_MINUTES: "420", ADMIN_KEY: "admin_secret", META_APP_ID: "123", META_APP_SECRET: "msecret", META_CONFIG_ID: "cfg1" });

async function connect(e, now) {
  const r = await call(e, "POST", "admin/social/instagram/2/connect", { admin: "admin_secret", now });
  assert.equal(r.status, 200, r.error);
  const auth = new URL(r.data.url);
  assert.equal(auth.host, "www.facebook.com");
  assert.equal(auth.searchParams.get("config_id"), "cfg1");
  return call(e, "GET", `social/instagram/callback?code=icode&state=${encodeURIComponent(auth.searchParams.get("state"))}`, { key: "", now });
}

test("instagram: connect through a Page, daily reach, window totals, posts", async (t) => {
  const now = Date.parse("2026-11-30T09:00:00Z");
  t.mock.method(globalThis, "fetch", fakeGraph().fetchFn);
  const e = env();
  e.META_IG_CONFIG_ID = "igcfg";
  let r = await call(e, "POST", "admin/social/instagram/2/connect", { admin: "admin_secret", now });
  assert.equal(new URL(r.data.url).searchParams.get("config_id"), "igcfg");
  delete e.META_IG_CONFIG_ID;

  r = await connect(e, now);
  assert.match(r.location, /social=instagram/);
  assert.match(r.location, /chessgameth/);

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
  assert.equal(r.data.facebook.linked, false, "instagram has its own link");
});

test("instagram: a Page without a linked Instagram account explains what to do", async (t) => {
  t.mock.method(globalThis, "fetch", fakeGraph({ noIG: true }).fetchFn);
  const r = await connect(env(), Date.parse("2026-11-30T09:00:00Z"));
  assert.match(decodeURIComponent(r.location), /social_error=.*Instagram/);
});
