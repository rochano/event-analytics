import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi } from "../lib/api.js";
import { makeState, readState, seal, unseal } from "../lib/youtube.js";

const DAY = 86400_000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// fakeYouTube answers Google's token, Data API and Analytics API endpoints.
function fakeYouTube(opts = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    url = String(url);
    calls.push({ url, body: init?.body ? String(init.body) : "" });
    const ok = (j) => new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url === "https://oauth2.googleapis.com/token") {
      const p = new URLSearchParams(String(init.body));
      if (p.get("grant_type") === "authorization_code") {
        assert.equal(p.get("code"), "code123");
        assert.equal(p.get("redirect_uri"), "https://a.pages.dev/api/youtube/callback");
        return ok({ access_token: "ya29.a", refresh_token: "1//refresh", expires_in: 3600 });
      }
      assert.equal(p.get("refresh_token"), "1//refresh");
      if (opts.revoked) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      return ok({ access_token: "ya29.b", expires_in: 3600 });
    }
    if (url === "https://oauth2.googleapis.com/revoke") return ok({});
    if (url.startsWith("https://www.googleapis.com/youtube/v3/channels")) {
      return ok({ items: [{ id: "UC123", snippet: { title: "Chess Game TH" }, statistics: { subscriberCount: "120", viewCount: "45000", videoCount: "30" } }] });
    }
    if (url.startsWith("https://www.googleapis.com/youtube/v3/videos")) {
      return ok({ items: [{ id: "vid1", snippet: { title: "Pawn EP.1" } }, { id: "vid2", snippet: { title: "Short clip" } }] });
    }
    if (url.startsWith("https://youtubeanalytics.googleapis.com/v2/reports")) {
      const q = new URL(url).searchParams;
      assert.equal(q.get("ids"), "channel==MINE");
      const rows = [];
      const last = Date.parse(q.get("endDate")) - 2 * DAY; // YouTube lags
      if (q.get("dimensions") === "day") {
        for (let t = Date.parse(q.get("startDate")); t <= last; t += DAY) rows.push([day(t), 100, 250.5, 3, 1, 10, 2, 1]);
      } else if (q.get("dimensions") === "day,insightTrafficSourceType") {
        for (let t = Date.parse(q.get("startDate")); t <= last; t += DAY) rows.push([day(t), "YT_SEARCH", 60, 150], [day(t), "SHORTS", 40, 20]);
      } else if (q.get("dimensions") === "video") {
        rows.push(["vid1", 900, 3000, 50], ["vid2", 400, 200, 12]);
      }
      return ok({ rows });
    }
    throw new Error("unexpected fetch " + url);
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
  DB: fakeD1(), PROJECTS: "2|pk_test|rk_test|*|||395|Chess", TZ_OFFSET_MINUTES: "420", ADMIN_KEY: "admin_secret",
  GOOGLE_OAUTH_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_OAUTH_CLIENT_SECRET: "csecret",
});

test("state and token sealing", async () => {
  const now = Date.now();
  const s = await makeState("k", 7, now);
  assert.equal(await readState("k", s, now), 7);
  assert.equal(await readState("other", s, now), null);
  assert.equal(await readState("k", s, now + 3600_000), null);
  assert.equal(await readState("k", s.replace(/^./, "x"), now), null);
  const sealed = await seal("secret", "1//abc");
  assert.ok(!sealed.includes("1//abc"));
  assert.equal(await unseal("secret", sealed), "1//abc");
  await assert.rejects(unseal("wrong", sealed));
});

test("connect, sync, report and unlink", async (t) => {
  const now = Date.parse("2026-11-29T09:00:00Z");
  const g = fakeYouTube();
  t.mock.method(globalThis, "fetch", g.fetchFn);
  const e = env();

  let r = await call(e, "GET", "youtube?days=30", { now });
  assert.equal(r.status, 200);
  assert.equal(r.data.linked, false);
  assert.equal(r.data.ready, true);

  // Only the admin can start a link.
  r = await call(e, "POST", "admin/youtube/2/connect", { admin: "nope", now });
  assert.equal(r.status, 401);
  r = await call(e, "POST", "admin/youtube/9/connect", { admin: "admin_secret", now });
  assert.equal(r.status, 404);
  r = await call(e, "POST", "admin/youtube/2/connect", { admin: "admin_secret", now });
  assert.equal(r.status, 200, r.error);
  const auth = new URL(r.data.url);
  assert.equal(auth.origin, "https://accounts.google.com");
  assert.equal(auth.searchParams.get("access_type"), "offline");
  assert.equal(auth.searchParams.get("redirect_uri"), "https://a.pages.dev/api/youtube/callback");
  const state = auth.searchParams.get("state");

  // A forged state is refused.
  r = await call(e, "GET", "youtube/callback?code=code123&state=bad.sig", { key: "", now });
  assert.equal(r.status, 302);
  assert.match(r.location, /youtube_error=/);

  // Google sends the owner back: link, then the first sync.
  r = await call(e, "GET", `youtube/callback?code=code123&state=${encodeURIComponent(state)}`, { key: "", now });
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/admin\.html\?youtube=ok/);
  const stored = e.DB.raw.prepare("SELECT refresh_token FROM youtube_links WHERE app_id = 2").get();
  assert.ok(stored.refresh_token.startsWith("v1."), "refresh token is encrypted");

  r = await call(e, "GET", "youtube?days=30", { now });
  assert.equal(r.status, 200, r.error);
  const y = r.data;
  assert.equal(y.linked, true);
  assert.equal(y.title, "Chess Game TH");
  assert.equal(y.subscribers, 120);
  assert.equal(y.error, "");
  assert.equal(y.to, day(now - 2 * DAY)); // ends at the last day YouTube has
  assert.equal(y.trend.length, 30);
  assert.equal(y.totals.views, 3000);
  assert.equal(y.previous.views, 3000);
  assert.equal(y.totals.subs_gained - y.totals.subs_lost, 60);
  assert.deepEqual(y.sources.map((s) => s.source), ["YT_SEARCH", "SHORTS"]);
  assert.equal(y.top_days, 90);
  assert.equal(y.top[0].title, "Pawn EP.1");

  r = await call(e, "GET", "youtube?days=7", { now });
  assert.equal(r.data.top_days, 7);

  // The admin list shows the channel.
  r = await call(e, "GET", "admin/youtube", { admin: "admin_secret", now });
  assert.equal(r.data.projects[0].title, "Chess Game TH");

  // A revoked permission is saved as an error the owner can act on.
  t.mock.method(globalThis, "fetch", fakeYouTube({ revoked: true }).fetchFn);
  r = await call(e, "POST", "admin/youtube/2/sync", { admin: "admin_secret", now: now + 3600_000 });
  assert.equal(r.status, 200);
  assert.match(r.data.error, /เชื่อมช่องใหม่/);

  r = await call(e, "DELETE", "admin/youtube/2", { admin: "admin_secret", now });
  assert.equal(r.data.linked, false);
  assert.equal(e.DB.raw.prepare("SELECT COUNT(*) AS n FROM yt_daily").get().n, 0);
});

test("without an OAuth client the tab explains the setup", async () => {
  const e = env();
  delete e.GOOGLE_OAUTH_CLIENT_SECRET;
  let r = await call(e, "GET", "youtube?days=30");
  assert.equal(r.data.ready, false);
  r = await call(e, "POST", "admin/youtube/2/connect", { admin: "admin_secret" });
  assert.equal(r.status, 503);
});
