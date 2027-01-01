(function () {
  "use strict";

  var state = { key: "", days: 30, aud: "real", tab: "overview", config: null, liveTimer: null };
  try { if (localStorage.getItem("gstats_aud") === "all") state.aud = "all"; } catch (e) {}
  state.geo = "";
  try { state.geo = localStorage.getItem("gstats_geo") || ""; } catch (e) {}
  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  var nf = new Intl.NumberFormat("en-US");
  var fmt = function (n) { return nf.format(Math.round(n || 0)); };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Every report counts real visitors unless "ทั้งหมด" is picked (aud=all also counts bots and the site's own traffic).
  function api(path) {
    if (path !== "config" && path.indexOf("aud=") < 0) path += (path.indexOf("?") < 0 ? "?" : "&") + "aud=" + state.aud;
    // ไทย / ต่างชาติ: every report is cut to that country group (geo=TH or -TH), except where a call already picks one.
    if (path !== "config" && state.geo && path.indexOf("geo=") < 0) path += "&geo=" + encodeURIComponent(state.geo);
    return fetch("/api/" + path, { headers: { "X-Read-Key": state.key } }).then(function (r) {
      if (r.status === 401) { showLogin("Read key ไม่ถูกต้อง"); throw new Error("unauthorized"); }
      var stale = r.headers.get("X-Cache") === "stale";
      return r.json().then(function (b) {
        if (!r.ok) throw new Error(b.error || r.statusText);
        if (stale) showStale(b.computed_at);
        return b.data !== undefined ? b.data : b;
      });
    });
  }

  // Near the database's daily read limit the server answers with stored numbers; say how old they are.
  function showStale(at) {
    var el = $("#stale-note");
    if (!el) {
      el = document.createElement("div");
      el.id = "stale-note";
      el.setAttribute("role", "status");
      el.style.cssText = "position:fixed;left:12px;right:12px;bottom:12px;margin:auto;max-width:520px;z-index:20;padding:10px 14px;" +
        "border-radius:10px;background:#FFF7E0;color:#5B4300;border:1px solid #F0D98A;font-size:14px;text-align:center";
      document.body.appendChild(el);
    }
    el.textContent = "ประหยัดโควตาวันนี้: ตัวเลขบางส่วนคำนวณไว้เมื่อ " +
      new Date(at).toLocaleString("th-TH", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) + " น.";
  }

  function showLogin(msg) {
    $("#login").classList.remove("hidden");
    $$(".tab").forEach(function (t) { t.classList.add("hidden"); });
    $("#login-error").textContent = msg || "";
  }

  // ---- Overview -------------------------------------------------------------

  function delta(cur, prev, higherIsGood) {
    if (!prev) return '<span class="delta muted">ไม่มีข้อมูลช่วงก่อน</span>';
    var pct = (cur - prev) / prev * 100;
    var up = pct >= 0;
    var good = up === higherIsGood;
    return '<span class="delta ' + (good ? "good" : "bad") + '">' + (up ? "▲ " : "▼ ") + Math.abs(pct).toFixed(1) + "% เทียบช่วงก่อน</span>";
  }

  function duration(s) {
    s = Math.round(s || 0);
    return Math.floor(s / 60) + " น. " + (s % 60) + " วิ";
  }

  // ---- Free-plan usage meter ----
  function bytes(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + " GB";
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + " MB";
    if (n >= 1e3) return Math.round(n / 1e3) + " KB";
    return fmt(n) + " B";
  }
  function bkk(iso) {
    var t = new Date(iso);
    return t.toLocaleString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) + " น.";
  }
  function loadQuota() {
    api("quota?aud=all").then(function (q) {
      if (!q || !q.items || !q.items.length) return;
      $("#quota-card").classList.remove("hidden");
      var v = function (x, n) { return x.unit === "bytes" ? bytes(n) : fmt(n); };
      var groups = [];
      q.items.forEach(function (x) {
        var g = groups.filter(function (y) { return y.name === x.group; })[0];
        if (!g) groups.push(g = { name: x.group, rows: [] });
        g.rows.push(x);
      });
      var hot = q.items.filter(function (x) { return x.warn; });
      var w = $("#quota-warn");
      w.classList.toggle("hidden", !hot.length);
      w.textContent = hot.length ? "ใกล้เต็มแล้ว (เกิน " + q.warn_at + "%): " + hot.map(function (x) { return x.group + " " + x.label + " " + Math.round(x.pct) + "%"; }).join(", ") : "";
      $("#quota").innerHTML = groups.map(function (g) {
        return '<div class="grp"><h3>' + esc(g.name) + "</h3>" + g.rows.map(function (x) {
          var none = x.used == null;
          var pct = none ? 0 : Math.min(100, x.pct);
          var cls = none ? "none" : x.warn ? "hot" : x.pct >= 40 ? "mid" : "";
          var est = x.source === "estimate" ? '<span class="est">ประมาณ</span>' : "";
          var num = none ? '<b class="muted">ยังอ่านไม่ได้</b>' : "<b>" + v(x, x.used) + " / " + v(x, x.limit) + " · " + (x.pct < 1 && x.used > 0 ? "<1" : Math.round(x.pct)) + "%</b>";
          var sub = [];
          if (x.note) sub.push(esc(x.note));
          if (x.resets_at && x.period === "day") sub.push("เริ่มนับใหม่ " + esc(bkk(x.resets_at)));
          return '<div class="q-row ' + cls + '"><div class="q-head"><span>' + esc(x.label) + est + "</span>" + num + "</div>" +
            '<div class="q-track"><div class="q-fill" style="width:' + pct + '%"></div></div>' +
            (sub.length ? '<div class="q-sub">' + sub.join(" · ") + "</div>" : "") + "</div>";
        }).join("") + "</div>";
      }).join("");
      var help = {
        firebase: "ให้ service account " + (q.service_account ? "<code>" + esc(q.service_account) + "</code> " : "") + "มีบทบาท <b>Monitoring Viewer</b> ในโปรเจกต์ Firebase <code>" + esc(q.firebase_project) + "</code> (Google Cloud console > IAM)",
        firebase_spark: "ดูตัวเลขจริงได้ฟรีใน <a href=\"https://console.firebase.google.com/project/" + encodeURIComponent(q.firebase_project) + "/usage\" target=\"_blank\" rel=\"noopener\">Firebase console &gt; Usage and billing</a>",
        d1: "ตั้ง <code>CF_API_TOKEN</code> (สิทธิ์ Account Analytics: Read) และ <code>CF_ACCOUNT_ID</code> ใน Cloudflare Pages > Settings > Variables and Secrets"
      };
      var probs = q.problems || [];
      $("#quota-setup").classList.toggle("hidden", !probs.length);
      var spark = probs.length && probs.every(function (p) { return p.where === "firebase_spark"; });
      $("#quota-setup summary").textContent = spark ? "ตัวเลข Firebase ดูได้ที่ไหน" : "ทำให้ทุกช่องเป็นตัวเลขจริง";
      $("#quota-problems").innerHTML = probs.map(function (p) {
        return "<li>" + esc(p.text) + (help[p.where] ? "<br>" + (p.where === "firebase_spark" ? "" : "วิธีแก้: ") + help[p.where] : "") + "</li>";
      }).join("");
      $("#quota-at").textContent = "ข้อมูลเมื่อ " + bkk(q.computed_at || new Date().toISOString());
    }).catch(noop);
  }

  function loadOverview() {
    var d = state.days;
    loadQuota();
    loadSources();
    loadShop();
    loadForYou();
    loadNotebook();
    api("overview?days=" + d).then(function (o) {
      var c = o.current, p = o.previous;
      $("#active").textContent = fmt(o.active_now);
      $("#kpis").innerHTML = [
        ["ผู้เข้าชมไม่ซ้ำ", fmt(c.visitors), delta(c.visitors, p.visitors, true)],
        ["การดูหน้า (Pageviews)", fmt(c.pageviews), delta(c.pageviews, p.pageviews, true)],
        ["อัตราตีกลับ (Bounce)", (c.bounce_rate * 100).toFixed(1) + "%", delta(c.bounce_rate, p.bounce_rate, false)],
        ["เวลาเฉลี่ยต่อ session", duration(c.avg_session_secs), delta(c.avg_session_secs, p.avg_session_secs, true)]
      ].map(function (k) {
        return '<div class="kpi"><span class="label">' + k[0] + '</span><span class="value">' + k[1] + "</span>" + k[2] + "</div>";
      }).join("");
    }).catch(noop);

    api("trend?days=" + d).then(function (pts) {
      $("#trend-label").textContent = d + " วันล่าสุด";
      $("#trend").innerHTML = lineChart(pts.map(function (x) { return x.users; }), pts.map(function (x) { return x.t; }));
    }).catch(noop);

    api("breakdown?dim=pathname&event=%24pageview&limit=8&days=" + d).then(function (rows) {
      $("#top-pages").innerHTML = bars(rows, "events", true);
    }).catch(noop);
    api("breakdown?dim=referrer_domain&limit=8&days=" + d).then(function (rows) {
      rows.forEach(function (r) { if (r.value === "$direct") r.value = "Direct (เข้าตรง)"; });
      rows.sort(function (a, b) { return b.users - a.users; });
      $("#top-sources").innerHTML = bars(rows, "users", false);
    }).catch(noop);
    api("breakdown?dim=country_code&limit=8&days=" + d).then(function (rows) {
      $("#countries").innerHTML = bars(rows, "users", false);
    }).catch(noop);
    api("breakdown?dim=player_type&aud=all&limit=8&days=" + d).then(function (rows) {
      var names = { human: "คนจริง (แตะหรือกดแล้ว)", "": "ไม่มีป้าย (หน้าที่ยังไม่ส่งป้าย)", unknown: "เปิดแล้วยังไม่แตะอะไร",
        owner: "เครื่องของเจ้าของ", our_bot: "บอทของเราเอง", outside_bot: "บอทภายนอก" };
      rows.forEach(function (r) { r.value = names[r.value] || r.value; });
      rows.sort(function (a, b) { return b.users - a.users; });
      $("#who").innerHTML = bars(rows, "users", false);
    }).catch(noop);
    api("breakdown?dim=device_type&limit=5&days=" + d).then(function (rows) {
      var colors = ["#1D4ED8", "#EA580C", "#6B7280", "#047857", "#7C3AED"];
      var total = rows.reduce(function (a, r) { return a + r.users; }, 0) || 1;
      var names = { Mobile: "มือถือ", Desktop: "คอมพิวเตอร์", Tablet: "แท็บเล็ต", Bot: "บอท", "": "ไม่ทราบ" };
      $("#devices").innerHTML = '<div class="stack">' + rows.map(function (r, i) {
        return '<div style="width:' + (r.users / total * 100) + "%;background:" + colors[i % 5] + '"></div>';
      }).join("") + '</div><div class="legend">' + rows.map(function (r, i) {
        return '<span><i style="background:' + colors[i % 5] + '"></i>' + esc(names[r.value] || r.value) + " " + Math.round(r.users / total * 100) + "%</span>";
      }).join("") + "</div>";
    }).catch(noop);
  }

  // ---- Where visitors come from and how long they stay ----------------------

  var SRC = {
    "direct": "เข้าตรง / ไม่ทราบ", "google/organic": "ค้นหา Google", "bing/organic": "ค้นหา Bing",
    "youtube/shorts": "YouTube Shorts (ลิงก์ในคลิป)", "youtube/channel": "YouTube หน้าช่อง", "youtube/video": "YouTube วิดีโอ", "youtube/referral": "YouTube",
    "facebook/reels": "Facebook Reels", "facebook/page": "Facebook เพจ", "facebook/referral": "Facebook",
    "instagram/bio": "Instagram ลิงก์ใน bio", "instagram/referral": "Instagram", "tiktok/referral": "TikTok", "line/referral": "LINE",
    "threads/referral": "Threads", "x/referral": "X (Twitter)", "ai/referral": "AI (ChatGPT, Gemini ฯลฯ)", "invite": "ลิงก์ชวนเพื่อน"
  };
  var DEV = { Mobile: "มือถือ", Desktop: "คอมพิวเตอร์", Tablet: "แท็บเล็ต", Bot: "บอท", Other: "อื่นๆ", "?": "ไม่ทราบ" };
  function srcName(v, by) {
    if (by === "device") return DEV[v] || v;
    if (by === "country") return v === "?" ? "ไม่ทราบ" : v;
    if (by === "lang") return v === "th" ? "ไทย" : v === "en" ? "อังกฤษ" : v === "?" ? "ยังไม่ส่งภาษา" : v;
    if (SRC[v]) return SRC[v];
    var p = v.split("/");
    if (p[1] === "share") return "คนแชร์ต่อ (" + p[0] + ")";
    return v;
  }
  function mins(s) {
    s = Math.round(s || 0);
    if (s < 60) return s + " วิ";
    return Math.floor(s / 60) + " น. " + (s % 60 ? (s % 60) + " วิ" : "");
  }
  // Time is only trusted where the site sent visit_time for most of the row's people; older visits only have the span
  // between their first and last event (one-event visits count as 0 s), so those cells say "ยังวัดไม่ได้".
  function timeCell(r, text) {
    if (!r.human) return "–";
    if (r.measured * 2 < r.human) return '<span class="muted" title="ยังไม่มีเวลาเล่นจริงจากเกม (เริ่มวัด 20 ธ.ค.)">ยังวัดไม่ได้</span>';
    return text;
  }
  function shareOf(a, b) { return b ? Math.round(a / b * 100) + "%" : "–"; }

  function loadSources() {
    var by = state.srcBy || "source";
    $$("#src-by button").forEach(function (b) { b.classList.toggle("on", b.dataset.by === by); });
    api("sources?by=" + by + "&days=" + state.days).then(function (rows) {
      if (!rows.length) { $("#src-table").innerHTML = '<tr><td class="muted">ยังไม่มีข้อมูล</td></tr>'; return; }
      var head = '<tr><th>' + (by === "source" ? "ช่องทาง (ครั้งแรกที่เข้ามา)" : by === "country" ? "ประเทศ" : by === "lang" ? "ภาษาในเกม" : "อุปกรณ์") +
        '</th><th class="num">เปิดเว็บ</th><th class="num">แตะจริง</th><th class="num">เริ่มเกม</th><th class="num">เล่นจบ</th>' +
        '<th class="num">กลับมาวันอื่น</th><th class="num">เวลาต่อคน (กลาง)</th><th class="num">เวลารวม</th>' +
        (by === "country" ? "" : '<th class="num">จาก ' + esc(rows[0].home || "") + "</th>") + "</tr>";
      $("#src-table").innerHTML = head + rows.map(function (r) {
        var thin = r.human === 0 && r.visitors >= 3;
        return "<tr" + (thin ? ' class="muted"' : "") + "><td>" + esc(srcName(r.value, by)) + (thin ? ' <span class="muted">· ไม่มีใครแตะ น่าจะเป็นบอท</span>' : "") +
          '</td><td class="num">' + fmt(r.visitors) + '</td><td class="num"><strong>' + fmt(r.human) + '</strong></td><td class="num">' + fmt(r.played) +
          '</td><td class="num">' + fmt(r.finished) + '</td><td class="num">' + fmt(r.returned) + " (" + shareOf(r.returned, r.human || r.visitors) + ")" +
          '</td><td class="num">' + timeCell(r, mins(r.median_secs)) + '</td><td class="num">' + timeCell(r, mins(r.total_secs)) + "</td>" +
          (by === "country" ? "" : '<td class="num">' + shareOf(r.home_share * r.visitors, r.visitors) + "</td>") + "</tr>";
      }).join("");
      var measured = rows.reduce(function (a, r) { return a + r.measured; }, 0), human = rows.reduce(function (a, r) { return a + r.human; }, 0);
      $("#src-note").textContent = "แตะจริง = แตะหรือกดในหน้าแล้ว (บอทเปิดลิงก์มักไม่แตะ) · เวลา = ช่วงที่หน้าเปิดอยู่และมีการแตะใน 30 วินาทีล่าสุด" +
        (measured < human ? " · ยังวัดเวลาไม่ได้ " + fmt(human - measured) + " จาก " + fmt(human) + " คน (เข้ามาก่อนเกมเริ่มส่งเวลาเล่นจริง) ช่องที่มีคนวัดได้ไม่ถึงครึ่งจะขึ้นว่า ยังวัดไม่ได้" : "");
    }).catch(noop);

    api("hours?touched=1&days=" + state.days).then(function (h) {
      $("#hours").innerHTML = columns(h.hours, function (x) { return x.k % 3 === 0 ? String(x.k).padStart(2, "0") : ""; });
      var wd = ["อา", "จ", "อ", "พ", "พฤ", "ศ", "ส"];
      var w = h.weekdays.slice(1).concat(h.weekdays.slice(0, 1)); // Monday first
      $("#weekdays").innerHTML = columns(w, function (x) { return wd[x.k]; });
    }).catch(noop);
  }

  // Products shown inside the game: at each place, the moments with a product next to the same moments without one,
  // and what the player did next. Hidden for sites that never show products.
  function loadShop() {
    api("shop?days=" + state.days).then(function (rows) {
      rows = (rows || []).filter(function (r) { return r.views || r.with.moments; });
      $("#shop-card").classList.toggle("hidden", !rows.length);
      if (!rows.length) return;
      var name = { result: "หน้าผลเกม", puzzle: "หลังโจทย์ประจำวัน", live: "ดูห้องสด", player: "หน้าผู้เล่น" };
      var pct = function (a, b) { return b ? Math.round(a / b * 100) + "%" : "–"; };
      var pair = function (g, k) { return '<td class="num">' + pct(g.with[k], g.with.moments) + ' <span class="muted">/ ' + pct(g.without[k], g.without.moments) + "</span></td>"; };
      $("#shop-table").innerHTML = '<tr><th>ที่วางสินค้า</th><th class="num">ช่วง (มี / ไม่มี)</th><th class="num">เล่นต่อ</th><th class="num">ออกเลย</th>' +
        '<th class="num">กลับมาวันอื่น</th><th class="num">คนเห็น</th><th class="num">กดดู</th><th class="num">ปิด ✕</th><th class="num">ตรงใจ / ไม่ใช่ตอนนี้</th><th class="num">อยู่ต่อหลังเห็น (กลาง)</th></tr>' +
        rows.map(function (r) {
          return "<tr><td>" + esc(name[r.place] || r.place) + '</td><td class="num">' + fmt(r.with.moments) + ' <span class="muted">/ ' + fmt(r.without.moments) + "</span></td>" +
            pair(r, "play_on") + pair(r, "left") + pair(r, "back") +
            '<td class="num">' + fmt(r.viewers) + '</td><td class="num">' + fmt(r.clickers) + " (" + pct(r.clickers, r.viewers) + ')</td><td class="num">' + fmt(r.closes) +
            '</td><td class="num">' + fmt(r.feel_up) + " / " + fmt(r.feel_down) + '</td><td class="num">' + (r.after_measured ? mins(r.after_median_secs) : '<span class="muted">ยังวัดไม่ได้</span>') + "</td></tr>";
        }).join("");
      var small = rows.some(function (r) { return r.with.moments < 30 || r.without.moments < 30; });
      $("#shop-note").textContent = "ช่วง = จบเกม / แก้โจทย์ได้ / เปิดดูห้องสด ตัวเลขซ้าย = มีสินค้าขึ้น ขวา = ไม่มี · เล่นต่อ = เริ่มเกม โจทย์ หรือดูห้องสดภายใน 30 นาที · " +
        "ออกเลย = ไม่ทำอะไรในเกมต่อภายใน 30 นาที (กดดูสินค้านับว่าทำ) · ตรงใจ / ไม่ใช่ตอนนี้ = ปุ่มเล็กใต้สินค้า" +
        (small ? " · ยังมีช่วงไม่ถึง 30 ครั้ง ตัวเลขยังแกว่งมาก อย่าเพิ่งสรุป" : "");
    }).catch(noop);
  }

  // The game's "For you" test: the group whose feed is ordered by taste next to the group with the old order.
  function loadForYou() {
    api("foryou?days=" + state.days).then(function (rows) {
      rows = rows || [];
      var by = {}; rows.forEach(function (r) { by[r.arm] = r; });
      var on = rows.some(function (r) { return r.people; });
      $("#fy-card").classList.toggle("hidden", !on);
      if (!on) return;
      var P = by.p, C = by.c, pct = function (a, b) { return b ? Math.round(a / b * 100) + "%" : "–"; };
      var num = function (x) { return x == null ? "–" : String(x); };
      var line = function (label, f) { return "<tr><td>" + label + '</td><td class="num">' + f(P) + '</td><td class="num">' + f(C) + "</td></tr>"; };
      $("#fy-table").innerHTML = '<tr><th></th><th class="num">คัดให้</th><th class="num">แบบเดิม</th></tr>' +
        line("คน", function (r) { return fmt(r.people); }) +
        line("นาทีที่เล่นจริง ต่อวันที่เข้ามา", function (r) { return num(r.active_min_per_day); }) +
        line("เกมที่เล่นจบ ต่อวันที่เข้ามา", function (r) { return num(r.games_per_day); }) +
        line("กลับมาอีกวัน", function (r) { return pct(r.back, r.people) + ' <span class="muted">(' + fmt(r.back) + ")</span>"; });
      var name = { rows: "แถวในห้องสด", stage: "เกมบนเวทีเมนู", promo: "ช่องชวนเล่นหลังจบเกม" };
      var cell = function (s) { return s ? pct(s.opens, s.shows) + ' <span class="muted">(' + fmt(s.opens) + "/" + fmt(s.shows) + ")</span>" : "–"; };
      var watch = function (s) { return s && s.watched ? pct(s.liked, s.watched) + (s.median_secs != null ? ' <span class="muted">· ' + mins(s.median_secs) + "</span>" : "") : "–"; };
      var slot = function (r, k) { return (r.slots || []).filter(function (x) { return x.slot === k; })[0]; };
      $("#fy-slots").innerHTML = '<tr><th>ช่อง</th><th class="num">กดเปิด คัดให้</th><th class="num">แบบเดิม</th><th class="num">ดูนาน คัดให้</th><th class="num">แบบเดิม</th></tr>' +
        ["rows", "stage", "promo"].map(function (k) {
          return "<tr><td>" + name[k] + '</td><td class="num">' + cell(slot(P, k)) + '</td><td class="num">' + cell(slot(C, k)) +
            '</td><td class="num">' + watch(slot(P, k)) + '</td><td class="num">' + watch(slot(C, k)) + "</td></tr>";
        }).join("");
      var small = (P.people < 30 || C.people < 30);
      $("#fy-note").textContent = "กดเปิด = เปิดดูต่อครั้งที่ขึ้นให้เห็น · ดูนาน = ดูเกมที่เปิด 45 วินาทีขึ้นไปหรือจนจบ (ตัวเลขเทา = เวลาดูกลาง) · " +
        "นาทีที่เล่นจริง = มีการแตะในเกมภายใน 30 วินาที" + (small ? " · ยังมีคนไม่ถึง 30 คนต่อกลุ่ม ตัวเลขยังแกว่งมาก อย่าเพิ่งสรุป" : "");
    }).catch(noop);
  }

  // The game's weekly thinking notebook: people who got a card (group s) next to people whose week was just as full
  // but who never see one (group c), over the 7 days after.
  function loadNotebook() {
    api("notebook?days=" + state.days).then(function (d) {
      var rows = (d && d.arms) || [], by = {}; rows.forEach(function (r) { by[r.arm] = r; });
      var on = rows.some(function (r) { return r.people; });
      $("#nb-card").classList.toggle("hidden", !on);
      if (!on) return;
      var S = by.s, C = by.c, pct = function (a, b) { return b ? Math.round(a / b * 100) + "%" : "–"; };
      var num = function (x) { return x == null ? "–" : String(x); };
      var line = function (label, f, onlyS) { return "<tr><td>" + label + '</td><td class="num">' + f(S) + '</td><td class="num">' + (onlyS ? '<span class="muted">–</span>' : f(C)) + "</td></tr>"; };
      $("#nb-table").innerHTML = '<tr><th></th><th class="num">เห็นสมุด</th><th class="num">ไม่เห็น</th></tr>' +
        line("คนที่มีสัปดาห์ครบพอทำการ์ด", function (r) { return fmt(r.people); }) +
        line("เปิดดูการ์ด", function (r) { return pct(r.opened, r.people) + ' <span class="muted">(' + fmt(r.opened) + ")</span>"; }, true) +
        line("แชร์หรือบันทึกรูป", function (r) { return pct(r.sharers, r.people) + ' <span class="muted">(' + fmt(r.shares) + " ครั้ง)</span>"; }, true) +
        line("กลับมาอีกวันภายใน 7 วัน", function (r) { return pct(r.back7, r.people) + ' <span class="muted">(' + fmt(r.back7) + ")</span>"; }) +
        line("เกมที่เล่นจบใน 7 วัน ต่อคน", function (r) { return num(r.games7_per_person); }) +
        line("นาทีที่เล่นจริงใน 7 วัน ต่อคน", function (r) { return num(r.active7_min_per_person); });
      var small = (S.people < 30 || C.people < 30);
      $("#nb-note").textContent = "คนใหม่ที่เข้ามาจากลิงก์แชร์สมุด: " + fmt(d.arrivals || 0) + " คน · การ์ดพร้อม = สัปดาห์ก่อนมีเกมกับโจทย์รวมกัน 3 ขึ้นไป" +
        (small ? " · ยังมีคนไม่ถึง 30 คนต่อกลุ่ม ตัวเลขยังแกว่งมาก อย่าเพิ่งสรุป" : "");
    }).catch(noop);
  }

  function columns(list, label) {
    var top = Math.max.apply(null, list.map(function (x) { return x.users; })) || 1;
    return list.map(function (x) {
      return '<div class="col" title="' + esc(label(x) || x.k) + " · " + fmt(x.users) + ' คน"><span class="n">' + (x.users ? fmt(x.users) : "") +
        '</span><div class="b' + (x.users === top && x.users > 0 ? " peak" : "") + '" style="height:' + (x.users / top * 100).toFixed(1) +
        '%"></div><span class="l">' + esc(label(x)) + "</span></div>";
    }).join("");
  }

  function bars(rows, field, mono) {
    if (!rows || !rows.length) return '<p class="muted">ยังไม่มีข้อมูล</p>';
    var top = Math.max.apply(null, rows.map(function (r) { return r[field]; })) || 1;
    return rows.map(function (r) {
      return '<div class="item"><div class="head"><span' + (mono ? ' class="mono"' : "") + ">" + esc(r.value || "(ไม่ระบุ)") +
        "</span><strong>" + fmt(r[field]) + '</strong></div><div class="track"><div class="fill" style="width:' +
        (r[field] / top * 100).toFixed(1) + '%"></div></div></div>';
    }).join("");
  }

  function lineChart(values, labels) {
    if (!values.length) return '<p class="muted">ยังไม่มีข้อมูล</p>';
    var max = Math.max.apply(null, values) * 1.1 || 1;
    var n = values.length;
    var pts = values.map(function (v, i) {
      var x = n === 1 ? 300 : i / (n - 1) * 600;
      return x.toFixed(1) + " " + (200 - v / max * 190).toFixed(1);
    });
    var line = "M" + pts.join(" L");
    var ticks = [0, 0.25, 0.5, 0.75, 1].map(function (f) { return labels[Math.round(f * (n - 1))]; });
    var months = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
    var label = function (t) { var p = t.split("-"); return Number(p[2]) + " " + months[Number(p[1]) - 1]; };
    return '<svg viewBox="0 0 600 200" preserveAspectRatio="none" role="img" aria-label="กราฟผู้เข้าชมรายวัน">' +
      [50, 100, 150].map(function (y) { return '<line x1="0" x2="600" y1="' + y + '" y2="' + y + '" stroke="#EEF0F3" vector-effect="non-scaling-stroke"/>'; }).join("") +
      '<path d="' + line + ' L600 200 L0 200 Z" fill="#1D4ED8" fill-opacity="0.08"/>' +
      '<path d="' + line + '" fill="none" stroke="#1D4ED8" stroke-width="2.5" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>' +
      '<div class="axis">' + ticks.map(function (t) { return "<span>" + esc(label(t)) + "</span>"; }).join("") + "</div>";
  }


  // ---- Insights -------------------------------------------------------------

  var CH = {
    "Organic Search": { th: "Search (Google, Bing)", color: "#047857" },
    "AI": { th: "AI (ChatGPT, Perplexity ฯลฯ)", color: "#7C3AED" },
    "Social": { th: "โซเชียล", color: "#EA580C" },
    "Referral": { th: "เว็บอื่นลิงก์มา", color: "#0891B2" },
    "Paid": { th: "โฆษณา", color: "#DB2777" },
    "Email": { th: "อีเมล", color: "#CA8A04" },
    "Direct": { th: "เข้าตรง", color: "#6B7280" }
  };
  var DEVICE = { Mobile: "มือถือ", Desktop: "คอมพิวเตอร์", Tablet: "แท็บเล็ต", Other: "อื่นๆ", "": "ไม่ทราบ" };
  var abs = function (n) { return Math.abs(n).toFixed(0); };
  var page = function (p) { return '<span class="mono">' + esc(p) + "</span>"; };

  function insightText(i) {
    var p = i.params || {};
    switch (i.kind) {
      case "no_data": return "ยังไม่มีข้อมูลเข้ามาใน " + p.days + " วันนี้ เช็กว่าใส่โค้ด SDK ในเว็บหรือเกมแล้ว และ key กับ host ถูก (ลองกดส่ง event ทดสอบในแท็บ ติดตั้ง แล้วดูแท็บ เหตุการณ์สด)";
      case "low_traffic": return "ยังมีผู้เข้าชมน้อย (" + fmt(p.visitors) + " คนใน " + p.days + " วัน) เริ่มจาก: ส่ง sitemap ใน Google Search Console และ Bing Webmaster Tools, โพสต์ลิงก์ใน itch.io, Reddit, Pantip และกลุ่ม Facebook, ใส่ <span class=\"mono\">?utm_source=</span> ในลิงก์ที่แชร์ จะได้รู้ว่าช่องทางไหนได้ผล";
      case "low_return": return "คนส่วนใหญ่เข้ามาครั้งเดียว: กลับมาในสัปดาห์ถัดไปแค่ <strong>" + p.pct + "%</strong> ลองเพิ่มเหตุผลให้กลับมา เช่น ภารกิจหรือโจทย์รายวัน, รางวัลล็อกอินต่อเนื่อง, อันดับรายสัปดาห์, ปุ่มเพิ่มไปหน้าจอโฮม และช่องทางแจ้งข่าว (LINE OA/เพจ) เวลามีด่านใหม่";
      case "high_return": return "ผู้ใช้กลับมาเล่นซ้ำดี: <strong>" + p.pct + "%</strong> กลับมาในสัปดาห์ถัดไป";
      case "traffic_up": return "ผู้เข้าชม " + p.days + " วันนี้เพิ่มขึ้น <strong>" + abs(p.pct) + "%</strong> เทียบช่วงก่อน (" + fmt(p.visitors) + " คน)";
      case "traffic_down": return "ผู้เข้าชม " + p.days + " วันนี้ลดลง <strong>" + abs(p.pct) + "%</strong> เทียบช่วงก่อน (" + fmt(p.visitors) + " คน) ดูแท็บ SEO ว่าช่องทางไหนลด";
      case "traffic_new": return "เริ่มมีผู้เข้าชม " + fmt(p.visitors) + " คนใน " + p.days + " วันนี้";
      case "day_drop": return "เมื่อวาน (" + esc(p.day) + ") มีผู้ใช้ " + fmt(p.users) + " คน <strong>ต่ำกว่าปกติ " + abs(p.pct) + "%</strong> (เฉลี่ย 7 วัน " + fmt(p.avg) + ") ลองเช็กว่าเว็บล่มหรือโค้ด tracking หายไหม";
      case "day_spike": return "เมื่อวาน (" + esc(p.day) + ") มีผู้ใช้ " + fmt(p.users) + " คน <strong>สูงกว่าปกติ " + abs(p.pct) + "%</strong> ดูแท็บ SEO ว่ามาจากไหน";
      case "ai_new": return "เริ่มมีคนมาจาก <strong>AI</strong> (ChatGPT, Perplexity, Gemini ฯลฯ) แล้ว " + fmt(p.sessions) + " ครั้ง";
      case "channel_up": return (CH[p.channel] || { th: p.channel }).th + " <strong>เพิ่มขึ้น " + abs(p.pct) + "%</strong> (" + fmt(p.sessions) + " ครั้ง)";
      case "channel_down": return (CH[p.channel] || { th: p.channel }).th + " <strong>ลดลง " + abs(p.pct) + "%</strong> (" + fmt(p.sessions) + " ครั้ง)" + (p.channel === "Organic Search" ? " ลองเช็กอันดับใน Google Search Console" : "");
      case "search_low": return "คนมาจาก Google/Bing แค่ <strong>" + p.share + "%</strong> ของการเข้าชม แนะนำส่ง sitemap ใน Google Search Console และ Bing Webmaster Tools (ดูเช็กลิสต์ในแท็บ SEO)";
      case "top_search_page": return "หน้า " + page(p.page) + " ดึงคนจาก Search และ AI ได้มากที่สุด (" + fmt(p.sessions) + " ครั้ง) ทำหน้าแบบนี้เพิ่มได้";
      case "high_bounce": return "หน้า " + page(p.page) + " คนเข้าแล้วออกเลย <strong>" + p.rate + "%</strong> (" + fmt(p.sessions) + " ครั้ง) ลองทำปุ่มหรือลิงก์ชวนไปต่อให้เห็นชัดขึ้น";
      case "vital_slow":
        var where = " บน" + (DEVICE[p.device] || esc(p.device)) + (p.page ? " ช้าสุดที่ " + page(p.page) : "");
        if (p.metric === "lcp") return "หน้าโหลดช้า" + where + " (LCP <strong>" + (p.p75 / 1000).toFixed(1) + " วินาที</strong> ควรไม่เกิน 2.5) ลองลดขนาดรูปและไฟล์ที่โหลดตอนเปิด";
        if (p.metric === "inp") return "กดแล้วตอบสนองช้า" + where + " (INP <strong>" + fmt(p.p75) + " ms</strong> ควรไม่เกิน 200)";
        return "หน้าเลื่อน/กระตุกตอนโหลด" + where + " (CLS <strong>" + p.p75.toFixed(2) + "</strong> ควรไม่เกิน 0.1) ใส่ width และ height ให้รูป";
      case "vitals_missing": return "ยังไม่มีข้อมูลความเร็วหน้าเว็บ ใช้ SDK เวอร์ชันล่าสุด (โหลดจาก /sdk/analytics.js) ระบบจะเก็บให้อัตโนมัติ";
      case "event_down": return "event <span class=\"mono\">" + esc(p.event) + "</span> <strong>ลดลง " + abs(p.pct) + "%</strong> (" + fmt(p.previous) + " → " + fmt(p.count) + ") ถ้าเป็นเกม อาจมีบั๊กหรือด่านยากไป";
      case "event_up": return "event <span class=\"mono\">" + esc(p.event) + "</span> <strong>เพิ่มขึ้น " + abs(p.pct) + "%</strong> (" + fmt(p.previous) + " → " + fmt(p.count) + ")";
    }
    return esc(i.kind);
  }

  function loadInsights() {
    api("insights?days=" + state.days).then(function (list) {
      $("#insights").innerHTML = (list || []).map(function (i) {
        return '<li class="' + esc(i.level) + '"><i aria-hidden="true"></i><span>' + insightText(i) + "</span></li>";
      }).join("") || '<li class="info"><i aria-hidden="true"></i><span>ยังไม่มีอะไรผิดปกติ ระบบจะเตือนเมื่อมีข้อมูลพอเปรียบเทียบ</span></li>';
    }).catch(function () { $("#insights").innerHTML = '<li class="info"><i></i><span>โหลด insight ไม่สำเร็จ</span></li>'; });
  }

  // ---- SEO ------------------------------------------------------------------

  function chg(cur, prev) {
    if (!prev) return cur ? '<span class="delta good">ใหม่</span>' : '<span class="muted">–</span>';
    var pct = (cur - prev) / prev * 100;
    return '<span class="delta ' + (pct >= 0 ? "good" : "bad") + '">' + (pct >= 0 ? "▲ " : "▼ ") + Math.abs(pct).toFixed(0) + "%</span>";
  }

  function multiLine(series, labels) {
    var n = labels.length;
    if (!n) return '<p class="muted">ยังไม่มีข้อมูล</p>';
    var max = 1;
    series.forEach(function (s) { s.values.forEach(function (v) { if (v > max) max = v; }); });
    max *= 1.1;
    var paths = series.map(function (s) {
      var d = "M" + s.values.map(function (v, i) {
        return (n === 1 ? 300 : i / (n - 1) * 600).toFixed(1) + " " + (200 - v / max * 190).toFixed(1);
      }).join(" L");
      return '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="2.5" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>';
    }).join("");
    var months = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
    var lab = function (t) { var p = t.split("-"); return Number(p[2]) + " " + months[Number(p[1]) - 1]; };
    var ticks = [0, 0.25, 0.5, 0.75, 1].map(function (f) { return labels[Math.round(f * (n - 1))]; });
    return '<svg viewBox="0 0 600 200" preserveAspectRatio="none" role="img" aria-label="กราฟการเข้าชมแยกตามช่องทาง">' +
      [50, 100, 150].map(function (y) { return '<line x1="0" x2="600" y1="' + y + '" y2="' + y + '" stroke="#EEF0F3" vector-effect="non-scaling-stroke"/>'; }).join("") +
      paths + '</svg><div class="axis">' + ticks.map(function (t) { return "<span>" + esc(lab(t)) + "</span>"; }).join("") + "</div>";
  }

  // ---- Google Search Console and GA4 -----------------------------------------

  var GUIDE = "https://github.com/rochano/event-analytics/blob/main/docs/google-search-console.md";
  var GA4_TO_GSTATS = { "Organic Search": "Organic Search", "Direct": "Direct", "Referral": "Referral", "Organic Social": "Social",
    "Paid Social": "Paid", "Paid Search": "Paid", "Paid Other": "Paid", "Display": "Paid", "Email": "Email" };

  function apiPost(path) {
    return fetch("/api/" + path, { method: "POST", headers: { "X-Read-Key": state.key } }).then(function (r) {
      return r.json().then(function (b) { if (!r.ok) throw new Error(b.error || r.statusText); return b.data; });
    });
  }

  function pct(x, digits) { return (x * 100).toFixed(digits == null ? 1 : digits) + "%"; }
  function pos(x) { return x ? x.toFixed(1) : "–"; }
  function when(iso) {
    if (!iso) return "";
    var m = Math.round((Date.now() - Date.parse(iso)) / 60000);
    return m < 1 ? "เมื่อสักครู่" : m < 60 ? m + " นาทีที่แล้ว" : m < 1440 ? Math.round(m / 60) + " ชั่วโมงที่แล้ว" : Math.round(m / 1440) + " วันที่แล้ว";
  }

  function loadGoogle(seo, round) {
    round = round || 0;
    var d = state.days;
    api("google?days=" + d).then(function (g) {
      if (state.tab !== "seo" || state.days !== d) return;
      renderGoogle(g, seo);
      // The first import arrives in small pieces: ask for the next one.
      var first = g.linked && !g.synced_at && !g.gsc_error && !g.ga4_error;
      if ((g.backfilling || first) && round < 15 && g.service_account) {
        $("#g-status").textContent = "กำลังดึงข้อมูลย้อนหลังจาก Google...";
        apiPost("google/sync").then(function () { loadGoogle(seo, round + 1); }).catch(function (e) { $("#g-status").textContent = e.message; });
      }
    }).catch(function (e) {
      // The Go edition has no Google import yet: hide the card there.
      if (/not found/i.test(e.message)) { $("#g-card").classList.add("hidden"); return; }
      $("#g-body").innerHTML = '<p class="muted">' + esc(e.message) + "</p>";
    });
  }

  function renderGoogle(g, seo) {
    var body = $("#g-body");
    $("#ga4-card").classList.toggle("hidden", !g.ga4);
    if (!g.linked) {
      $("#g-status").textContent = "ยังไม่ได้เชื่อม";
      body.innerHTML = '<p>เชื่อม Google Search Console เพื่อดูว่าคนค้นคำว่าอะไรแล้วเจอเกม เกมขึ้นอันดับเท่าไร และมีคนเห็นกี่ครั้งก่อนกดเข้า</p>' +
        (g.setup_error ? '<p class="msg err">' + esc(g.setup_error) + "</p>" :
          g.service_account ? '<ol class="steps"><li>ใน Search Console ไปที่ <strong>Settings &gt; Users and permissions &gt; Add user</strong> ใส่อีเมลนี้ สิทธิ์ <strong>Restricted</strong>:<br><code class="mono">' + esc(g.service_account) + '</code></li><li>(ถ้าใช้ GA4) ใน GA4 ไปที่ <strong>Admin &gt; Property access management</strong> เพิ่มอีเมลเดียวกัน สิทธิ์ <strong>Viewer</strong></li><li>ผู้ดูแลใส่ที่อยู่เว็บและ GA4 Property ID ของโปรเจกต์นี้ในหน้า <a href="admin.html">จัดการโปรเจกต์</a></li></ol>' :
          '<p class="muted">ผู้ดูแลระบบยังไม่ได้ตั้ง Google service account</p>') +
        '<p><a href="' + GUIDE + '" target="_blank" rel="noopener">อ่านวิธีตั้งค่าทีละขั้น</a></p>';
      return;
    }
    var errs = [g.gsc_error && "Search Console: " + g.gsc_error, g.ga4_error && "GA4: " + g.ga4_error].filter(Boolean);
    $("#g-status").innerHTML = (g.synced_at ? "อัปเดต " + esc(when(g.synced_at)) + " · " : "") +
      '<button type="button" class="linkish" id="g-sync">ดึงข้อมูลใหม่</button>';
    var html = errs.map(function (e) { return '<p class="msg err">' + esc(e) + "</p>"; }).join("");

    var s = g.gsc;
    if (s) {
      var t = s.totals, p = s.previous;
      html += '<div class="kpis inner-kpis">' + [
        ["คลิกจาก Google", fmt(t.clicks), chg(t.clicks, p.clicks)],
        ["แสดงในผลค้นหา", fmt(t.impressions), chg(t.impressions, p.impressions)],
        ["อัตราการคลิก (CTR)", pct(t.ctr), chg(t.ctr, p.ctr)],
        ["อันดับเฉลี่ย", pos(t.position), p.position && t.position ? '<span class="delta ' + (t.position <= p.position ? "good" : "bad") + '">' + (t.position <= p.position ? "▲ ดีขึ้น " : "▼ ลดลง ") + Math.abs(t.position - p.position).toFixed(1) + "</span>" : '<span class="muted">–</span>']
      ].map(function (k) {
        return '<div class="kpi"><span class="label">' + k[0] + '</span><span class="value">' + k[1] + "</span>" + k[2] + "</div>";
      }).join("") + "</div>";
      var norm = function (vals) { var m = Math.max.apply(null, vals) || 1; return vals.map(function (v) { return v / m; }); };
      html += '<h3>คลิกและการแสดงผลรายวัน</h3>' + multiLine([
        { color: "#9CA3AF", values: norm(s.trend.map(function (x) { return x.impressions; })) },
        { color: "#047857", values: norm(s.trend.map(function (x) { return x.clicks; })) }
      ], s.trend.map(function (x) { return x.t; })) +
        '<div class="legend"><span><i style="background:#047857"></i>คลิก</span><span><i style="background:#9CA3AF"></i>แสดงผล</span><span class="muted">แต่ละเส้นใช้สเกลของตัวเอง' +
        (s.last_day ? " · Google มีข้อมูลถึง " + esc(s.last_day) + " (ช้ากว่าจริง 1-3 วัน จึงแสดง " + state.days + " วันล่าสุดที่มีข้อมูล)" : "") + "</span></div>";

      html += '<div class="grid2 inner"><div><h3>คำค้นที่คนใช้หาเจอ</h3><div class="scroll"><table class="table compact"><thead><tr><th>คำค้น</th><th class="num">คลิก</th><th class="num">แสดงผล</th><th class="num">CTR</th><th class="num">อันดับ</th><th class="num">เทียบก่อน</th></tr></thead><tbody>' +
        (s.queries.slice(0, 15).map(function (q) {
          return "<tr><td>" + esc(q.query) + '</td><td class="num">' + fmt(q.clicks) + '</td><td class="num">' + fmt(q.impressions) + '</td><td class="num">' + pct(q.ctr, 0) +
            '</td><td class="num">' + pos(q.position) + '</td><td class="num">' + chg(q.clicks, q.previous) + "</td></tr>";
        }).join("") || '<tr><td colspan="6" class="muted">ยังไม่มีคำค้น (Google ไม่แสดงคำที่มีคนค้นน้อยมาก)</td></tr>') + "</tbody></table></div></div>";

      html += '<div><h3>โอกาส: คำที่เกือบติดหน้าแรก</h3><p class="muted">อันดับ 4-20 และมีคนเห็นแล้ว ปรับ title, description และเนื้อหาในหน้าให้ตอบคำนี้ตรง ๆ จะได้คลิกเพิ่มเร็วที่สุด</p>' +
        (s.opportunities.length ? '<div class="scroll"><table class="table compact"><thead><tr><th>คำค้น</th><th class="num">แสดงผล</th><th class="num">อันดับ</th></tr></thead><tbody>' +
          s.opportunities.map(function (q) {
            return "<tr><td>" + esc(q.query) + '</td><td class="num">' + fmt(q.impressions) + '</td><td class="num">' + pos(q.position) + "</td></tr>";
          }).join("") + "</tbody></table></div>" : '<p class="muted">ยังไม่มีคำในช่วงนี้</p>') + "</div></div>";

      var search = {};
      ((seo && seo.landing) || []).forEach(function (l) { search[l.page] = l.search; });
      html += '<h3>หน้าที่ขึ้นใน Google</h3><div class="scroll"><table class="table"><thead><tr><th>หน้า</th><th class="num">คลิก</th><th class="num">แสดงผล</th><th class="num">CTR</th><th class="num">อันดับ</th><th class="num">เข้ามาจริง (gstats)</th></tr></thead><tbody>' +
        (s.pages.slice(0, 20).map(function (pg) {
          return '<tr><td class="mono">' + esc(pg.path) + '</td><td class="num">' + fmt(pg.clicks) + '</td><td class="num">' + fmt(pg.impressions) + '</td><td class="num">' + pct(pg.ctr, 0) +
            '</td><td class="num">' + pos(pg.position) + '</td><td class="num">' + (search[pg.path] != null ? fmt(search[pg.path]) : "–") + "</td></tr>";
        }).join("") || '<tr><td colspan="6" class="muted">ยังไม่มีข้อมูล</td></tr>') + "</tbody></table></div>" +
        '<p class="muted">"เข้ามาจริง" คือ session ที่ gstats นับว่ามาจาก Search แล้วเริ่มที่หน้านั้น ถ้าน้อยกว่าคลิกมาก อาจเป็นเพราะหน้าโหลดช้าหรือคนปิดก่อนโหลดเสร็จ</p>';
    } else if (g.gsc_site === "") {
      html += '<p class="muted">ยังไม่ได้ใส่เว็บใน Search Console (เชื่อมแค่ GA4)</p>';
    }
    body.innerHTML = html || '<p class="muted">กำลังดึงข้อมูลครั้งแรก...</p>';
    var btn = $("#g-sync");
    if (btn) btn.addEventListener("click", function () {
      btn.disabled = true; btn.textContent = "กำลังดึง...";
      apiPost("google/sync").then(function () { loadGoogle(seo); }).catch(function (e) { $("#g-status").textContent = e.message; });
    });

    if (g.ga4) {
      var ours = {};
      ((seo && seo.channels) || []).forEach(function (c) { ours[c.channel] = c.sessions; });
      var mapped = {};
      $("#ga4-channels").innerHTML = '<thead><tr><th>ช่องทาง (GA4)</th><th class="num">GA4</th><th class="num">เทียบก่อน</th><th class="num">มีส่วนร่วม</th><th class="num">Key events</th><th class="num">gstats</th></tr></thead><tbody>' +
        (g.ga4.channels.map(function (c) {
          var k = GA4_TO_GSTATS[c.channel];
          var mine = k && !mapped[k] && ours[k] != null ? fmt(ours[k]) : "–";
          if (k) mapped[k] = true;
          return "<tr><td>" + esc(c.channel) + '</td><td class="num">' + fmt(c.sessions) + '</td><td class="num">' + chg(c.sessions, c.previous) + '</td><td class="num">' + pct(c.engagement_rate, 0) +
            '</td><td class="num">' + fmt(c.key_events) + '</td><td class="num">' + mine + "</td></tr>";
        }).join("") || '<tr><td colspan="6" class="muted">ยังไม่มีข้อมูล</td></tr>') +
        '<tr><td><strong>รวม</strong></td><td class="num"><strong>' + fmt(g.ga4.sessions) + '</strong></td><td class="num">' + chg(g.ga4.sessions, g.ga4.previous) + '</td><td class="num">' +
        (g.ga4.sessions ? pct(g.ga4.engaged / g.ga4.sessions, 0) : "–") + '</td><td class="num">' + fmt(g.ga4.key_events) + '</td><td class="num"><strong>' + (seo ? fmt(seo.sessions) : "–") + "</strong></td></tr></tbody>";
      $("#ga4-note").textContent = "ตัวเลขสองฝั่งไม่ตรงกันเป๊ะเป็นเรื่องปกติ: GA4 ถูกบล็อกโดยตัวบล็อกโฆษณาบ่อยกว่า และนับคนจาก AI (ChatGPT ฯลฯ) รวมไว้ใน Referral";
    }
  }

  // ---- YouTube ----------------------------------------------------------------

  var YT_SOURCES = {
    YT_SEARCH: "ค้นหาใน YouTube", SUBSCRIBER: "หน้าแรก / ฟีดผู้ติดตาม", RELATED_VIDEO: "วิดีโอแนะนำ", SHORTS: "ฟีด Shorts",
    YT_CHANNEL: "หน้าช่อง", YT_OTHER_PAGE: "หน้าอื่นใน YouTube", EXT_URL: "ลิงก์จากเว็บ/แอปอื่น", NO_LINK_OTHER: "เข้าตรง / ไม่ทราบ",
    NO_LINK_EMBEDDED: "วิดีโอที่ฝังในเว็บ", PLAYLIST: "เพลย์ลิสต์", NOTIFICATION: "การแจ้งเตือน", END_SCREEN: "หน้าจอท้ายวิดีโอ",
    ANNOTATION: "การ์ดในวิดีโอ", CAMPAIGN_CARD: "การ์ดแคมเปญ", ADVERTISING: "โฆษณา", PROMOTED: "โปรโมต", HASHTAGS: "แฮชแท็ก",
    SOUND_PAGE: "หน้าเสียง", LIVE_REDIRECT: "ไลฟ์", VIDEO_REMIXES: "รีมิกซ์", SHORTS_CONTENT_LINKS: "ลิงก์ใน Shorts", RELATED_VIDEO_SHORTS: "Shorts แนะนำ", PRODUCT_PAGE: "หน้าสินค้า", IMMERSIVE_LIVE: "ไลฟ์"
  };

  function loadYouTube(round) {
    round = round || 0;
    var d = state.days;
    api("youtube?days=" + d).then(function (y) {
      if (state.tab !== "youtube" || state.days !== d) return;
      renderYouTube(y);
      if (y.linked && !y.synced_at && !y.error && round < 3) {
        $("#yt-status").textContent = "กำลังดึงข้อมูลจาก YouTube...";
        apiPost("youtube/sync").then(function () { loadYouTube(round + 1); }).catch(function (e) { $("#yt-status").textContent = e.message; });
      }
    }).catch(function (e) {
      $("#yt-report").classList.add("hidden");
      $("#yt-body").innerHTML = '<p class="muted">' + esc(/not found/i.test(e.message) ? "รุ่นนี้ยังไม่รองรับ YouTube" : e.message) + "</p>";
    });
  }

  function renderYouTube(y) {
    $("#yt-report").classList.toggle("hidden", !y.totals);
    if (!y.linked) {
      $("#yt-title").textContent = "YouTube";
      $("#yt-status").textContent = "ยังไม่ได้เชื่อม";
      $("#yt-body").innerHTML = "<p>เชื่อมช่อง YouTube เพื่อดูยอดวิว เวลาดู ผู้ติดตาม และคนดูมาจากไหน ในที่เดียวกับข้อมูลเกม</p>" +
        (y.ready ? '<p>ผู้ดูแลกด <strong>เชื่อมช่อง</strong> ในหน้า <a href="admin.html#youtube">จัดการโปรเจกต์</a> แล้วล็อกอินด้วยบัญชี Google ของช่อง</p>' :
          '<p class="muted">ผู้ดูแลระบบยังไม่ได้ตั้ง Google OAuth client</p>');
      return;
    }
    $("#yt-title").textContent = "YouTube · " + (y.title || y.channel_id);
    $("#yt-status").textContent = y.syncing ? "กำลังดึงข้อมูล..." : y.synced_at ? "อัปเดต " + when(y.synced_at) : "";
    $("#yt-body").innerHTML = '<div class="kpis inner-kpis">' + [
      ["ผู้ติดตามทั้งหมด", fmt(y.subscribers)], ["ยอดวิวทั้งหมด", fmt(y.views)], ["วิดีโอ", fmt(y.videos)]
    ].map(function (k) { return '<div class="kpi"><span class="label">' + k[0] + '</span><span class="value">' + k[1] + "</span></div>"; }).join("") + "</div>" +
      (y.error ? '<p class="msg err">' + esc(y.error) + "</p>" : "");
    if (!y.totals) return;
    var t = y.totals, p = y.previous;
    var net = t.subs_gained - t.subs_lost;
    $("#yt-kpis").innerHTML = [
      ["ยอดวิว", fmt(t.views), delta(t.views, p.views, true)],
      ["เวลาดู (ชั่วโมง)", fmt(t.minutes / 60), delta(t.minutes, p.minutes, true)],
      ["ผู้ติดตามสุทธิ", (net > 0 ? "+" : "") + fmt(net), '<span class="delta muted">+' + fmt(t.subs_gained) + " / −" + fmt(t.subs_lost) + "</span>"],
      ["ไลก์ · คอมเมนต์ · แชร์", fmt(t.likes) + " · " + fmt(t.comments) + " · " + fmt(t.shares), delta(t.likes + t.comments + t.shares, p.likes + p.comments + p.shares, true)]
    ].map(function (k) { return '<div class="kpi"><span class="label">' + k[0] + '</span><span class="value">' + k[1] + "</span>" + k[2] + "</div>"; }).join("");
    $("#yt-range").textContent = y.from && y.to ? y.from + " ถึง " + y.to + " (YouTube ช้ากว่าจริง 2-3 วัน)" : "";
    $("#yt-trend").innerHTML = lineChart(y.trend.map(function (x) { return x.views; }), y.trend.map(function (x) { return x.t; }));
    $("#yt-sources").innerHTML = '<thead><tr><th>ช่องทาง</th><th class="num">วิว</th><th class="num">เทียบก่อน</th><th class="num">ชั่วโมงดู</th></tr></thead><tbody>' +
      (y.sources.map(function (s) {
        return "<tr><td>" + esc(YT_SOURCES[s.source] || s.source) + '</td><td class="num">' + fmt(s.views) + '</td><td class="num">' + chg(s.views, s.previous) +
          '</td><td class="num">' + (s.minutes / 60).toFixed(1) + "</td></tr>";
      }).join("") || '<tr><td colspan="4" class="muted">ยังไม่มีข้อมูล</td></tr>') + "</tbody>";
    $("#yt-top-days").textContent = y.top_days + " วันล่าสุด";
    $("#yt-top").innerHTML = '<thead><tr><th>วิดีโอ</th><th class="num">วิว</th><th class="num">ชั่วโมงดู</th><th class="num">ไลก์</th></tr></thead><tbody>' +
      (y.top.map(function (v) {
        return '<tr><td><a href="https://youtu.be/' + encodeURIComponent(v.id) + '" target="_blank" rel="noopener">' + esc(v.title || v.id) + '</a></td><td class="num">' +
          fmt(v.views) + '</td><td class="num">' + (v.minutes / 60).toFixed(1) + '</td><td class="num">' + fmt(v.likes) + "</td></tr>";
      }).join("") || '<tr><td colspan="4" class="muted">ยังไม่มีข้อมูล</td></tr>') + "</tbody>";
  }

  // ---- Facebook Page and Threads ---------------------------------------------------

  function loadSocial(round) {
    round = round || 0;
    var d = state.days;
    api("social?days=" + d).then(function (s) {
      if (state.tab !== "social" || state.days !== d) return;
      renderSocial("facebook", s.facebook);
      renderSocial("threads", s.threads);
      if (s.instagram) renderSocial("instagram", s.instagram);
      if (s.tiktok) renderSocial("tiktok", s.tiktok);
      var first = ["facebook", "threads"].some(function (p) { return s[p].linked && !s[p].synced_at && !s[p].error; });
      if (first && round < 3) apiPost("social/sync").then(function () { loadSocial(round + 1); }).catch(noop);
    }).catch(function (e) {
      $("#so-facebook").innerHTML = '<div class="card"><p class="muted">' + esc(/not found/i.test(e.message) ? "รุ่นนี้ยังไม่รองรับ Facebook / Threads" : e.message) + "</p></div>";
      $("#so-threads").innerHTML = "";
    });
  }

  function kpiRow(items) {
    return '<div class="kpis">' + items.map(function (k) {
      return '<div class="kpi"><span class="label">' + k[0] + '</span><span class="value">' + k[1] + "</span>" + (k[2] || "") + "</div>";
    }).join("") + "</div>";
  }

  function renderSocial(pr, s) {
    var label = pr === "threads" ? "Threads" : pr === "tiktok" ? "TikTok" : pr === "instagram" ? "Instagram" : "Facebook Page";
    var el = $("#so-" + pr);
    var head = '<div class="card"><div class="card-head"><h2>' + label + (s.linked ? " · " + esc(s.name || s.account_id) : "") + '</h2><span class="muted">' +
      (!s.linked ? "ยังไม่ได้เชื่อม" : s.syncing ? "กำลังดึงข้อมูล..." : s.synced_at ? "อัปเดต " + when(s.synced_at) : "กำลังดึงข้อมูล...") + "</span></div>";
    if (!s.linked) {
      el.innerHTML = head + "<p>เชื่อม " + label + " เพื่อดูยอดคนเห็น การมีส่วนร่วม และผู้ติดตาม ในที่เดียวกับข้อมูลเกม</p>" +
        (s.ready ? '<p>ผู้ดูแลกด <strong>เชื่อม</strong> ในหน้า <a href="admin.html#social">จัดการโปรเจกต์</a></p>' : '<p class="muted">ผู้ดูแลระบบยังไม่ได้ตั้งแอป ' + (pr === "tiktok" ? "TikTok" : "Meta") + "</p>") + "</div>";
      return;
    }
    var html = head + '<div class="kpis inner-kpis"><div class="kpi"><span class="label">ผู้ติดตามทั้งหมด</span><span class="value">' + fmt(s.followers) + "</span></div></div>" +
      (s.error ? '<p class="msg err">' + esc(s.error) + "</p>" : "") + "</div>";
    if (s.totals) {
      var t = s.totals, p = s.previous;
      var v = function (k) { return t[k] || 0; };
      var kp;
      var gain = function (k) { var n = v(k); return (n > 0 ? "+" : "") + fmt(n); };
      if (pr === "tiktok") {
        var c = s.current || {};
        kp = [
          ["ยอดวิวที่เพิ่ม", gain("views"), delta(v("views"), p.views || 0, true)],
          ["ผู้ติดตามที่เพิ่ม", gain("followers"), '<span class="delta muted">ตอนนี้ ' + fmt(c.followers || 0) + "</span>"],
          ["ไลก์ที่เพิ่ม", gain("likes"), '<span class="delta muted">รวม ' + fmt(c.likes || 0) + "</span>"],
          ["วิดีโอ", fmt(c.videos || 0), '<span class="delta muted">ยอดวิวรวม ' + fmt(c.views || 0) + "</span>"]
        ];
      } else if (pr === "instagram") {
        var iw = s.window_totals || {};
        kp = [
          ["คนที่เห็น (รวมรายวัน)", fmt(v("reach")), delta(v("reach"), p.reach || 0, true)],
          ["ยอดวิว (" + s.window_days + " วัน)", fmt(iw.views || 0)],
          ["ไลก์ · คอมเมนต์ (" + s.window_days + " วัน)", fmt(iw.likes || 0) + " · " + fmt(iw.comments || 0)],
          ["แชร์ · บันทึก (" + s.window_days + " วัน)", fmt(iw.shares || 0) + " · " + fmt(iw.saves || 0)]
        ];
      } else if (pr === "threads") {
        var w = s.window_totals || {};
        kp = [
          ["ยอดวิว", fmt(v("views")), delta(v("views"), p.views || 0, true)],
          ["ไลก์ (" + s.window_days + " วัน)", fmt(w.likes || 0)],
          ["ตอบกลับ (" + s.window_days + " วัน)", fmt(w.replies || 0)],
          ["รีโพสต์ · อ้างอิง", fmt(w.reposts || 0) + " · " + fmt(w.quotes || 0)]
        ];
      } else {
        var net = v("page_daily_follows_unique") - v("page_daily_unfollows_unique");
        kp = [
          ["ยอดการเห็น", fmt(v("page_media_view")), delta(v("page_media_view"), p.page_media_view || 0, true)],
          ["คนที่เห็น (รวมรายวัน)", fmt(v("page_total_media_view_unique")), delta(v("page_total_media_view_unique"), p.page_total_media_view_unique || 0, true)],
          ["การมีส่วนร่วม", fmt(v("page_post_engagements")), delta(v("page_post_engagements"), p.page_post_engagements || 0, true)],
          ["ผู้ติดตามสุทธิ", (net > 0 ? "+" : "") + fmt(net), '<span class="delta muted">+' + fmt(v("page_daily_follows_unique")) + " / −" + fmt(v("page_daily_unfollows_unique")) + "</span>"]
        ];
      }
      html += kpiRow(kp) + '<div class="card"><div class="card-head"><h2>' + (pr === "facebook" ? "ยอดการเห็นรายวัน" : pr === "instagram" ? "คนที่เห็นรายวัน" : "ยอดวิวรายวัน") + '</h2><span class="muted">' +
        esc(s.from + " ถึง " + s.to) + '</span></div><div class="chart">' +
        lineChart(s.trend.map(function (x) { return x.value; }), s.trend.map(function (x) { return x.t; })) + "</div>" +
        (pr === "tiktok" && s.first_day === s.last_day ? '<p class="muted">TikTok ให้แค่ยอดรวม gstats จดยอดรวมทุกวันแล้วหาส่วนต่าง กราฟจะเริ่มมีตัวเลขตั้งแต่วันที่สองหลังเชื่อม</p>' : "") +
        (pr === "facebook" && !s.last_day ? '<p class="muted">Facebook ยังไม่ส่งข้อมูลรายวัน (เพจต้องมีผู้ติดตามอย่างน้อย 100 คน) ตัวเลขโพสต์ด้านล่างยังใช้ได้</p>' : "") + "</div>";
    }
    var posts = s.posts || [];
    var cols = pr === "instagram" ? [["views", "วิว"], ["likes", "ไลก์"], ["comments", "คอมเมนต์"], ["saved", "บันทึก"]] : pr === "tiktok" ? [["views", "วิว"], ["likes", "ไลก์"], ["comments", "คอมเมนต์"], ["shares", "แชร์"]] : pr === "threads" ? [["views", "วิว"], ["likes", "ไลก์"], ["replies", "ตอบ"], ["reposts", "รีโพสต์"]] : [["reactions", "รีแอ็กชัน"], ["comments", "คอมเมนต์"], ["shares", "แชร์"]];
    var note = s.posts_note === "no_reactions" ? '<p class="muted">ยังไม่มีสิทธิ์อ่านรีแอ็กชันและคอมเมนต์ (pages_read_user_content) กดเชื่อมใหม่ในหน้า admin เพื่อเพิ่ม</p>' : "";
    html += '<div class="card"><h2>โพสต์ล่าสุด</h2>' + note + '<div class="scroll"><table class="table compact"><thead><tr><th>โพสต์</th><th>วันที่</th>' +
      cols.map(function (c) { return '<th class="num">' + c[1] + "</th>"; }).join("") + "</tr></thead><tbody>" +
      (posts.map(function (x) {
        var text = esc((x.text || "(ไม่มีข้อความ)").slice(0, 80));
        return "<tr><td>" + (/^https:\/\//.test(x.url || "") ? '<a href="' + esc(x.url) + '" target="_blank" rel="noopener">' + text + "</a>" : text) + "</td><td>" + esc(String(x.at || "").slice(0, 10)) + "</td>" +
          cols.map(function (c) { return '<td class="num">' + fmt(x[c[0]] || 0) + "</td>"; }).join("") + "</tr>";
      }).join("") || '<tr><td colspan="' + (cols.length + 2) + '" class="muted">ยังไม่มีโพสต์</td></tr>') + "</tbody></table></div></div>";
    el.innerHTML = html;
  }

  function loadSEO() {
    var d = state.days;
    api("seo?days=" + d).then(function (r) {
      loadGoogle(r);
      var by = {};
      r.channels.forEach(function (c) { by[c.channel] = c; });
      var org = by["Organic Search"], ai = by["AI"];
      var share = r.sessions ? (org.sessions + ai.sessions) / r.sessions * 100 : 0;
      $("#seo-kpis").innerHTML = [
        ["การเข้าชมทั้งหมด", fmt(r.sessions), chg(r.sessions, r.previous)],
        ["จาก Search (Google, Bing)", fmt(org.sessions), chg(org.sessions, org.previous)],
        ["จาก AI", fmt(ai.sessions), chg(ai.sessions, ai.previous)],
        ["สัดส่วน Search + AI", share.toFixed(1) + "%", '<span class="muted">ของการเข้าชมทั้งหมด</span>']
      ].map(function (k) {
        return '<div class="kpi"><span class="label">' + k[0] + '</span><span class="value">' + k[1] + "</span>" + k[2] + "</div>";
      }).join("");

      var shown = r.channels.filter(function (c) { return c.sessions > 0 || c.channel === "Organic Search" || c.channel === "AI"; });
      var series = shown.map(function (c) {
        return { color: CH[c.channel].color, values: r.trend.map(function (p) { return p.channels[c.channel] || 0; }) };
      });
      $("#seo-trend").innerHTML = multiLine(series, r.trend.map(function (p) { return p.t; }));
      $("#seo-legend").innerHTML = shown.map(function (c) {
        return '<span><i style="background:' + CH[c.channel].color + '"></i>' + esc(CH[c.channel].th) + "</span>";
      }).join("");

      $("#seo-channels").innerHTML = '<thead><tr><th>ช่องทาง</th><th class="num">ครั้ง</th><th class="num">เทียบก่อน</th><th class="num">ออกทันที</th></tr></thead><tbody>' +
        r.channels.map(function (c) {
          return '<tr><td><span class="chip" style="background:' + CH[c.channel].color + '"></span>' + esc(CH[c.channel].th) + '</td><td class="num">' + fmt(c.sessions) +
            '</td><td class="num">' + chg(c.sessions, c.previous) + '</td><td class="num">' + (c.sessions ? (c.bounce_rate * 100).toFixed(0) + "%" : "–") + "</td></tr>";
        }).join("") + "</tbody>";

      var engines = r.sources.filter(function (s) { return s.channel === "Organic Search" || s.channel === "AI"; })
        .map(function (s) { return { value: s.source + (s.channel === "AI" ? " (AI)" : ""), events: s.sessions }; });
      $("#seo-sources").innerHTML = engines.length ? bars(engines, "events", false) :
        '<p class="muted">ยังไม่มีคนมาจาก Search หรือ AI ในช่วงนี้ ดูเช็กลิสต์ด้านล่าง</p>';

      $("#seo-landing").innerHTML = '<thead><tr><th>หน้า</th><th class="num">เข้าชม</th><th class="num">จาก Search</th><th class="num">จาก AI</th><th class="num">ออกทันที</th><th class="num">เทียบก่อน</th></tr></thead><tbody>' +
        (r.landing.map(function (l) {
          return '<tr><td class="mono">' + esc(l.page) + '</td><td class="num">' + fmt(l.sessions) + '</td><td class="num">' + fmt(l.search) +
            '</td><td class="num">' + fmt(l.ai) + '</td><td class="num">' + (l.bounce_rate * 100).toFixed(0) + '%</td><td class="num">' + chg(l.sessions, l.previous) + "</td></tr>";
        }).join("") || '<tr><td colspan="6" class="muted">ยังไม่มีข้อมูล</td></tr>') + "</tbody>";
    }).catch(function () { loadGoogle(null); });

    api("vitals?days=" + d).then(function (v) {
      var names = { lcp: ["LCP", "โหลดเนื้อหาหลักเสร็จ"], inp: ["INP", "ตอบสนองเมื่อกด"], cls: ["CLS", "หน้าไม่กระตุก"], fcp: ["FCP", "เริ่มเห็นหน้าเว็บ"], ttfb: ["TTFB", "เซิร์ฟเวอร์ตอบกลับ"] };
      var rateTH = { good: "ดี", "needs-improvement": "ควรปรับ", poor: "แย่" };
      var val = function (m, x) { return m === "cls" ? x.toFixed(2) : (x >= 1000 ? (x / 1000).toFixed(2) + " s" : Math.round(x) + " ms"); };
      $("#vitals").innerHTML = (v.overall || []).map(function (x) {
        return '<div class="vital"><span class="label">' + names[x.metric][0] + " · " + names[x.metric][1] + '</span><span class="value">' + val(x.metric, x.p75) +
          '</span><span><span class="rate ' + x.rating + '">' + rateTH[x.rating] + '</span> <span class="muted">' + fmt(x.samples) + " ครั้ง</span></span></div>";
      }).join("") || '<p class="muted">ยังไม่มีข้อมูล ระบบจะเก็บอัตโนมัติเมื่อหน้าเว็บใช้ SDK เวอร์ชันล่าสุด</p>';
      var table = function (groups, label) {
        if (!groups || !groups.length) return '<tbody><tr><td class="muted">ยังไม่มีข้อมูล</td></tr></tbody>';
        var cell = function (g, m) {
          var x = (g.vitals || []).filter(function (y) { return y.metric === m; })[0];
          return x ? '<span class="rate ' + x.rating + '">' + val(m, x.p75) + "</span>" : "–";
        };
        return '<thead><tr><th>' + label + '</th><th class="num">LCP</th><th class="num">INP</th><th class="num">CLS</th></tr></thead><tbody>' +
          groups.map(function (g) {
            var k = label === "อุปกรณ์" ? (DEVICE[g.key] || g.key) : g.key;
            return "<tr><td" + (label === "หน้า" ? ' class="mono"' : "") + ">" + esc(k) + '</td><td class="num">' + cell(g, "lcp") + '</td><td class="num">' + cell(g, "inp") + '</td><td class="num">' + cell(g, "cls") + "</td></tr>";
          }).join("") + "</tbody>";
      };
      $("#vitals-device").innerHTML = table(v.by_device, "อุปกรณ์");
      $("#vitals-page").innerHTML = table(v.by_page, "หน้า");
    }).catch(noop);
  }

  // ---- Security ----------------------------------------------------------------

  var SEV = { critical: ["ร้ายแรงมาก", "sev-c"], high: ["ร้ายแรง", "sev-h"], medium: ["ปานกลาง", "sev-m"], low: ["ต่ำ", "sev-l"] };
  var STAT = {
    open: ["ยังไม่แก้", "st-open"], waiting: ["รอเจ้าของทำ", "st-wait"], partial: ["แก้บางส่วน", "st-part"],
    fixed: ["แก้แล้ว", "st-fixed"], accepted: ["ยอมรับความเสี่ยง", "st-acc"]
  };
  var thMonths = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
  function thDay(d) { var p = String(d || "").split("-"); return p.length === 3 ? Number(p[2]) + " " + thMonths[Number(p[1]) - 1] + " " + p[0] : esc(d); }
  function daysFrom(d) { return Math.round((Date.parse(d + "T00:00:00Z") - Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z")) / 86400000); }
  function safeUrl(u) { return /^https:\/\//.test(String(u || "")) ? esc(u) : ""; }
  function pill(map, k) { var x = map[k] || [k, ""]; return '<span class="pill ' + x[1] + '">' + esc(x[0]) + "</span>"; }

  function loadSecurity() {
    api("security").then(function (r) {
      if (state.tab !== "security") return;
      renderSecurity(r);
    }).catch(function (e) {
      $("#sec-head").innerHTML = '<p class="muted">โหลดผลตรวจไม่สำเร็จ: ' + esc(e.message) + "</p>";
    });
  }

  function renderSecurity(r) {
    var l = r.latest;
    ["#sec-findings-card", "#sec-history-card", "#sec-passed-card"].forEach(function (s) { $(s).classList.add("hidden"); });
    if (!l) {
      $("#sec-when").textContent = "";
      $("#sec-kpis").innerHTML = "";
      $("#sec-head").innerHTML = '<p class="muted">ยังไม่มีผลตรวจ ผู้ดูแลบันทึกผลแต่ละรอบได้ที่ <a href="admin.html#security">หน้าผู้ดูแล</a></p>';
      return;
    }
    var c = l.counts;
    var open = { critical: c.critical.unresolved, high: c.high.unresolved, medium: c.medium.unresolved, low: c.low.unresolved };
    var verdict = open.critical + open.high > 0 ? ["bad", "มีเรื่องร้ายแรงที่ยังไม่แก้ ควรรีบแก้"]
      : open.medium > 0 ? ["warn", "ไม่มีเรื่องร้ายแรง แต่ยังมีเรื่องระดับปานกลางที่ต้องทำต่อ"]
      : ["good", "ไม่มีเรื่องร้ายแรงหรือปานกลางค้างอยู่"];
    var ago = -daysFrom(l.checked_on);
    $("#sec-title").textContent = "ผลตรวจความปลอดภัยล่าสุด" + (l.title ? " · " + l.title : "");
    $("#sec-when").textContent = "ตรวจเมื่อ " + thDay(l.checked_on) + (ago > 0 ? " (" + ago + " วันก่อน)" : ago === 0 ? " (วันนี้)" : "");
    var next = "";
    if (l.next_check) {
      var dn = daysFrom(l.next_check);
      next = '<span>รอบหน้า: <strong>' + thDay(l.next_check) + "</strong>" + (dn > 0 ? " (อีก " + dn + " วัน)" : dn === 0 ? " (วันนี้)" : ' <span class="late">เลยกำหนด ' + (-dn) + " วัน</span>") + "</span>";
    }
    var link = safeUrl(l.report_url);
    $("#sec-head").innerHTML =
      '<ul class="insights"><li class="' + verdict[0] + '"><i></i><span>' + verdict[1] + "</span></li></ul>" +
      (l.summary ? '<p class="sec-summary">' + esc(l.summary) + "</p>" : "") +
      '<div class="sec-meta">' + (l.scope ? "<span>ขอบเขต: " + esc(l.scope) + "</span>" : "") + next +
      (link ? '<a href="' + link + '" target="_blank" rel="noopener noreferrer">เปิดรายงานเต็ม →</a>' : "") + "</div>";

    $("#sec-kpis").innerHTML = ["critical", "high", "medium", "low"].filter(function (s) { return s !== "critical" || c.critical.found; }).map(function (s) {
      var x = c[s];
      var sub = !x.found ? '<span class="delta good">ไม่พบ</span>'
        : x.unresolved ? '<span class="delta bad">ยังค้าง ' + x.unresolved + " ข้อ</span>"
        : '<span class="delta good">จัดการครบแล้ว</span>';
      var fixed = x.found ? '<span class="muted">แก้แล้ว ' + x.fixed + "/" + x.found + "</span>" : "";
      return '<div class="kpi"><span class="label">' + pill(SEV, s) + '</span><span class="value">' + x.found + "</span>" + sub + fixed + "</div>";
    }).join("");

    if (l.findings.length) {
      $("#sec-findings-card").classList.remove("hidden");
      $("#sec-findings").innerHTML = "<thead><tr><th>รหัส</th><th>ระดับ</th><th>เรื่อง</th><th>ส่วนไหน</th><th>สถานะ</th><th>หมายเหตุ</th></tr></thead><tbody>" +
        l.findings.map(function (f) {
          return '<tr><td class="mono">' + esc(f.id) + "</td><td>" + pill(SEV, f.severity) + "</td><td>" + esc(f.title) + "</td><td>" + esc(f.area) +
            "</td><td>" + pill(STAT, f.status) + (f.fixed_on ? '<div class="muted">' + thDay(f.fixed_on) + "</div>" : "") + '</td><td class="muted">' + esc(f.note) + "</td></tr>";
        }).join("") + "</tbody>";
    }
    if (r.history.length) {
      $("#sec-history-card").classList.remove("hidden");
      $("#sec-history").innerHTML = '<thead><tr><th>วันที่</th><th class="num">ร้ายแรง</th><th class="num">ปานกลาง</th><th class="num">ต่ำ</th><th class="num">ยังค้าง</th><th></th></tr></thead><tbody>' +
        r.history.map(function (h) {
          var u = safeUrl(h.report_url);
          return "<tr><td>" + thDay(h.checked_on) + (h.title ? ' <span class="muted">' + esc(h.title) + "</span>" : "") +
            '</td><td class="num">' + (h.counts.critical.found + h.counts.high.found) + '</td><td class="num">' + h.counts.medium.found +
            '</td><td class="num">' + h.counts.low.found + '</td><td class="num">' + (h.unresolved ? '<strong class="late">' + h.unresolved + "</strong>" : "0") +
            "</td><td>" + (u ? '<a href="' + u + '" target="_blank" rel="noopener noreferrer">รายงาน</a>' : "") + "</td></tr>";
        }).join("") + "</tbody>";
    }
    if (l.passed && l.passed.length) {
      $("#sec-passed-card").classList.remove("hidden");
      $("#sec-passed").innerHTML = l.passed.map(function (p) { return "<li>" + esc(p) + "</li>"; }).join("");
    }
  }

  // ---- Funnel ---------------------------------------------------------------

  // Steps are remembered per project. Without saved steps, guess them from
  // this project's own events: custom events with the most users first
  // (a rough funnel order), starting from $pageview when there are few.
  function funnelKey() { return "gstats_funnel_" + (state.config ? state.config.app_id : ""); }

  // guessSteps takes the 4 custom events most users did, then puts them in
  // the order players usually reach them (the server's "order" field).
  function guessSteps(rows) {
    var custom = rows.filter(function (r) { return r.value && r.value.charAt(0) !== "$"; })
      .sort(function (a, b) { return b.users - a.users || b.events - a.events; })
      .slice(0, 4)
      .sort(function (a, b) { return (a.order || 0) - (b.order || 0); })
      .map(function (r) { return r.value; });
    if (custom.length < 3 && rows.some(function (r) { return r.value === "$pageview"; })) custom.unshift("$pageview");
    return custom;
  }

  function loadFunnel() {
    api("events?days=" + state.days).then(function (rows) {
      state.eventRows = rows;
      $("#event-names").innerHTML = rows.map(function (r) {
        return '<button type="button" class="chip-btn" data-ev="' + esc(r.value) + '">' + esc(r.value) + "</button>";
      }).join(" ") || "-";
      var input = $("#funnel-steps");
      if (input.value.trim()) { markChips(); return runFunnel(); }
      var saved = null;
      try { saved = localStorage.getItem(funnelKey()); } catch (e) {}
      var steps = saved ? saved.split(",") : guessSteps(rows);
      input.value = steps.join(",");
      markChips();
      if (steps.length >= 2) runFunnel();
      else $("#funnel").innerHTML = '<p class="muted">ยังมี event ไม่พอสำหรับ funnel ใส่ชื่อ event อย่างน้อย 2 ขั้น หรือรอให้มีผู้เล่นมากขึ้น</p>';
    }).catch(function (e) { $("#funnel").innerHTML = '<p class="muted">' + esc(e.message) + "</p>"; });
  }

  function funnelSteps() {
    return $("#funnel-steps").value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  }

  // markChips highlights the event chips already in the funnel.
  function markChips() {
    var on = funnelSteps();
    $$("#event-names .chip-btn").forEach(function (b) { b.classList.toggle("on", on.indexOf(b.getAttribute("data-ev")) >= 0); });
  }

  function saveFunnel() {
    var steps = $("#funnel-steps").value.split(",").map(function (s) { return s.trim(); }).filter(Boolean).join(",");
    try { localStorage.setItem(funnelKey(), steps); } catch (e) {}
  }

  function runFunnel() {
    var steps = $("#funnel-steps").value;
    var list = funnelSteps();
    if (!list.length) { $("#funnel").innerHTML = '<p class="muted">แตะชื่อ event ด้านบนเพื่อเลือกขั้นแรก</p>'; return; }
    if (list.length === 1) {
      var row = (state.eventRows || []).filter(function (r) { return r.value === list[0]; })[0];
      $("#funnel").innerHTML = '<p><strong>' + fmt(row ? row.users : 0) + "</strong> คนทำ " + esc(list[0]) +
        ' ในช่วงนี้</p><p class="muted">funnel ต้องมีอย่างน้อย 2 ขั้น แตะ event อื่นด้านบนเพื่อดูว่ามีกี่คนทำต่อถึงขั้นถัดไป</p>';
      return;
    }
    var win = $("#funnel-window").value;
    $("#funnel").innerHTML = '<p class="muted">กำลังคำนวณ…</p>';
    api("funnel?days=" + state.days + "&window=" + win + "&steps=" + encodeURIComponent(steps)).then(function (res) {
      var first = res[0].users || 1;
      var last = res[res.length - 1].users;
      $("#funnel").innerHTML = '<p>ทำครบทุกขั้น <strong>' + (last / first * 100).toFixed(1) + "%</strong> ของคนที่เริ่มขั้นแรก</p>" +
        res.map(function (s, i) {
          var next = res[i + 1];
          return '<div class="step"><div class="head"><span><strong>' + (i + 1) + ".</strong> " + esc(s.event) +
            "</span><span><strong>" + fmt(s.users) + '</strong> คน <span class="muted">(' + (s.users / first * 100).toFixed(1) +
            '%)</span></span></div><div class="track"><div class="fill" style="opacity:' + (1 - i * 0.12) + ";width:" +
            (s.users / first * 100).toFixed(1) + '%"></div></div>' +
            (next ? '<span class="drop">หลุดก่อนขั้นถัดไป ' + fmt(s.users - next.users) + " คน (" +
              (s.users ? ((1 - next.users / s.users) * 100).toFixed(0) : 0) + "%)</span>" : "") + "</div>";
        }).join("");
    }).catch(function (e) { $("#funnel").innerHTML = '<p class="muted">' + esc(e.message) + "</p>"; });
  }

  // ---- Retention ------------------------------------------------------------

  function loadRetention() {
    api("retention?weeks=8").then(function (rows) {
      var cols = 8;
      var html = '<div class="ret" style="grid-template-columns:110px 70px repeat(' + cols + ',minmax(0,1fr))">' +
        '<span class="h l">เริ่มสัปดาห์</span><span class="h l">ผู้ใช้</span>';
      for (var i = 0; i < cols; i++) html += '<span class="h">W' + i + "</span>";
      rows.forEach(function (r) {
        html += "<span>" + esc(r.week) + '</span><span class="muted">' + fmt(r.size) + "</span>";
        for (var i = 0; i < cols; i++) {
          if (i < r.users.length && r.size) {
            var pct = r.users[i] / r.size * 100;
            var a = pct / 100 * 0.9 + 0.06;
            html += '<span class="c" style="background:rgba(29,78,216,' + a.toFixed(2) + ");color:" + (a > 0.45 ? "#fff" : "#111827") + '">' + pct.toFixed(0) + "%</span>";
          } else {
            html += "<span></span>";
          }
        }
      });
      $("#retention").innerHTML = html + "</div>";
    }).catch(noop);
  }

  // ---- Live -----------------------------------------------------------------

  function loadLive() {
    api("live?limit=40").then(function (res) {
      $("#active").textContent = fmt(res.active_now);
      $("#live tbody").innerHTML = (res.events || []).map(function (e) {
        var cls = e.event === "purchase" ? "badge p" : (e.event === "add_to_cart" ? "badge c" : "badge");
        var t = new Date(e.timestamp).toLocaleTimeString("th-TH", { hour12: false });
        return "<tr><td>" + t + '</td><td><span class="' + cls + '">' + esc(e.event) + '</span></td><td class="mono">' +
          esc(e.distinct_id) + '</td><td class="mono">' + esc(e.pathname) + "</td><td>" + esc(e.country) + "</td><td>" + esc(e.device) + "</td></tr>";
      }).join("") || '<tr><td colspan="6" class="muted">ยังไม่มี event ใน 24 ชั่วโมงล่าสุด</td></tr>';
    }).catch(noop);
  }

  // ---- Setup ----------------------------------------------------------------

  function loadSetup() {
    var c = state.config;
    if (!c) return;
    var origin = location.origin;
    $("#snippet").textContent =
      '<script src="' + origin + '/sdk/analytics.js"></script>\n<script>\n  gstats.init({ key: "' + c.write_key + '", host: "' + c.collector_url + '" });\n' +
      '  // gstats.capture("add_to_cart", { sku: "SNK-X", price: 2490 });\n  // gstats.identify("user_123");\n</script>';
    $("#curl").textContent =
      "curl -X POST " + c.collector_url + "/e \\\n  -H 'Content-Type: application/json' -H 'X-Api-Key: " + c.write_key + "' \\\n" +
      "  -d '[{\"event\":\"level_complete\",\"distinct_id\":\"player_1\",\"properties\":{\"level_id\":\"w1_s3\",\"stars\":3}}]'";
  }

  function sendTest(name) {
    var c = state.config;
    var props = { $current_url: location.origin + "/demo", $lib: "dashboard-test" };
    if (name === "level_complete") { props.level_id = "w1_s3"; props.stars = 3; }
    if (name === "add_to_cart") { props.sku = "SNK-X"; props.price = 2490; }
    fetch(c.collector_url + "/e", {
      method: "POST", headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ api_key: c.write_key, batch: [{ event: name, distinct_id: "dashboard_tester", properties: props }] })
    }).then(function (r) {
      $("#test-result").textContent = r.status === 204 ? "ส่งแล้ว (204) ดูได้ที่แท็บ เหตุการณ์สด" : "ตอบกลับ " + r.status;
    }).catch(function (e) { $("#test-result").textContent = "ส่งไม่สำเร็จ: " + e.message; });
  }

  // ---- Wiring ---------------------------------------------------------------

  function noop() {}

  function render() {
    $$(".tabs button").forEach(function (b) { b.classList.toggle("on", b.dataset.tab === state.tab); });
    $$(".seg button[data-days]").forEach(function (b) { b.classList.toggle("on", Number(b.dataset.days) === state.days); });
    $$(".seg button[data-aud]").forEach(function (b) { b.classList.toggle("on", b.dataset.aud === state.aud); });
    $$(".seg button[data-geo]").forEach(function (b) { b.classList.toggle("on", b.dataset.geo === state.geo); });
    $$(".tab").forEach(function (t) { t.classList.toggle("hidden", t.id !== "tab-" + state.tab); });
    clearInterval(state.liveTimer);
    if (state.tab === "overview") { loadOverview(); loadInsights(); }
    if (state.tab === "seo") loadSEO();
    if (state.tab === "security") loadSecurity();
    if (state.tab === "youtube") loadYouTube();
    if (state.tab === "social") loadSocial();
    if (state.tab === "funnel") loadFunnel();
    if (state.tab === "retention") loadRetention();
    if (state.tab === "live") {
      loadLive();
      // Poll only while the page is on screen: a forgotten background tab should not keep reading the database.
      state.liveTimer = setInterval(function () { if (!document.hidden) loadLive(); }, 5000);
    }
    if (state.tab === "setup") loadSetup();
  }

  function start(key) {
    state.key = key;
    api("config").then(function (c) {
      state.config = c;
      try { localStorage.setItem("pulse_read_key", key); } catch (e) {}
      $("#login").classList.add("hidden");
      $("#project").textContent = (c.name || "app_id " + c.app_id) + " · " + c.timezone;
      if (c.name) document.title = c.name + " · gstats";
      render();
    }).catch(noop);
  }

  $$(".tabs button").forEach(function (b) { b.addEventListener("click", function () { state.tab = b.dataset.tab; render(); }); });
  $$(".seg button[data-days]").forEach(function (b) { b.addEventListener("click", function () { state.days = Number(b.dataset.days); render(); }); });
  $$("#src-by button").forEach(function (b) { b.addEventListener("click", function () { state.srcBy = b.dataset.by; loadSources(); }); });
  $$(".seg button[data-aud]").forEach(function (b) {
    b.addEventListener("click", function () {
      state.aud = b.dataset.aud;
      try { localStorage.setItem("gstats_aud", state.aud); } catch (e) {}
      render();
    });
  });
  $$(".seg button[data-geo]").forEach(function (b) {
    b.addEventListener("click", function () {
      state.geo = b.dataset.geo;
      try { localStorage.setItem("gstats_geo", state.geo); } catch (e) {}
      render();
    });
  });
  $$("[data-test]").forEach(function (b) { b.addEventListener("click", function () { sendTest(b.dataset.test); }); });
  $("#funnel-form").addEventListener("submit", function (e) { e.preventDefault(); saveFunnel(); runFunnel(); });
  $("#event-names").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-ev]");
    if (!b) return;
    var input = $("#funnel-steps");
    var ev = b.getAttribute("data-ev");
    var list = funnelSteps();
    if (list.indexOf(ev) >= 0) list = list.filter(function (s) { return s !== ev; });
    else list.push(ev);
    input.value = list.slice(-8).join(",");
    markChips();
    saveFunnel();
    runFunnel();
  });
  $("#funnel-steps").addEventListener("input", markChips);
  $("#login-form").addEventListener("submit", function (e) { e.preventDefault(); start($("#key").value.trim()); });

  var params = new URLSearchParams(location.search);
  var saved = params.get("key");
  if (!saved) { try { saved = localStorage.getItem("pulse_read_key"); } catch (e) {} }
  if (saved) start(saved); else showLogin();
})();
