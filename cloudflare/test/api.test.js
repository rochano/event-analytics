import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi, handleIngest } from "../lib/api.js";

const UA_MOBILE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const UA_DESK = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";

function env() {
  return { DB: fakeD1(), PROJECTS: "1|pk_test|rk_test|https://game.example.com,https://*.pages.dev|||90| Tavern  Knights ;2|pk_two|rk_two|*", TZ_OFFSET_MINUTES: "420" };
}

function post(e, body, headers = {}) {
  return handleIngest(new Request("https://a.pages.dev/e", {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "Content-Type": "text/plain", Origin: "https://game.example.com", "User-Agent": UA_DESK, ...headers },
  }), e);
}

async function get(e, path, key = "rk_test") {
  const res = await handleApi(new Request("https://a.pages.dev/api/" + path, { headers: { "X-Read-Key": key } }), e, Date.now() + 1); // ranges end before "now": count rows written this same ms
  const body = await res.json();
  return { status: res.status, body, data: body.data };
}

const count = (e) => {
  try { return e.DB.raw.prepare("SELECT COUNT(*) AS n FROM events").get().n; } catch { return 0; } // no table yet
};

const iso = (ms) => new Date(ms).toISOString();

// Three visits today: from Google (2 pages + a game event), ChatGPT (bounce),
// direct (bounce), plus web vitals and a funnel.
function sessions(now) {
  const t = (s) => iso(now - 3600_000 + s * 1000);
  const pv = (id, sid, s, path, ref, ua) => ({
    event: "$pageview", distinct_id: id, session_id: sid, timestamp: t(s),
    properties: { $current_url: "https://game.example.com" + path, $pathname: path, $referrer: ref, $user_agent: ua },
  });
  return [
    pv("u1", "s1", 0, "/about.html", "https://www.google.com/", UA_MOBILE),
    pv("u1", "s1", 30, "/", "https://game.example.com/about.html", UA_MOBILE),
    { event: "stage_start", distinct_id: "u1", session_id: "s1", timestamp: t(40), properties: { stage: 1 } },
    { event: "stage_clear", distinct_id: "u1", session_id: "s1", timestamp: t(100), properties: { stage: 1 } },
    pv("u2", "s2", 10, "/about.html", "https://chatgpt.com/", UA_DESK),
    { event: "stage_start", distinct_id: "u3", session_id: "s3", timestamp: t(5) },
    pv("u3", "s3", 0, "/", "", UA_DESK),
    { event: "$web_vitals", distinct_id: "u1", session_id: "s1", timestamp: t(31),
      properties: { $pathname: "/about.html", lcp: 1800, inp: 120, cls: 0.02, fcp: 900, ttfb: 300, $user_agent: UA_MOBILE } },
  ];
}

