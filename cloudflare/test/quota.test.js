import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi, handleIngest, resetMemoryCache } from "../lib/api.js";
import { forgetToken } from "../lib/google.js";
import { firebaseProjectOf, monitoringValue, report, zoneMidnight, LIMITS } from "../lib/quota.js";

async function saJSON() {
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----\n`;
  return JSON.stringify({ type: "service_account", client_email: "gstats@demo.iam.gserviceaccount.com", private_key: pem, token_uri: "https://oauth2.googleapis.com/token" });
}

const ok = (j) => new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } });
const series = (...vals) => ({ timeSeries: [{ points: vals.map((v) => ({ value: { int64Value: String(v) } })) }] });

// Google token + Monitoring + Cloudflare GraphQL, from canned numbers.
function fakeApis(opts = {}) {
  const calls = [];
  const fn = async (url, init) => {
    url = String(url);
    calls.push(url);
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      assert.match(decodeURIComponent(String(init.body)), /assertion=/);
      return ok({ access_token: "ya29.test", expires_in: 3600 });
    }
    if (url.startsWith("https://monitoring.googleapis.com/")) {
      if (opts.denied) return new Response(JSON.stringify({ error: { message: "Permission monitoring.timeSeries.list denied" } }), { status: 403 });
      const f = new URL(url).searchParams.get("filter");
      if (f.includes("read_count")) return ok(series(30_000, 6_000)); // 72% of 50k
      if (f.includes("write_count")) return ok(series(1_000));
      if (f.includes("delete_count")) return ok({}); // nothing deleted today
      if (f.includes("active_connections")) return ok(series(12));
      if (f.includes("total_bytes")) return ok(series(50e6));
      if (f.includes("monthly_sent")) return ok(series(2e9));
      return ok({});
    }
    if (url === "https://api.cloudflare.com/client/v4/graphql") {
      const q = JSON.parse(init.body);
      assert.equal(q.variables.a, "acc123");
      assert.match(init.headers.Authorization, /^Bearer cf_tok$/);
      return ok({ data: { viewer: { accounts: [{
        use: [{ sum: { rowsRead: 1_000_000, rowsWritten: 500, readQueries: 10, writeQueries: 5 } }, { sum: { rowsRead: 2_600_000, rowsWritten: 100, readQueries: 1, writeQueries: 1 } }],
        size: [
          { max: { databaseSizeBytes: 100e6 }, dimensions: { databaseId: "a", date: "2026-12-28" } },
          { max: { databaseSizeBytes: 120e6 }, dimensions: { databaseId: "a", date: "2026-12-29" } },
          { max: { databaseSizeBytes: 5e6 }, dimensions: { databaseId: "b", date: "2026-12-29" } },
        ],
      }] } } });
    }
    throw new Error("unexpected fetch " + url);
  };
  return { calls, fn };
}

const PROJ = { appId: 2, writeKey: "pk_PWISABtpdWHyyxXUWQldREB4", readKey: "rk_x" };
const NOW = Date.parse("2026-12-29T14:30:00Z");
const own = { d1Reads: 123, d1Writes: 40, d1Stored: 9e6, online: 3 };
const by = (r) => Object.fromEntries(r.items.map((x) => [x.key, x]));

test("zoneMidnight gives the start of the day in that zone", () => {
  // 14:30 UTC on Dec 29 = 06:30 Pacific (PST, UTC-8) on Dec 29 -> midnight Pacific = 08:00 UTC.
  assert.equal(new Date(zoneMidnight(NOW, "America/Los_Angeles")).toISOString(), "2026-12-29T08:00:00.000Z");
  assert.equal(new Date(zoneMidnight(Date.parse("2026-12-29T05:00:00Z"), "America/Los_Angeles")).toISOString(), "2026-12-28T08:00:00.000Z");
  assert.equal(new Date(zoneMidnight(NOW, "UTC")).toISOString(), "2026-12-29T00:00:00.000Z");
});

test("firebase project comes from the write key, or FIREBASE_PROJECTS", () => {
  assert.equal(firebaseProjectOf({}, PROJ), "rochano-chess");
  assert.equal(firebaseProjectOf({}, { appId: 1, writeKey: "pk_other" }), "");
  assert.equal(firebaseProjectOf({ FIREBASE_PROJECTS: "1:my-game-1" }, { appId: 1, writeKey: "pk_other" }), "my-game-1");
  assert.equal(firebaseProjectOf({ FIREBASE_PROJECTS: "1:BAD PROJECT" }, { appId: 1, writeKey: "pk_other" }), "");
});

test("live numbers from Google and Cloudflare, warning at 70%", async () => {
  forgetToken();
  const apis = fakeApis();
  const realFetch = globalThis.fetch;
  globalThis.fetch = apis.fn; // the token request goes through the global fetch
  try {
    const env = { GOOGLE_SERVICE_ACCOUNT: await saJSON(), CF_API_TOKEN: "cf_tok", CF_ACCOUNT_ID: "acc123" };
    const r = await report(env, PROJ, NOW, own, apis.fn);
    const m = by(r);
    assert.equal(r.firebase_project, "rochano-chess");
    assert.deepEqual(r.problems, []);
    assert.equal(m.fs_reads.used, 36_000);
    assert.equal(m.fs_reads.pct, 72);
    assert.equal(m.fs_reads.warn, true);
    assert.equal(m.fs_reads.source, "live");
    assert.equal(m.fs_reads.resets_at, "2026-12-30T08:00:00.000Z");
    assert.equal(m.fs_deletes.used, 0); // no points = none used today
    assert.equal(m.fs_writes.warn, false);
    assert.equal(m.fs_stored.used, null);
    assert.equal(m.rtdb_conn.used, 12);
    assert.equal(m.rtdb_conn.source, "live");
    assert.equal(m.rtdb_stored.pct, 5);
    assert.equal(m.rtdb_down.pct, 20);
    assert.equal(m.d1_reads.used, 3_600_000);
    assert.equal(m.d1_reads.pct, 72);
    assert.equal(m.d1_reads.warn, true);
    assert.equal(m.d1_writes.used, 600);
    assert.equal(m.d1_stored.used, 125e6); // newest size of each database, added up
    assert.equal(m.d1_reads.resets_at, "2026-12-30T00:00:00.000Z");
    assert.equal(r.warn, true);
    // Each Monitoring call asks Google to add up / take the peak itself, over the right window.
    const reads = new URL(apis.calls.find((u) => u.includes("read_count"))).searchParams;
    assert.equal(reads.get("aggregation.perSeriesAligner"), "ALIGN_SUM");
    assert.equal(reads.get("aggregation.crossSeriesReducer"), "REDUCE_SUM");
    assert.equal(reads.get("interval.startTime"), "2026-12-29T08:00:00.000Z");
    assert.ok(apis.calls.some((u) => u.includes("projects/rochano-chess/timeSeries")));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("without credentials: own counters, labelled as estimates", async () => {
  const r = await report({}, PROJ, NOW, own, async () => { throw new Error("no fetch expected"); });
  const m = by(r);
  assert.equal(m.fs_reads.used, null);
  assert.equal(m.fs_reads.source, "none");
  assert.equal(m.rtdb_conn.used, 3);
  assert.equal(m.rtdb_conn.source, "estimate");
  assert.equal(m.d1_reads.used, 123);
  assert.equal(m.d1_reads.source, "estimate");
  assert.equal(m.d1_stored.source, "estimate");
  assert.equal(r.warn, false);
  assert.ok(r.problems.some((p) => p.where === "firebase"));
  assert.ok(r.problems.some((p) => p.where === "d1"));
  // A project with no Firebase link shows only the D1 rows.
  const other = await report({}, { appId: 1, writeKey: "pk_other" }, NOW, own);
  assert.deepEqual(other.items.map((x) => x.key), ["d1_reads", "d1_writes", "d1_stored"]);
});

test("no Monitoring Viewer role: says what to fix, keeps estimates", async () => {
  forgetToken();
  const apis = fakeApis({ denied: true });
  const realFetch = globalThis.fetch;
  globalThis.fetch = apis.fn;
  try {
    const r = await report({ GOOGLE_SERVICE_ACCOUNT: await saJSON() }, PROJ, NOW, own, apis.fn);
    const p = r.problems.find((x) => x.where === "firebase");
    assert.match(p.text, /Monitoring Viewer/);
    assert.equal(r.service_account, "gstats@demo.iam.gserviceaccount.com");
    assert.equal(by(r).rtdb_conn.source, "estimate");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("monitoringValue: unknown metric is null, not an error", async () => {
  const f = async () => new Response(JSON.stringify({ error: { message: "Cannot find metric(s) that match type" } }), { status: 400 });
  assert.equal(await monitoringValue("p", "t", "x.googleapis.com/nope", NOW - 1000, NOW, "max", f), null);
});

test("GET /api/quota with a read key, cached, even when the read budget is spent", async () => {
  resetMemoryCache();
  const env = { DB: fakeD1(), PROJECTS: "2|pk_PWISABtpdWHyyxXUWQldREB4|rk_chess|*;3|pk_x|rk_x|*", TZ_OFFSET_MINUTES: "420" };
  const now = Date.now();
  const batch = [1, 2, 3].map((i) => ({ event: "game_start", distinct_id: "p" + i, timestamp: new Date(now - 1000).toISOString() }));
  const res = await handleIngest(new Request("https://a.pages.dev/e", { method: "POST", body: JSON.stringify({ api_key: "pk_PWISABtpdWHyyxXUWQldREB4", batch }), headers: { "Content-Type": "text/plain" } }), env);
  assert.equal(res.status, 204);
  // Spend the whole daily read budget: the quota card must still answer.
  env.DB.raw.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(`reads:${new Date(now).toISOString().slice(0, 10)}`, "4900000");
  const r1 = await handleApi(new Request("https://a.pages.dev/api/quota", { headers: { "X-Read-Key": "rk_chess" } }), env, now + 1);
  assert.equal(r1.status, 200);
  const body = await r1.json();
  const m = by(body.data);
  assert.equal(m.d1_reads.used, 4_900_000);
  assert.equal(m.d1_reads.warn, true);
  assert.equal(m.d1_writes.used, 6); // 3 events x 2
  assert.equal(m.rtdb_conn.used, 3);
  assert.equal(body.data.warn, true);
  const r2 = await handleApi(new Request("https://a.pages.dev/api/quota", { headers: { "X-Read-Key": "rk_chess" } }), env, now + 2);
  assert.equal(r2.headers.get("X-Cache"), "hit");
  assert.equal(LIMITS.d1_reads, 5_000_000);
});

test("Spark project (no billing): says the numbers can't be read, not a role problem", async () => {
  forgetToken();
  const apis = fakeApis();
  const spark = async (url, init) => String(url).startsWith("https://monitoring.googleapis.com/")
    ? new Response(JSON.stringify({ error: { message: "This API method requires billing to be enabled." } }), { status: 403 })
    : apis.fn(url, init);
  const realFetch = globalThis.fetch;
  globalThis.fetch = spark;
  try {
    const r = await report({ GOOGLE_SERVICE_ACCOUNT: await saJSON() }, PROJ, NOW, own, spark);
    const p = r.problems.find((x) => x.where === "firebase_spark");
    assert.match(p.text, /Spark/);
    assert.doesNotMatch(p.text, /Monitoring Viewer/);
    assert.equal(by(r).fs_reads.used, null);
  } finally {
    globalThis.fetch = realFetch;
  }
});
