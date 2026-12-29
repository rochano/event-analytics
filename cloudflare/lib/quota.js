// Free-plan usage meter ("how much of the free limits is used"), GitHub billing style.
//
// Two backends are read, each only when its credentials are set, and nothing here costs money:
//   - Firebase (Spark plan) through Google Cloud Monitoring, with the same GOOGLE_SERVICE_ACCOUNT the SEO
//     tab uses. The service account needs the "Monitoring Viewer" role on the Firebase project.
//   - Cloudflare D1 (this dashboard's own database) through Cloudflare's GraphQL Analytics API, with
//     CF_API_TOKEN (permission: Account Analytics Read) and CF_ACCOUNT_ID.
// When a backend can't be read, the meter falls back to what gstats can count itself and says it is an
// estimate; a number nobody can count is shown as missing, never guessed.
import * as google from "./google.js";

// Free limits as published (Firebase pricing page, Cloudflare D1 pricing page), checked 2026-12-29.
export const LIMITS = {
  fs_reads: 50_000, // Firestore document reads per day (Pacific time)
  fs_writes: 20_000, // per day
  fs_deletes: 20_000, // per day
  fs_stored: 1024 ** 3, // 1 GiB
  rtdb_conn: 100, // simultaneous connections
  rtdb_stored: 1e9, // 1 GB
  rtdb_down: 10e9, // 10 GB downloaded per month
  d1_reads: 5_000_000, // rows read per day (UTC)
  d1_writes: 100_000, // rows written per day (UTC)
  d1_stored: 5e9, // 5 GB per account
};
export const WARN_AT = 0.7;

// Which Firebase project belongs to which gstats project, by write key (like EXTRA_ORIGINS in config.js).
// FIREBASE_PROJECTS="app_id:project-id,..." adds more without a merge.
export const FIREBASE_PROJECTS = {
  pk_PWISABtpdWHyyxXUWQldREB4: "rochano-chess", // Chess Game TH
};

export function firebaseProjectOf(env, proj) {
  for (const part of String(env.FIREBASE_PROJECTS || "").split(/[,\s]+/)) {
    const [id, name] = part.split(":");
    if (Number(id) === proj.appId && /^[a-z][a-z0-9-]{4,29}$/.test(name || "")) return name;
  }
  return FIREBASE_PROJECTS[proj.writeKey] || "";
}

// ---- time ---------------------------------------------------------------

// Start of the current day in an IANA zone, as ms. Firestore's daily free quota resets at midnight
// Pacific time; D1's at 00:00 UTC.
export function zoneMidnight(now, zone) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(now))) parts[p.type] = p.value;
  const asUTC = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offset = asUTC - Math.floor(now / 1000) * 1000; // zone minus UTC
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day) - offset;
}
const utcMidnight = (now) => Math.floor(now / 86_400_000) * 86_400_000;
const monthStartUTC = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const nextMonthUTC = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };

// ---- Google Cloud Monitoring ---------------------------------------------