test("ingest then every dashboard route", async () => {
  const e = env();
  const now = Date.now();
  let res = await post(e, { api_key: "pk_test", sent_at: iso(Date.now()), batch: sessions(now) });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://game.example.com");
  assert.equal(count(e), 8);

  const ov = await get(e, "overview?days=7");
  assert.equal(ov.status, 200);
  assert.equal(ov.data.current.visitors, 3);
  assert.equal(ov.data.current.pageviews, 4);
  assert.equal(ov.data.current.events, 8);
  assert.equal(ov.data.current.sessions, 3);
  assert.ok(Math.abs(ov.data.current.bounce_rate - 1 / 3) < 1e-9); // s3 has one page but played, so only s2 bounced
  assert.equal(ov.data.active_now >= 0, true);

  const tr = await get(e, "trend?days=7");
  assert.equal(tr.data.length, 7);
  assert.equal(tr.data.reduce((a, p) => a + p.events, 0), 8);
  const hr = await get(e, "trend?days=1&interval=hour&event=%24pageview");
  assert.equal(hr.data.reduce((a, p) => a + p.events, 0), 4);

  const pages = await get(e, "breakdown?dim=pathname&event=%24pageview&limit=8&days=7");
  assert.deepEqual(pages.data[0], { value: "/about.html", events: 2, users: 2 });
  const dev = await get(e, "breakdown?dim=device_type&days=7");
  assert.ok(dev.data.find((r) => r.value === "Mobile"));
  assert.equal((await get(e, "breakdown?dim=nope")).status, 400);

  const evs = await get(e, "events?days=7");
  assert.ok(evs.data.find((r) => r.value === "stage_start" && r.users === 2));
  const ord = Object.fromEntries(evs.data.map((r) => [r.value, r.order]));
  assert.equal(ord.stage_start, 2.5); // 3rd for u1, 2nd for u3
  assert.equal(ord.stage_clear, 4);
  assert.ok(ord.$pageview < ord.stage_start);

  const fn = await get(e, "funnel?days=7&steps=stage_start,stage_clear&window=3600");
  assert.deepEqual(fn.data, [{ event: "stage_start", users: 2 }, { event: "stage_clear", users: 1 }]);
  assert.equal((await get(e, "funnel?steps=a")).status, 400);

  const ret = await get(e, "retention?weeks=4");
  assert.equal(ret.data.length, 4);
  assert.equal(ret.data[3].size, 3);
  assert.equal(ret.data[3].users.length, 1);

  const lv = await get(e, "live?limit=5");
  assert.equal(lv.data.events.length, 5);
  assert.ok(lv.data.events[0].timestamp.endsWith("Z"));

  const seo = await get(e, "seo?days=7");
  const by = Object.fromEntries(seo.data.channels.map((c) => [c.channel, c]));
  assert.equal(seo.data.sessions, 3);
  assert.equal(by["Organic Search"].sessions, 1);
  assert.equal(by.AI.sessions, 1);
  assert.equal(by.Direct.sessions, 1);
  assert.equal(by["Organic Search"].bounce_rate, 0); // two pages and a game event
  assert.equal(by.AI.bounce_rate, 1);
  assert.equal(by.Direct.bounce_rate, 0); // stage_start is a custom event
  const about = seo.data.landing.find((l) => l.page === "/about.html");
  assert.deepEqual([about.sessions, about.search, about.ai], [2, 1, 1]);
  assert.equal(seo.data.landing.find((l) => l.page === "/").sessions, 1); // first-touch landing

  const vit = await get(e, "vitals?days=7");
  assert.equal(vit.data.overall.find((v) => v.metric === "lcp").p75, 1800);
  assert.equal(vit.data.by_device[0].key, "Mobile");
  assert.equal(vit.data.by_page[0].key, "/about.html");

  const ins = await get(e, "insights?days=7");
  assert.ok(Array.isArray(ins.data));
  assert.equal(ins.data[0].kind, "low_traffic");

  const cfg = await get(e, "config");
  assert.deepEqual(cfg.body, { app_id: 1, name: "Tavern  Knights", write_key: "pk_test", collector_url: "https://a.pages.dev", timezone: "UTC+07:00" });

  // Second call is served from cache.
  const again = await handleApi(new Request("https://a.pages.dev/api/overview?days=7", { headers: { "X-Read-Key": "rk_test" } }), e);
  assert.equal(again.headers.get("X-Cache"), "hit");
});

test("auth, tenancy and origin rules", async () => {
  const e = env();
  assert.equal((await post(e, [{ event: "a", distinct_id: "u" }], { "X-Api-Key": "nope" })).status, 401);
  assert.equal((await get(e, "overview", "nope")).status, 401);
  assert.equal((await get(e, "overview", "")).status, 401);

  // Wrong origin: answered 204, nothing stored.
  let res = await post(e, [{ event: "a", distinct_id: "u" }], { "X-Api-Key": "pk_test", Origin: "https://evil.com" });
  assert.equal(res.status, 204);
  assert.equal(count(e), 0);

  // The dashboard's own origin is always allowed (test-event button).
  res = await post(e, [{ event: "t", distinct_id: "u" }], { "X-Api-Key": "pk_test", Origin: "https://a.pages.dev" });
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://a.pages.dev");
  assert.equal(count(e), 1);

  // Wildcard origin and key in the query string.
  res = await handleIngest(new Request("https://a.pages.dev/e?k=pk_test", {
    method: "POST", body: '[{"event":"a","distinct_id":"u"},{"event":"","distinct_id":"bad"}]',
    headers: { Origin: "https://preview.pages.dev" },
  }), e);
  assert.equal(res.status, 204);
  assert.equal(count(e), 2); // invalid one dropped

  // Project 2 cannot see project 1's rows.
  await post(e, [{ event: "b", distinct_id: "v" }], { "X-Api-Key": "pk_two", Origin: "https://other.com" });
  assert.equal((await get(e, "overview?days=1", "rk_two")).data.current.events, 1);
  assert.equal((await get(e, "overview?days=1", "rk_test")).data.current.events, 2);

  assert.equal((await post(e, "not json", { "X-Api-Key": "pk_test" })).status, 400);
  assert.equal((await post(e, [], { "X-Api-Key": "pk_test" })).status, 400);
  const pre = await handleIngest(new Request("https://a.pages.dev/e", { method: "OPTIONS", headers: { Origin: "https://x.com" } }), e);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), "https://x.com");
});

