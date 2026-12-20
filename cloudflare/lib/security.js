// Security check results per project, for the "ความปลอดภัย" tab. Nothing is
// measured here: whoever runs a check (a person or a scheduled Claude task)
// saves one round through the admin API, and the dashboard shows the latest
// round, how many findings of each severity are still open, and the history.
// A round is keyed by its date, so saving the same date again updates it
// (e.g. when a finding gets fixed later).

export const SECURITY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS security_rounds (
    app_id     INTEGER NOT NULL,
    checked_on TEXT    NOT NULL,          -- YYYY-MM-DD
    body       TEXT    NOT NULL,          -- normalized JSON (see clean)
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (app_id, checked_on)
  ) WITHOUT ROWID`,
];

export const SEVERITIES = ["critical", "high", "medium", "low"];
export const STATUSES = ["open", "waiting", "partial", "fixed", "accepted"];
// Still needs work: counted as "ยังเปิดอยู่".
export const UNRESOLVED = ["open", "waiting", "partial"];
const MAX_FINDINGS = 60;
const MAX_PASSED = 40;
const MAX_ROUNDS = 24;

const ready = new WeakSet();
export async function ensureSecurity(db) {
  if (ready.has(db)) return;
  await db.batch(SECURITY_SCHEMA.map((s) => db.prepare(s)));
  ready.add(db);
}

export class SecurityError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const str = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));

function url(v) {
  const s = str(v, 500);
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") throw new Error();
    return u.href;
  } catch {
    throw new SecurityError("report_url ต้องเป็นลิงก์ https");
  }
}

// clean checks a round and keeps only known fields, so the dashboard can trust
// the shape. Text is shown with escaping, never as HTML.
export function clean(input) {
  if (!input || typeof input !== "object") throw new SecurityError("ส่งข้อมูลรอบตรวจเป็น JSON object");
  const checked_on = str(input.checked_on, 10);
  if (!isDay(checked_on)) throw new SecurityError("checked_on ต้องเป็นวันที่ YYYY-MM-DD");
  const next_check = str(input.next_check, 10);
  if (next_check && !isDay(next_check)) throw new SecurityError("next_check ต้องเป็นวันที่ YYYY-MM-DD");
  const list = Array.isArray(input.findings) ? input.findings : [];
  if (list.length > MAX_FINDINGS) throw new SecurityError(`findings ได้ไม่เกิน ${MAX_FINDINGS} ข้อ`);
  const ids = new Set();
  const findings = list.map((f, i) => {
    if (!f || typeof f !== "object") throw new SecurityError(`findings[${i}] ต้องเป็น object`);
    const severity = str(f.severity, 10).toLowerCase();
    if (!SEVERITIES.includes(severity)) throw new SecurityError(`findings[${i}].severity ต้องเป็น ${SEVERITIES.join(", ")}`);
    const status = str(f.status || "open", 10).toLowerCase();
    if (!STATUSES.includes(status)) throw new SecurityError(`findings[${i}].status ต้องเป็น ${STATUSES.join(", ")}`);
    const title = str(f.title, 160);
    if (!title) throw new SecurityError(`findings[${i}].title ว่างไม่ได้`);
    const id = str(f.id, 12) || `#${i + 1}`;
    if (ids.has(id)) throw new SecurityError(`findings id ซ้ำ: ${id}`);
    ids.add(id);
    const fixed_on = str(f.fixed_on, 10);
    if (fixed_on && !isDay(fixed_on)) throw new SecurityError(`findings[${i}].fixed_on ต้องเป็นวันที่ YYYY-MM-DD`);
    return { id, severity, title, area: str(f.area, 40), status, note: str(f.note, 300), fixed_on };
  });
  const passed = (Array.isArray(input.passed) ? input.passed : []).slice(0, MAX_PASSED).map((p) => str(p, 200)).filter(Boolean);
  return {
    checked_on,
    title: str(input.title, 80),
    scope: str(input.scope, 300),
    summary: str(input.summary, 500),
    report_url: url(input.report_url),
    next_check,
    findings,
    passed,
  };
}

export function counts(findings) {
  const c = {};
  for (const s of SEVERITIES) c[s] = { found: 0, unresolved: 0, fixed: 0 };
  for (const f of findings) {
    const x = c[f.severity];
    x.found++;
    if (UNRESOLVED.includes(f.status)) x.unresolved++;
    if (f.status === "fixed") x.fixed++;
  }
  return c;
}

const sevRank = (s) => SEVERITIES.indexOf(s);
const statusRank = (s) => (UNRESOLVED.includes(s) ? 0 : 1);

export async function saveRound(db, appId, input, now) {
  await ensureSecurity(db);
  const round = clean(input);
  await db.prepare(
    `INSERT INTO security_rounds (app_id, checked_on, body, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (app_id, checked_on) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
  ).bind(appId, round.checked_on, JSON.stringify(round), now).run();
  return round;
}

export async function deleteRound(db, appId, day) {
  await ensureSecurity(db);
  const r = await db.prepare("DELETE FROM security_rounds WHERE app_id = ? AND checked_on = ?").bind(appId, day).run();
  return r.meta?.changes || 0;
}

async function rounds(db, appId) {
  await ensureSecurity(db);
  const res = await db.prepare("SELECT checked_on, body, updated_at FROM security_rounds WHERE app_id = ? ORDER BY checked_on DESC LIMIT ?")
    .bind(appId, MAX_ROUNDS).all();
  return (res.results || []).map((r) => ({ ...JSON.parse(r.body), updated_at: new Date(r.updated_at).toISOString() }));
}

export async function latestRound(db, appId) {
  return (await rounds(db, appId))[0] || null;
}

// report is what GET /api/security returns: the latest round in full
// (findings sorted: still open first, then by severity) and a short history.
export async function report(db, appId) {
  const all = await rounds(db, appId);
  const latest = all[0] || null;
  if (latest) {
    latest.findings.sort((a, b) => statusRank(a.status) - statusRank(b.status) || sevRank(a.severity) - sevRank(b.severity));
    latest.counts = counts(latest.findings);
  }
  const history = all.map((r) => {
    const c = counts(r.findings);
    return {
      checked_on: r.checked_on, title: r.title, report_url: r.report_url,
      counts: c, unresolved: SEVERITIES.reduce((a, s) => a + c[s].unresolved, 0), total: r.findings.length,
    };
  });
  return { latest, history };
}