// One aggregated number for a metric over [from, now]: the sum of a DELTA metric, or the peak of a GAUGE.
// Returns null when Google has no points (metric unused or unknown).
export async function monitoringValue(project, token, metric, from, now, how = "sum", fetcher = fetch) {
  const secs = Math.max(60, Math.ceil((now - from) / 1000));
  const q = new URLSearchParams({
    filter: `metric.type="${metric}"`,
    "interval.startTime": new Date(now - secs * 1000).toISOString(),
    "interval.endTime": new Date(now).toISOString(),
    "aggregation.alignmentPeriod": `${secs}s`,
    "aggregation.perSeriesAligner": how === "sum" ? "ALIGN_SUM" : "ALIGN_MAX",
    "aggregation.crossSeriesReducer": "REDUCE_SUM",
  });
  const res = await fetcher(`https://monitoring.googleapis.com/v3/projects/${project}/timeSeries?${q}`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = j.error?.message || String(res.status);
    // Google refuses metric reads on a project without billing (Firebase Spark): nothing to fix on our side.
    if (res.status === 403 && /requires billing/i.test(msg)) throw new BillingError("Google ไม่ให้อ่านตัวเลข Firebase ผ่าน API ตอนที่ยังไม่เปิด billing (แผน Spark ฟรี)");
    if (res.status === 403 && /not been used|disabled|not enabled/i.test(msg)) throw new QuotaError("ยังไม่ได้เปิด Cloud Monitoring API ในโปรเจกต์ของ service account");
    if (res.status === 403 || res.status === 401) throw new QuotaError(`service account ยังไม่มีสิทธิ์ Monitoring Viewer ในโปรเจกต์ Firebase (Google ตอบ: ${msg})`);
    if (res.status === 400 && /metric|filter/i.test(msg)) return null; // Google doesn't know this metric
    throw new QuotaError(`Google ตอบ ${res.status}: ${msg}`);
  }
  let best = null;
  for (const s of j.timeSeries || []) {
    for (const p of s.points || []) {
      const v = Number(p.value?.int64Value ?? p.value?.doubleValue ?? 0);
      best = best == null ? v : how === "sum" ? best + v : Math.max(best, v);
    }
  }
  return best;
}

export class QuotaError extends Error {}
export class BillingError extends QuotaError {}

async function firebaseUsage(env, project, now, fetcher) {
  const sa = google.serviceAccount(env);
  if (!sa || sa.error) return { error: "ยังไม่ได้ตั้ง GOOGLE_SERVICE_ACCOUNT" };
  const token = await google.accessToken(sa, now);
  const day = zoneMidnight(now, "America/Los_Angeles");
  const get = (m, from, how) => monitoringValue(project, token, m, from, now, how, fetcher);
  const [reads, writes, deletes, conn, connNow, rtdbStored, rtdbDown] = await Promise.all([
    get("firestore.googleapis.com/document/read_count", day, "sum"),
    get("firestore.googleapis.com/document/write_count", day, "sum"),
    get("firestore.googleapis.com/document/delete_count", day, "sum"),
    get("firebasedatabase.googleapis.com/network/active_connections", now - 86_400_000, "max"),
    get("firebasedatabase.googleapis.com/network/active_connections", now - 15 * 60_000, "max"),
    get("firebasedatabase.googleapis.com/storage/total_bytes", now - 6 * 3600_000, "max"),
    get("firebasedatabase.googleapis.com/network/monthly_sent", now - 6 * 3600_000, "max"),
  ]);
  return { reads, writes, deletes, conn, connNow, rtdbStored, rtdbDown, day, email: sa.email };
}

// ---- Cloudflare D1 --------------------------------------------------------

export async function d1Usage(env, now, fetcher = fetch) {
  const token = String(env.CF_API_TOKEN || "").trim();
  const account = String(env.CF_ACCOUNT_ID || "").trim();
  if (!token || !account) return null;
  const today = new Date(now).toISOString().slice(0, 10);
  const since = new Date(now - 3 * 86_400_000).toISOString().slice(0, 10);
  const query = `query($a: String!, $d: Date!, $s: Date!) { viewer { accounts(filter: { accountTag: $a }) {
    use: d1AnalyticsAdaptiveGroups(limit: 1000, filter: { date: $d }) { sum { rowsRead rowsWritten readQueries writeQueries } }
    size: d1StorageAdaptiveGroups(limit: 1000, filter: { date_geq: $s }) { max { databaseSizeBytes } dimensions { databaseId date } }
  } } }`;
  const res = await fetcher("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { a: account, d: today, s: since } }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.errors?.length) {
    const msg = j.errors?.[0]?.message || j.error || String(res.status);
    throw new QuotaError(/auth|permission|token/i.test(msg) ? `CF_API_TOKEN ใช้ไม่ได้ (ต้องมีสิทธิ์ Account Analytics: Read): ${msg}` : `Cloudflare ตอบ: ${msg}`);
  }
  const acc = j.data?.viewer?.accounts?.[0] || {};
  const sum = { rowsRead: 0, rowsWritten: 0, readQueries: 0, writeQueries: 0 };
  for (const g of acc.use || []) for (const k in sum) sum[k] += Number(g.sum?.[k]) || 0;
  // Newest size of each database, added up (the 5 GB limit is for the whole account).
  const latest = {};
  for (const g of acc.size || []) {
    const id = g.dimensions?.databaseId, dt = g.dimensions?.date || "";
    if (!latest[id] || latest[id].date < dt) latest[id] = { date: dt, bytes: Number(g.max?.databaseSizeBytes) || 0 };
  }
  const stored = Object.values(latest).reduce((a, x) => a + x.bytes, 0);
  return { ...sum, stored: (acc.size || []).length ? stored : null };
}

