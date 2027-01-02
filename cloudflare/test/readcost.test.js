// D1's free plan allows 5M rows read a day. These tests count the rows the dashboard reads from events, so a
// change that scans the whole table on every query (what used up the quota on 2026-12-20) fails here.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi, resetMemoryCache, TTL, BUDGET, readsKey, LOCK_MS } from "../lib/api.js";
import { ensureSchema, insertRows, isBotRow, SCHEMA } from "../lib/schema.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 12);

function row(ts, id, event = "$pageview", extra = {}) {
  return {
    ts, event, uuid: "", distinct_id: id, session_id: id + "-s", url: "", pathname: "/", referrer_domain: "", utm_source: "",
    utm_medium: "", utm_campaign: "", country_code: "TH", device_type: "Mobile", os: "", browser: "", props: "{}", ...extra,
  };
}

// old: rows older than 90 days; recent: rows in the last day.
async function setup(old, recent) {
  const d = fakeD1();
  await ensureSchema(d);
  const rows = [];
  for (let i = 0; i < old; i++) rows.push(row(NOW - 100 * DAY - i * 1000, "old" + (i % 50)));
  for (let i = 0; i < recent; i++) rows.push(row(NOW - 3600_000 - i * 1000, "u" + (i % 10)));
  rows.push(row(NOW - 3600_000, "crawler", "$pageview", { device_type: "Bot" }));
  rows.push(row(NOW - 3600_000, "preview", "$web_vitals", { props: JSON.stringify({ fcp: 23000 }) }));
  for (let i = 0; i < rows.length; i += 200) await insertRows(d, 1, rows.slice(i, i + 200));
  // Count every row read from events through a view with a counting function.
  const meter = { n: 0 };
  d.raw.function("cnt", { deterministic: false }, () => { meter.n++; return 1; });
  d.raw.exec("ALTER TABLE events RENAME TO events_raw; CREATE TEMP VIEW events AS SELECT * FROM events_raw WHERE cnt();");
  return { e: { DB: d, PROJECTS: "1|pk|rk|*", TZ_OFFSET_MINUTES: "420" }, meter };
}

async function get(e, path) {
  const saves = [];
  const res = await handleApi(new Request("https://a.pages.dev/api/" + path, { headers: { "X-Read-Key": "rk" } }), e, NOW, (p) => saves.push(p));
  await Promise.all(saves);
  return { res, body: await res.json() };
}

test("bot visitors are recorded at ingest and left out of real reports", async () => {
  assert.equal(isBotRow(row(0, "a", "$pageview", { device_type: "Bot" })), true);
  assert.equal(isBotRow(row(0, "a", "$web_vitals", { props: '{"fcp":23000}' })), true);
  assert.equal(isBotRow(row(0, "a", "$web_vitals", { props: '{"fcp":23000,"inp":80}' })), false); // touched: a person
  assert.equal(isBotRow(row(0, "a", "$web_vitals", { props: '{"fcp":900}' })), false);
  const { e } = await setup(0, 20);
  resetMemoryCache();
  const ids = e.DB.raw.prepare("SELECT distinct_id FROM bots ORDER BY distinct_id").all().map((r) => r.distinct_id);
  assert.deepEqual(ids, ["crawler", "preview"]);
  const real = await get(e, "overview?days=1");
  assert.equal(real.body.data.current.visitors, 10);
  const all = await get(e, "overview?days=1&aud=all");
  assert.equal(all.body.data.current.visitors, 12);
});

test("bots stored before the bots table existed are filled in once", async () => {
  const d = fakeD1();
  d.raw.exec(SCHEMA[0]);
  d.raw.prepare("INSERT INTO events (app_id, ts, event, distinct_id, device_type, props) VALUES (1, 1, '$pageview', 'oldbot', 'Bot', '{}')").run();
  d.raw.prepare("INSERT INTO events (app_id, ts, event, distinct_id, device_type, props) VALUES (1, 1, '$web_vitals', 'slow', 'Mobile', '{\"fcp\":16000}')").run();
  d.raw.prepare("INSERT INTO events (app_id, ts, event, distinct_id, device_type, props) VALUES (1, 1, '$pageview', 'person', 'Mobile', '{}')").run();
  await ensureSchema(d);
  assert.deepEqual(d.raw.prepare("SELECT distinct_id FROM bots ORDER BY 1").all().map((r) => r.distinct_id), ["oldbot", "slow"]);
});

