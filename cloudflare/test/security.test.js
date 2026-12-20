import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./d1.js";
import { handleApi } from "../lib/api.js";
import { clean } from "../lib/security.js";

function env() {
  return { DB: fakeD1(), PROJECTS: "1|pk_test|rk_test|*;2|pk_two|rk_two|*", ADMIN_KEY: "adm", TZ_OFFSET_MINUTES: "420" };
}

async function call(e, method, path, { body, admin, read } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (admin) headers["X-Admin-Key"] = admin;
  if (read) headers["X-Read-Key"] = read;
  const res = await handleApi(new Request("https://a.pages.dev/api/" + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), e);
  return { status: res.status, body: await res.json() };
}

const round = (over = {}) => ({
  checked_on: "2026-12-20", title: "รอบที่ 1", report_url: "https://claude.ai/artifact/x", next_check: "2027-01-01",
  findings: [
    { id: "L1", severity: "low", title: "low open", status: "open" },
    { id: "M1", severity: "medium", title: "medium partial", status: "partial" },
    { id: "M2", severity: "medium", title: "<b>fixed</b>", status: "fixed", fixed_on: "2026-12-20" },
  ],
  passed: ["ok one"], ...over,
});

test("security: empty, save, read, update, history, delete", async () => {
  const e = env();
  let r = await call(e, "GET", "security", { read: "rk_test" });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.latest, null);

  r = await call(e, "PUT", "admin/security/1", { admin: "adm", body: round() });
  assert.equal(r.status, 200);
  r = await call(e, "GET", "security", { read: "rk_test" });
  const l = r.body.data.latest;
  assert.equal(l.checked_on, "2026-12-20");
  assert.deepEqual(l.findings.map((f) => f.id), ["M1", "L1", "M2"]); // unresolved first, then severity
  assert.equal(l.counts.medium.found, 2);
  assert.equal(l.counts.medium.unresolved, 1);
  assert.equal(l.counts.medium.fixed, 1);
  assert.equal(l.findings[2].title, "<b>fixed</b>"); // stored as text; the dashboard escapes it

  // Other project sees nothing.
  r = await call(e, "GET", "security", { read: "rk_two" });
  assert.equal(r.body.data.latest, null);

  // Same date updates; a newer date becomes latest.
  await call(e, "PUT", "admin/security/1", { admin: "adm", body: round({ findings: [{ id: "M1", severity: "medium", title: "x", status: "fixed" }] }) });
  await call(e, "PUT", "admin/security/1", { admin: "adm", body: round({ checked_on: "2027-01-01", findings: [] }) });
  r = await call(e, "GET", "security", { read: "rk_test" });
  assert.equal(r.body.data.latest.checked_on, "2027-01-01");
  assert.deepEqual(r.body.data.history.map((h) => [h.checked_on, h.total, h.unresolved]), [["2027-01-01", 0, 0], ["2026-12-20", 1, 0]]);

  r = await call(e, "DELETE", "admin/security/1/2027-01-01", { admin: "adm" });
  assert.equal(r.status, 200);
  r = await call(e, "GET", "admin/security/1", { admin: "adm" });
  assert.equal(r.body.data.checked_on, "2026-12-20");
});

test("security: auth and validation", async () => {
  const e = env();
  assert.equal((await call(e, "PUT", "admin/security/1", { admin: "nope", body: round() })).status, 401);
  assert.equal((await call(e, "PUT", "security", { read: "rk_test", body: round() })).status, 405);
  assert.equal((await call(e, "GET", "security", { read: "bad" })).status, 401);
  assert.equal((await call(e, "PUT", "admin/security/9", { admin: "adm", body: round() })).status, 404);
  const bad = await call(e, "PUT", "admin/security/1", { admin: "adm", body: round({ report_url: "javascript:alert(1)" }) });
  assert.equal(bad.status, 400);
  assert.throws(() => clean(round({ checked_on: "20-12-2026" })));
  assert.throws(() => clean(round({ findings: [{ severity: "huge", title: "x" }] })));
  assert.throws(() => clean(round({ findings: [{ severity: "low", title: "x", status: "done" }] })));
  assert.throws(() => clean(round({ findings: [{ id: "A", severity: "low", title: "x" }, { id: "A", severity: "low", title: "y" }] })));
  assert.equal(clean(round({ extra: 1 })).extra, undefined);
});