test("gzip body", async () => {
  const e = env();
  const gz = new Blob([JSON.stringify([{ event: "a", distinct_id: "u" }])]).stream().pipeThrough(new CompressionStream("gzip"));
  const res = await handleIngest(new Request("https://a.pages.dev/e", {
    method: "POST", body: await new Response(gz).arrayBuffer(), headers: { "X-Api-Key": "pk_test", "Content-Encoding": "gzip" },
  }), e);
  assert.equal(res.status, 204);
  assert.equal(count(e), 1);
});

test("real visitors leave out bots and the site's own traffic; aud=all keeps them", async () => {
  const e = env();
  const now = Date.now();
  const t = (s) => iso(now - 3600_000 + s * 1000);
  const pv = (id, props = {}, ua = UA_MOBILE) => ({
    event: "$pageview", distinct_id: id, session_id: "s_" + id, timestamp: t(1),
    properties: { $current_url: "https://game.example.com/", $user_agent: ua, ...props },
  });
  const res = await post(e, { api_key: "pk_test", batch: [
    pv("human", { player_type: "human" }),
    pv("new", {}),
    pv("owner", { player_type: "owner" }),
    pv("ours", { player_type: "our_bot" }),
    pv("theirs", { player_type: "outside_bot" }),
    pv("gbot", {}, "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36 (compatible; Googlebot/2.1)"),
    pv("pw", { $webdriver: true }, UA_DESK),
    pv("headless", {}, "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/120.0 Safari/537.36"),
    { event: "game_start", distinct_id: "owner", session_id: "s_owner", timestamp: t(2), properties: { player_type: "owner" } },
    pv("slow", {}),
    { event: "$web_vitals", distinct_id: "slow", session_id: "s_slow", timestamp: t(3), properties: { fcp: 23000, lcp: 23000, $user_agent: UA_MOBILE } },
    { event: "$web_vitals", distinct_id: "human", session_id: "s_human", timestamp: t(3), properties: { fcp: 900, lcp: 1200, inp: 300, $user_agent: UA_MOBILE } },
  ] });
  assert.equal(res.status, 204);
  assert.equal((await get(e, "overview?days=3")).data.current.visitors, 2);
  assert.equal((await get(e, "overview?days=3&aud=all")).data.current.visitors, 9);
  const types = (await get(e, "breakdown?dim=player_type&aud=all&days=3")).data;
  assert.deepEqual(Object.fromEntries(types.map((x) => [x.value, x.users])), { "": 6, human: 1, owner: 1, our_bot: 1, outside_bot: 1 });
  const dev = (await get(e, "breakdown?dim=device_type&aud=all&days=3")).data;
  assert.equal(dev.find((x) => x.value === "Bot").users, 3);
  assert.deepEqual((await get(e, "events?days=3")).data.map((x) => x.value).sort(), ["$pageview", "$web_vitals"]);
});

