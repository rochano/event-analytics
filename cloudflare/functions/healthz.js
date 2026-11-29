// GET /healthz: a quick setup check that shows no keys.
import { allProjects } from "../lib/projects.js";
import { serviceAccount } from "../lib/google.js";

export const onRequest = async ({ env }) => {
  let projects = [];
  try {
    projects = await allProjects(env);
  } catch {}
  const lines = [
    "ok",
    `database DB: ${env.DB ? "connected" : "MISSING (Settings > Bindings > D1 database, name DB)"}`,
    `admin page: ${env.ADMIN_KEY ? "on" : "off (set ADMIN_KEY to use /admin.html)"}`,
    `google: ${(() => { const sa = serviceAccount(env); return !sa ? "off (set GOOGLE_SERVICE_ACCOUNT to import Search Console and GA4)" : sa.error ? "ERROR " + sa.error : "on, service account " + sa.email; })()}`,
    `youtube: ${env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET ? "on" : "off (set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET to import YouTube)"}`,
    `projects: ${projects.length ? projects.map((p) => `#${p.appId}${p.name ? " " + p.name : ""}${p.readKey ? "" : " (no read key)"}`).join(", ") : "NONE (add one on /admin.html, or set PROJECTS)"}`,
  ];
  return new Response(lines.join("\n") + "\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
};