test("real-visitor reports read only the rows in their date range", async () => {
  const { e, meter } = await setup(5000, 100);
  resetMemoryCache();
  for (const p of ["overview?days=1", "trend?days=1", "breakdown?dim=pathname&days=1", "sources?days=1", "hours?touched=1&days=1", "seo?days=1", "retention?weeks=8"]) {
    meter.n = 0;
    const { res } = await get(e, p);
    assert.equal(res.status, 200, p);
    // overview reads the range twice (+ previous day + active now); none may touch the 5,000 old rows.
    assert.ok(meter.n < 1000, `${p} read ${meter.n} event rows`);
  }
});

test("a second dashboard load reads the shared cache, not events, even in a new isolate", async () => {
  const { e, meter } = await setup(0, 200);
  resetMemoryCache();
  const paths = ["overview?days=30", "trend?days=30", "breakdown?dim=country_code&limit=8&days=30", "sources?by=source&days=30",
    "hours?touched=1&days=30", "insights?days=30", "seo?days=30", "vitals?days=30", "events?days=30", "retention?weeks=8"];
  const first = [];
  for (const p of paths) {
    const { res, body } = await get(e, p);
    assert.equal(res.headers.get("X-Cache"), "miss", p);
    assert.match(res.headers.get("X-Rows-Read") || "", /^\d+$/);
    first.push(JSON.stringify(body));
  }
  assert.ok(meter.n > 0);
  resetMemoryCache(); // another isolate
  meter.n = 0;
  for (const [i, p] of paths.entries()) {
    const { res, body } = await get(e, p);
    assert.equal(res.headers.get("X-Cache"), "shared", p);
    assert.equal(JSON.stringify(body), first[i]);
  }
  assert.equal(meter.n, 0);
  // Once the time is up, it is computed again.
  const later = await handleApi(new Request("https://a.pages.dev/api/overview?days=30", { headers: { "X-Read-Key": "rk" } }), e, NOW + TTL.overview * 1000 + 1);
  assert.equal(later.headers.get("X-Cache"), "miss");
});

test("near the daily read limit old answers are served, and nothing new is computed past the stop line", async () => {
  const { e } = await setup(0, 20);
  resetMemoryCache();
  const get2 = async (path, now) => {
    const saves = [];
    const res = await handleApi(new Request("https://a.pages.dev/api/" + path, { headers: { "X-Read-Key": "rk" } }), e, now, (p) => saves.push(p));
    await Promise.all(saves);
    return { res, body: await res.json() };
  };
  const first = await get2("overview?days=1", NOW);
  assert.equal(first.res.headers.get("X-Cache"), "miss");
  const spend = (n, now) => e.DB.raw.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(readsKey(now), String(n));
  const later = NOW + 30 * 60_000;

  resetMemoryCache();
  spend(BUDGET.soft, later);
  const soft = await get2("overview?days=1", later);
  assert.equal(soft.res.headers.get("X-Cache"), "stale");
  assert.equal(soft.body.computed_at, first.body.computed_at);

  resetMemoryCache(); // older than softAge: computed again while under the hard line
  assert.equal((await get2("overview?days=1", NOW + 2 * 3600_000)).res.headers.get("X-Cache"), "miss");

  resetMemoryCache();
  spend(BUDGET.hard, NOW + 5 * 3600_000);
  assert.equal((await get2("overview?days=1", NOW + 5 * 3600_000)).res.headers.get("X-Cache"), "stale");

  spend(BUDGET.stop, later);
  const none = await get2("trend?days=1", later);
  assert.equal(none.res.status, 503);
  assert.match(none.body.error, /07:00/);
});

