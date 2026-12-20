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
    `google: ${(() => { const sa = serviceAccount(env); return !sa ? "off (set GOOGLE_SERVICE_ACCOUNT to import Search Console and GA4)" : sa.error ? "ERROR (check GOOGLE_SERVICE_ACCOUNT)" : "on"; })()}`,
    `youtube: ${env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET ? "on" : "off (set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET to import YouTube)"}`,
    `facebook: ${env.META_APP_ID && env.META_APP_SECRET ? "on" : "off (set META_APP_ID and META_APP_SECRET to import a Facebook Page)"}`,
    `threads: ${env.THREADS_APP_ID && env.THREADS_APP_SECRET ? "on" : "off (set THREADS_APP_ID and THREADS_APP_SECRET to import Threads)"}`,
    `instagram: ${env.META_APP_ID && env.META_APP_SECRET ? "on (same Meta app; the login configuration needs instagram_basic and instagram_manage_insights)" : "off (set META_APP_ID and META_APP_SECRET)"}`,
    `tiktok: ${env.TIKTOK_CLIENT_KEY && env.TIKTOK_CLIENT_SECRET ? "on" : "off (set TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET to import TikTok)"}`,
    // Public page: a count only, no project names (they are listed on /admin.html).
    `projects: ${projects.length ? projects.length + (projects.some((p) => !p.readKey) ? " (some without a read key)" : "") : "NONE (add one on /admin.html, or set PROJECTS)"}`,
  ];
  return new Response(lines.join("\n") + "\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
};