test("sources: channel, touched, played, time; hours by local hour", async () => {
  const e = env();
  const now = Date.now();
  const t = (s) => iso(now - 3600_000 + s * 1000);
  const ev = (event, id, s, props = {}, extra = {}) => ({ event, distinct_id: id, session_id: "s_" + id, timestamp: t(s), properties: { $user_agent: UA_MOBILE, ...props }, ...extra });
  const batch = [
    // Came from a Google search, played and finished, the game reported 95 active seconds.
    ev("$pageview", "g1", 0, { $current_url: "https://game.example.com/", $pathname: "/", $referrer: "https://www.google.co.th/" }),
    ev("game_start", "g1", 5, { player_type: "human", first_src: "google/organic" }),
    ev("game_end", "g1", 200, { player_type: "human", first_src: "google/organic" }),
    ev("visit_time", "g1", 210, { player_type: "human", first_src: "google/organic", active: 95, secs: 120 }),
    // A shorts link opened but never touched: counted as a visitor, not as touched.
    ev("$pageview", "y1", 0, { $current_url: "https://game.example.com/?utm_source=youtube&utm_medium=shorts", $pathname: "/" }),
    ev("puzzle_start", "y1", 2, { player_type: "unknown" }),
    // Direct, touched, no visit_time: time falls back to the session span (40 s).
    ev("$pageview", "d1", 0, { $current_url: "https://game.example.com/", $pathname: "/" }),
    ev("puzzle_start", "d1", 40, { player_type: "human" }),
  ];
  const res = await post(e, { api_key: "pk_test", sent_at: iso(Date.now()), batch });
  assert.equal(res.status, 204);
  const { data } = await get(e, "sources?days=7&aud=all");
  const by = Object.fromEntries(data.map((r) => [r.value, r]));
  assert.equal(by["google/organic"].human, 1);
  assert.equal(by["google/organic"].played, 1);
  assert.equal(by["google/organic"].finished, 1);
  assert.equal(by["google/organic"].median_secs, 95);
  assert.equal(by["youtube/shorts"].visitors, 1);
  assert.equal(by["youtube/shorts"].human, 0);
  assert.equal(by.direct.median_secs, 40);
  const dev = await get(e, "sources?days=7&by=device&aud=all");
  assert.equal(dev.data[0].value, "Mobile");
  assert.equal((await get(e, "sources?by=nope")).status, 400);
  const h = (await get(e, "hours?days=7&aud=all")).data;
  assert.equal(h.hours.length, 24);
  assert.equal(h.weekdays.length, 7);
  assert.equal(h.hours.reduce((a, x) => a + x.events, 0), 8);
  const hour = new Date(now - 3600_000 + 420 * 60000).getUTCHours(); // TZ_OFFSET_MINUTES 420: Bangkok hour
  assert.ok(h.hours[hour].events > 0);
  const touched = (await get(e, "hours?days=7&aud=all&touched=1")).data;
  assert.equal(touched.hours.reduce((a, x) => a + x.events, 0), 6); // y1 never touched
  const gs = (await get(e, "hours?days=7&aud=all&event=game_start")).data;
  assert.equal(gs.hours.reduce((a, x) => a + x.events, 0), 1);
  const fs = (await get(e, "breakdown?dim=first_src&days=7&aud=all")).data;
  assert.ok(fs.some((r) => r.value === "google/organic"));
});

test("shop: moments with and without a product, what players did next, feelings", async () => {
  const e = env();
  const now = Date.now();
  const t = (s) => iso(now - 3 * 86400_000 + s * 1000);
  const ev = (event, id, s, props = {}) => ({ event, distinct_id: id, session_id: "s_" + id, timestamp: t(s), properties: { $user_agent: UA_MOBILE, player_type: "human", ...props } });
  const batch = [
    // a: game ends, product shown (old event, no where = result card), plays again, answers "up", comes back 2 days later
    ev("game_end", "a", 0), ev("shop_view", "a", 3, { item: "x" }), ev("shop_feel", "a", 9, { v: "up", where: "result" }),
    ev("game_start", "a", 60), ev("visit_time", "a", 400, { active: 300, after_shop: 240, where: "result" }),
    ev("puzzle_start", "a", 2 * 86400),
    // b: game ends, product shown, taps "down" (card closes), then nothing: left
    ev("game_end", "b", 0), ev("shop_view", "b", 2, { where: "result" }), ev("shop_feel", "b", 8, { v: "down", where: "result" }),
    // c: game ends, no product (English), plays again
    ev("game_end", "c", 0), ev("game_start", "c", 30),
    // d: puzzle solved, product shown, clicks it
    ev("puzzle_solved", "d", 0), ev("shop_view", "d", 1, { where: "puzzle" }), ev("shop_click", "d", 20, { where: "puzzle" }),
    // f: watches Live, pin shown then closed
    ev("live_watch", "f", 0), ev("shop_view", "f", 5, { where: "live", spot: "pin" }), ev("shop_pin_close", "f", 40, { where: "live" }),
    // the owner is never counted
    ev("game_end", "o", 0, { player_type: "owner" }), ev("shop_view", "o", 2, { player_type: "owner" }),
  ];
  assert.equal((await post(e, { api_key: "pk_test", sent_at: iso(Date.now()), batch })).status, 204);
  const { data, status } = { ...(await get(e, "shop?days=7")) };
  assert.equal(status, 200);
  const by = Object.fromEntries(data.map((r) => [r.place, r]));
  assert.deepEqual(by.result.with, { moments: 2, play_on: 1, left: 1, back: 1 });
  assert.deepEqual(by.result.without, { moments: 1, play_on: 1, left: 0, back: 0 });
  assert.equal(by.result.viewers, 2);
  assert.equal(by.result.feel_up, 1);
  assert.equal(by.result.feel_down, 1);
  assert.equal(by.result.after_median_secs, 240);
  assert.equal(by.puzzle.with.moments, 1);
  assert.equal(by.puzzle.clickers, 1);
  assert.equal(by.live.closes, 1);
  assert.equal(by.live.with.left, 1); // closing the pin and nothing else = left
});