test("retention finds new visitors in the seen table, filled at ingest and once from older events", async () => {
  const d = fakeD1();
  d.raw.exec(SCHEMA[0]);
  // "back" first came 100 days ago (before seen existed) and again this week; "fresh" is new this week.
  d.raw.prepare("INSERT INTO events (app_id, ts, event, distinct_id, device_type, props) VALUES (1, ?, '$pageview', 'back', 'Mobile', '{}')").run(NOW - 100 * DAY);
  await ensureSchema(d);
  assert.equal(d.raw.prepare("SELECT first_ts FROM seen WHERE distinct_id = 'back'").get().first_ts, NOW - 100 * DAY);
  await insertRows(d, 1, [row(NOW - 3600_000, "back"), row(NOW - 3600_000, "fresh"), row(NOW - 7200_000, "fresh")]);
  assert.equal(d.raw.prepare("SELECT first_ts FROM seen WHERE distinct_id = 'back'").get().first_ts, NOW - 100 * DAY);
  assert.equal(d.raw.prepare("SELECT first_ts FROM seen WHERE distinct_id = 'fresh'").get().first_ts, NOW - 7200_000);
  resetMemoryCache();
  const res = await handleApi(new Request("https://a.pages.dev/api/retention?weeks=2&aud=all", { headers: { "X-Read-Key": "rk" } }),
    { DB: d, PROJECTS: "1|pk|rk|*", TZ_OFFSET_MINUTES: "420" }, NOW);
  const weeks = (await res.json()).data;
  assert.equal(weeks[weeks.length - 1].size, 1); // only "fresh" is new this week
});

test("the same question asked again while it is being computed waits for that answer", async () => {
  const { e, meter } = await setup(0, 200);
  resetMemoryCache();
  meter.n = 0;
  const one = await get(e, "breakdown?dim=player_type&aud=all&limit=8&days=30");
  const once = meter.n;
  assert.ok(once > 0);
  resetMemoryCache();
  e.DB.raw.exec("DELETE FROM api_cache");
  meter.n = 0;
  const all = await Promise.all(Array.from({ length: 5 }, () => get(e, "breakdown?dim=player_type&aud=all&limit=8&days=30")));
  assert.equal(meter.n, once);
  assert.deepEqual(all.map((x) => x.res.headers.get("X-Cache")).sort(), ["miss", "wait", "wait", "wait", "wait"]);
  for (const x of all) assert.deepEqual(x.body, one.body);
});

test("an answer another isolate is computing (lock row) is waited for in the shared cache, not recomputed", async () => {
  const { e, meter } = await setup(0, 200);
  resetMemoryCache();
  const path = "breakdown?dim=player_type&aud=all&limit=8&days=30";
  const ck = "1|breakdown?aud=all&days=30&dim=player_type&limit=8";
  e.DB.raw.prepare("INSERT INTO meta (k, v) VALUES (?, ?)").run("lock:" + ck, String(NOW + LOCK_MS));
  setTimeout(() => e.DB.raw.prepare("INSERT OR REPLACE INTO api_cache (k, body, exp) VALUES (?, ?, ?)")
    .run(ck, JSON.stringify({ data: [{ value: "x", events: 1, users: 1 }], computed_at: "then" }), NOW + 300_000), 700);
  meter.n = 0;
  const { res, body } = await get(e, path);
  assert.equal(res.headers.get("X-Cache"), "wait");
  assert.equal(body.computed_at, "then");
  assert.equal(meter.n, 0);
  // A lock older than LOCK_MS is taken over, and released once the answer is saved.
  resetMemoryCache();
  e.DB.raw.exec("DELETE FROM api_cache");
  e.DB.raw.prepare("UPDATE meta SET v = ? WHERE k = ?").run(String(NOW - 1), "lock:" + ck);
  const again = await get(e, path);
  assert.equal(again.res.headers.get("X-Cache"), "miss");
  assert.equal(e.DB.raw.prepare("SELECT COUNT(*) AS n FROM meta WHERE k = ?").get("lock:" + ck).n, 0);
});
