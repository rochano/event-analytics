// D1 (SQLite) schema. Created on the first request, like the Tavern Knights
// ranking API, so there is no migration step. Column names follow the
// ClickHouse events table. Only one secondary index: on D1 every index adds a
// written row per insert, and the free plan allows 100,000 written rows a day
// (so about 50,000 events a day).
export const COLUMNS = [
  "app_id", "ts", "event", "uuid", "distinct_id", "session_id", "url", "pathname", "referrer_domain",
  "utm_source", "utm_medium", "utm_campaign", "country_code", "device_type", "os", "browser", "props",
];

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS events (
    app_id          INTEGER NOT NULL,
    ts              INTEGER NOT NULL,
    event           TEXT    NOT NULL,
    uuid            TEXT    NOT NULL DEFAULT '',
    distinct_id     TEXT    NOT NULL,
    session_id      TEXT    NOT NULL DEFAULT '',
    url             TEXT    NOT NULL DEFAULT '',
    pathname        TEXT    NOT NULL DEFAULT '',
    referrer_domain TEXT    NOT NULL DEFAULT '',
    utm_source      TEXT    NOT NULL DEFAULT '',
    utm_medium      TEXT    NOT NULL DEFAULT '',
    utm_campaign    TEXT    NOT NULL DEFAULT '',
    country_code    TEXT    NOT NULL DEFAULT '',
    device_type     TEXT    NOT NULL DEFAULT '',
    os              TEXT    NOT NULL DEFAULT '',
    browser         TEXT    NOT NULL DEFAULT '',
    props           TEXT    NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS events_app_ts ON events (app_id, ts)`,
  // Visitors that were ever a bot (see isBotRow), kept at ingest so "real visitor" reports skip them by reading this
  // small table instead of scanning every event again on every query (that scan used up D1's 5M rows/day on 2026-12-20).
  `CREATE TABLE IF NOT EXISTS bots (
    app_id      INTEGER NOT NULL,
    distinct_id TEXT    NOT NULL,
    PRIMARY KEY (app_id, distinct_id)
  ) WITHOUT ROWID`,
  // When each visitor was first seen, kept at ingest so the retention card finds this week's new visitors without
  // reading every event ever stored (that full scan was 40% of D1's daily reads on 2027-01-01). Rows outlive
  // deleteOld on purpose: a visitor whose first events aged out is still not new.
  `CREATE TABLE IF NOT EXISTS seen (
    app_id      INTEGER NOT NULL,
    distinct_id TEXT    NOT NULL,
    first_ts    INTEGER NOT NULL,
    PRIMARY KEY (app_id, distinct_id)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS seen_app_first ON seen (app_id, first_ts)`,
  // Finished dashboard answers shared by every isolate (one row read per hit). See handleApi.
  `CREATE TABLE IF NOT EXISTS api_cache (
    k    TEXT    PRIMARY KEY,
    body TEXT    NOT NULL,
    exp  INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL DEFAULT '') WITHOUT ROWID`,
];

// A visitor counts as a bot when any event came from a bot (by user agent or a scripted browser), or when their page
// took 15 s or more to first paint and they never touched it (no INP): link-preview bots running the page in a slow
// headless browser look exactly like that. The SQL and JS versions must agree.
export const SLOW_FCP_MS = 15000;
export const BOT_ROW_SQL = `(device_type = 'Bot' OR (event = '$web_vitals' AND json_type(props, '$.fcp') IN ('integer', 'real')` +
  ` AND json_extract(props, '$.fcp') >= ${SLOW_FCP_MS} AND json_extract(props, '$.inp') IS NULL))`;

export function isBotRow(row) {
  if (row.device_type === "Bot") return true;
  if (row.event !== "$web_vitals") return false;
  let p;
  try {
    p = typeof row.props === "string" ? JSON.parse(row.props) : row.props || {};
  } catch {
    return false;
  }
  return typeof p.fcp === "number" && p.fcp >= SLOW_FCP_MS && p.inp == null;
}

const ready = new WeakSet();

export async function ensureSchema(db) {
  if (ready.has(db)) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  // Fill bots from the events stored before the table existed: one full scan, once per database.
  const done = await db.prepare("SELECT v FROM meta WHERE k = 'bots_v1'").first();
  if (!done) {
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO bots (app_id, distinct_id) SELECT DISTINCT app_id, distinct_id FROM events WHERE ${BOT_ROW_SQL}`),
      db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('bots_v1', '1')"),
    ]);
  }
  // Fill seen from the events stored before the table existed: one full scan, once per database.
  if (!(await db.prepare("SELECT v FROM meta WHERE k = 'seen_v1'").first())) {
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO seen (app_id, distinct_id, first_ts) SELECT app_id, distinct_id, MIN(ts) FROM events GROUP BY app_id, distinct_id"),
      db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('seen_v1', '1')"),
    ]);
  }
  ready.add(db);
}

const insertSQL = `INSERT INTO events (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`;

// insertRows writes rows in one D1 batch (one transaction).
export async function insertRows(db, appId, rows) {
  if (!rows.length) return;
  const stmt = db.prepare(insertSQL);
  const stmts = rows.map((r) => stmt.bind(...COLUMNS.map((c) => (c === "app_id" ? appId : r[c]))));
  const botIds = [...new Set(rows.filter(isBotRow).map((r) => r.distinct_id))];
  if (botIds.length) {
    const bot = db.prepare("INSERT OR IGNORE INTO bots (app_id, distinct_id) VALUES (?, ?)");
    for (const id of botIds) stmts.push(bot.bind(appId, id));
  }
  // First sighting per visitor: only a new visitor writes a row (and an index row); a known one is a key lookup.
  const firstTs = new Map();
  for (const r of rows) if (!(firstTs.get(r.distinct_id) <= r.ts)) firstTs.set(r.distinct_id, r.ts);
  const seen = db.prepare("INSERT OR IGNORE INTO seen (app_id, distinct_id, first_ts) VALUES (?, ?, ?)");
  for (const [id, ts] of firstTs) stmts.push(seen.bind(appId, id, ts));
  await db.batch(stmts);
}