test("foryou: personal vs control group, openings per showing, watching, coming back", async () => {
  const e = env();
  const now = Date.now();
  const t = (s) => iso(now - 3 * 86400_000 + s * 1000);
  const ev = (event, id, s, props = {}) => ({ event, distinct_id: id, session_id: "s_" + id, timestamp: t(s), properties: { $user_agent: UA_MOBILE, player_type: "human", ...props } });
  const batch = [
    // a (personal): Live rows shown, a row opened, watched 60 s, a game finished, 10 active minutes, back the next day
    ev("feed_show", "a", 0, { fy: "p", slot: "rows" }), ev("feed_open", "a", 5, { fy: "p", slot: "rows" }),
    ev("feed_watch", "a", 65, { fy: "p", slot: "rows", secs: 60, done: 0 }), ev("game_end", "a", 400, { fy: "p" }),
    ev("visit_time", "a", 600, { fy: "p", active: 600 }), ev("game_start", "a", 86400 + 10, { fy: "p" }),
    // b (personal): rows shown twice, nothing opened
    ev("feed_show", "b", 0, { fy: "p", slot: "rows" }), ev("feed_show", "b", 60, { fy: "p", slot: "rows" }),
    // c (control): stage shown, opened, watched 10 s
    ev("feed_show", "c", 0, { fy: "c", slot: "stage" }), ev("feed_open", "c", 3, { fy: "c", slot: "stage" }),
    ev("feed_watch", "c", 13, { fy: "c", slot: "stage", secs: 10, done: 0 }),
    // events from before the test (no fy) are left out
    ev("game_end", "z", 0),
  ];
  assert.equal((await post(e, { api_key: "pk_test", sent_at: iso(Date.now()), batch })).status, 204);
  const { data, status } = { ...(await get(e, "foryou?days=7")) };
  assert.equal(status, 200);
  const by = Object.fromEntries(data.map((r) => [r.arm, r]));
  assert.equal(by.p.people, 2);
  assert.equal(by.p.back, 1);
  assert.equal(by.p.games, 1);
  const rows = by.p.slots.find((x) => x.slot === "rows");
  assert.deepEqual([rows.shows, rows.opens, rows.openers, rows.watched, rows.liked, rows.median_secs], [3, 1, 1, 1, 1, 60]);
  assert.equal(by.c.people, 1);
  const stage = by.c.slots.find((x) => x.slot === "stage");
  assert.deepEqual([stage.shows, stage.opens, stage.liked], [1, 1, 0]);
});

test("notebook: card group vs no-card group, opened, shared, coming back within 7 days, arrivals from shared links", async () => {
  const e = env();
  const now = Date.now();
  const t = (s) => iso(now - 6.5 * 86400_000 + s * 1000);
  const ev = (event, id, s, props = {}, extra = {}) => ({ event, distinct_id: id, session_id: "s_" + id, timestamp: t(s), properties: { $user_agent: UA_MOBILE, player_type: "human", ...props }, ...extra });
  const batch = [
    // a (sees it): card ready, opened, shared, back two days later with a finished game and 5 active minutes
    ev("notebook_ready", "a", 0, { nb: "s" }), ev("notebook_open", "a", 10, { nb: "s" }), ev("notebook_share", "a", 30, { nb: "s", how: "share" }),
    ev("game_end", "a", 2 * 86400, { nb: "s" }), ev("visit_time", "a", 2 * 86400 + 60, { nb: "s", active: 300 }),
    // a friend opening the shared link
    ev("pageview", "f", 3 * 86400, { nb: "c", $current_url: "https://game.example.com/chess/?utm_source=card&utm_medium=share&utm_campaign=notebook" }),
    // b (sees it): ready, never opened, never back
    ev("notebook_ready", "b", 0, { nb: "s" }),
    // c (no card): ready, back the next day
    ev("notebook_ready", "c", 0, { nb: "c" }), ev("game_start", "c", 86400 + 5, { nb: "c" }), ev("game_end", "c", 86400 + 400, { nb: "c" }),
    // d: events but no week full enough: not counted
    ev("game_end", "d", 0, { nb: "c" }),
  ];
  assert.equal((await post(e, { api_key: "pk_test", sent_at: iso(Date.now()), batch })).status, 204);
  const { data, status } = { ...(await get(e, "notebook?days=30")) };
  assert.equal(status, 200);
  const by = Object.fromEntries(data.arms.map((r) => [r.arm, r]));
  assert.deepEqual([by.s.people, by.s.opened, by.s.sharers, by.s.shares, by.s.back7], [2, 1, 1, 1, 1]);
  assert.equal(by.s.games7_per_person, 0.5);
  assert.equal(by.s.active7_min_per_person, 2.5);
  assert.deepEqual([by.c.people, by.c.opened, by.c.back7, by.c.games7_per_person], [1, 0, 1, 1]);
  assert.equal(data.arrivals, 1);
});