// ---- report ---------------------------------------------------------------

const item = (key, group, label, used, limit, unit, period, resets, source, note = "") => ({
  key, group, label, used, limit, unit, period, resets_at: resets ? new Date(resets).toISOString() : null,
  pct: used == null ? null : Math.round((used / limit) * 1000) / 10, warn: used != null && used / limit >= WARN_AT, source, note,
});

// report builds the card's rows. own = what gstats can count itself: { d1Reads, d1Writes, d1Stored, online }.
export async function report(env, proj, now, own, fetcher = fetch) {
  const out = { items: [], problems: [], warn_at: WARN_AT * 100, firebase_project: "", service_account: "", computed_at: new Date(now).toISOString() };
  const fbProject = firebaseProjectOf(env, proj);
  out.firebase_project = fbProject;

  if (fbProject) {
    let fb = null;
    try {
      fb = await firebaseUsage(env, fbProject, now, fetcher);
      if (fb.error) { out.problems.push({ where: "firebase", text: fb.error }); fb = null; }
      else out.service_account = fb.email;
    } catch (e) {
      out.problems.push({ where: e instanceof BillingError ? "firebase_spark" : "firebase", text: e instanceof QuotaError || e instanceof google.GoogleError ? e.message : "อ่านจาก Google ไม่สำเร็จ" });
      try { out.service_account = google.serviceAccount(env)?.email || ""; } catch {}
    }
    const resetFs = fb ? fb.day + 86_400_000 : zoneMidnight(now, "America/Los_Angeles") + 86_400_000;
    const live = (v) => (fb && v != null ? "live" : "none");
    const zero = (v) => (fb ? v ?? 0 : null); // no points today = nothing used today
    out.items.push(
      item("fs_reads", "Firestore", "อ่านเอกสาร", zero(fb?.reads), LIMITS.fs_reads, "count", "day", resetFs, fb ? "live" : "none"),
      item("fs_writes", "Firestore", "เขียนเอกสาร", zero(fb?.writes), LIMITS.fs_writes, "count", "day", resetFs, fb ? "live" : "none"),
      item("fs_deletes", "Firestore", "ลบเอกสาร", zero(fb?.deletes), LIMITS.fs_deletes, "count", "day", resetFs, fb ? "live" : "none"),
      item("fs_stored", "Firestore", "ขนาดข้อมูลที่เก็บ", null, LIMITS.fs_stored, "bytes", "total", null, "none",
        "Google ไม่ส่งตัวเลขนี้ให้อ่านทาง API ของ Spark plan ดูได้ที่ Firebase console > Firestore > Usage"),
    );
    const conn = fb?.conn != null ? fb.conn : own.online;
    out.items.push(
      item("rtdb_conn", "Realtime Database", "ต่อพร้อมกันสูงสุด (24 ชม.)", conn ?? null, LIMITS.rtdb_conn, "count", "peak", null,
        fb?.conn != null ? "live" : own.online != null ? "estimate" : "none",
        fb?.conn != null ? (fb.connNow != null ? `ตอนนี้ ${fb.connNow}` : "") : "ประมาณจากคนที่ออนไลน์ใน gstats ตอนนี้ (ไม่ใช่ตัวเลขจาก Firebase)"),
      item("rtdb_stored", "Realtime Database", "ขนาดข้อมูลที่เก็บ", fb?.rtdbStored ?? null, LIMITS.rtdb_stored, "bytes", "total", null, live(fb?.rtdbStored)),
      item("rtdb_down", "Realtime Database", "ดาวน์โหลดเดือนนี้", fb?.rtdbDown ?? null, LIMITS.rtdb_down, "bytes", "month", nextMonthUTC(now), live(fb?.rtdbDown),
        "รอบเดือนนับตามรอบบิลของ Firebase อาจไม่ตรงวันที่ 1"),
    );
  }

  let cf = null;
  try {
    cf = await d1Usage(env, now, fetcher);
  } catch (e) {
    out.problems.push({ where: "d1", text: e instanceof QuotaError ? e.message : "อ่านจาก Cloudflare ไม่สำเร็จ" });
  }
  if (!cf && !out.problems.some((p) => p.where === "d1")) out.problems.push({ where: "d1", text: "ยังไม่ได้ตั้ง CF_API_TOKEN และ CF_ACCOUNT_ID ตัวเลข D1 จึงเป็นค่าประมาณจากตัวนับของ gstats" });
  const resetD1 = utcMidnight(now) + 86_400_000;
  out.items.push(
    item("d1_reads", "gstats (Cloudflare D1)", "แถวที่อ่านวันนี้", cf ? cf.rowsRead : own.d1Reads ?? null, LIMITS.d1_reads, "count", "day", resetD1, cf ? "live" : "estimate",
      cf ? "" : "นับเฉพาะตอนเปิด dashboard ที่คำนวณใหม่ ไม่รวมงานอื่น ตัวจริงจึงสูงกว่านี้"),
    item("d1_writes", "gstats (Cloudflare D1)", "แถวที่เขียนวันนี้", cf ? cf.rowsWritten : own.d1Writes ?? null, LIMITS.d1_writes, "count", "day", resetD1, cf ? "live" : "estimate",
      cf ? "" : "ประมาณจากจำนวน event ที่รับวันนี้ x 2 (ตาราง + index)"),
    item("d1_stored", "gstats (Cloudflare D1)", "ขนาดฐานข้อมูล", cf?.stored ?? own.d1Stored ?? null, LIMITS.d1_stored, "bytes", "total", null,
      cf?.stored != null ? "live" : own.d1Stored != null ? "estimate" : "none", cf?.stored != null ? "" : "ขนาดฐานข้อมูล gstats ที่ D1 รายงานตอนอ่านล่าสุด"),
  );
  out.warn = out.items.some((x) => x.warn);
  return out;
}

// ---- what gstats can count itself -------------------------------------------

// appIds = every project in this database (they share D1's limits); each is an index range on events_app_ts.
export async function ownCounters(db, appIds, appId, now, readsKey) {
  const day = utcMidnight(now);
  const ids = appIds.length ? appIds : [appId];
  const [reads, events, online] = await Promise.all([
    db.prepare("SELECT v FROM meta WHERE k = ?").bind(readsKey).first().catch(() => null),
    db.prepare(`SELECT COUNT(*) AS n FROM events WHERE app_id IN (${ids.map(() => "?").join(",")}) AND ts >= ?`).bind(...ids, day).all().catch(() => null),
    db.prepare("SELECT COUNT(DISTINCT distinct_id) AS n FROM events WHERE app_id = ? AND ts > ?").bind(appId, now - 5 * 60_000).all().catch(() => null),
  ]);
  const size = Number(events?.meta?.size_after);
  return {
    d1Reads: Number(reads?.v) || 0,
    d1Writes: events?.results?.[0] ? Number(events.results[0].n) * 2 : null,
    d1Stored: Number.isFinite(size) && size > 0 ? size : null,
    online: online?.results?.[0] ? Number(online.results[0].n) : null,
  };
}