test("ingest: a project's extra origins (domain move) are allowed, others still dropped", async () => {
  const e = { DB: fakeD1(), PROJECTS: "2|pk_PWISABtpdWHyyxXUWQldREB4|rk_c|https://rochano.github.io|||395|Chess", TZ_OFFSET_MINUTES: "420" };
  for (const o of ["https://rochano.github.io", "https://chessgameth.com", "https://www.chessgameth.com"]) {
    const res = await post(e, [{ event: "game_start", distinct_id: "u" }], { "X-Api-Key": "pk_PWISABtpdWHyyxXUWQldREB4", Origin: o });
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), o, o);
  }
  const bad = await post(e, [{ event: "x", distinct_id: "u" }], { "X-Api-Key": "pk_PWISABtpdWHyyxXUWQldREB4", Origin: "https://evil.com" });
  assert.equal(bad.headers.get("Access-Control-Allow-Origin"), null);
});

test("geo: Thai vs foreign visitors in every report; sources by game language; language breakdowns", async () => {
  const e = env();
  const now = Date.now();
  const t = (s) => iso(now - 3600_000 + s * 1000);
  const ev = (event, id, s, props = {}) => ({ event, distinct_id: id, session_id: "s_" + id, timestamp: t(s), properties: { $user_agent: UA_MOBILE, player_type: "human", ...props } });
  const send = async (batch, cc) => assert.equal((await post(e, { api_key: "pk_test", sent_at: iso(Date.now()), batch }, { "CF-IPCountry": cc })).status, 204);
  await send([ev("$pageview", "th1", 0, { lang: "th", dl: "th-TH" }), ev("game_start", "th1", 5, { lang: "th", dl: "th-TH", first_src: "tiktok/referral" })], "TH");
  await send([ev("$pageview", "us1", 0, { lang: "en", dl: "en-US" }), ev("game_start", "us1", 5, { lang: "en", dl: "en-US", first_src: "reddit/social" })], "US");
  await send([ev("$pageview", "gb1", 0, { lang: "en", dl: "en-GB", first_src: "reddit/social" })], "GB");
  await send([ev("$pageview", "xx1", 0, {})], ""); // country unknown: in neither group

  const ov = async (q) => (await get(e, "overview?days=7&aud=all" + q)).data.current;
  const all = await ov(""), th = await ov("&geo=TH"), abroad = await ov("&geo=-th");
  const n = (o) => o.visitors;
  assert.equal(n(all), 4);
  assert.equal(n(th), 1);
  assert.equal(n(abroad), 2);

  const src = Object.fromEntries((await get(e, "sources?days=7&aud=all&geo=-TH")).data.map((r) => [r.value, r]));
  assert.equal(src["reddit/social"].visitors, 2);
  assert.equal(src["reddit/social"].played, 1);
  assert.equal(src["tiktok/referral"], undefined);

  const lang = Object.fromEntries((await get(e, "sources?days=7&aud=all&by=lang")).data.map((r) => [r.value, r]));
  assert.equal(lang.en.visitors, 2);
  assert.equal(lang.th.visitors, 1);
  assert.equal(lang["?"].visitors, 1);

  const dl = (await get(e, "breakdown?dim=device_lang&days=7&aud=all&event=$pageview")).data;
  assert.ok(dl.some((r) => r.value === "en"));
  assert.ok(dl.some((r) => r.value === "th"));
  assert.ok((await get(e, "breakdown?dim=lang&days=7&aud=all")).data.some((r) => r.value === "en"));

  const ret = (await get(e, "retention?weeks=2&aud=all&geo=-TH")).data;
  assert.equal(ret[ret.length - 1].size, 2);

  assert.equal((await get(e, "overview?geo=Thailand")).status, 400);
  assert.equal((await get(e, "overview?geo=T'H")).status, 400);
});
