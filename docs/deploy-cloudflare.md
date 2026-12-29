# ติดตั้งฟรีบน Cloudflare (Pages + D1)

เวอร์ชันเบาของ gstats ที่รันบน Cloudflare ทั้งหมด ไม่ต้องมีเซิร์ฟเวอร์ ไม่ต้องใส่บัตร และตั้งค่าผ่านหน้าเว็บได้ทั้งหมด
Dashboard และ SDK เป็นตัวเดียวกับเวอร์ชันเต็ม ใช้ API เหมือนกัน ถ้าวันหนึ่งย้ายไปเวอร์ชันเต็ม (Go + ClickHouse) แค่เปลี่ยน `host` ใน SDK

> A serverless edition: Cloudflare Pages Functions for `/e` and `/api/*`, D1 (SQLite) for storage. Same wire format and API as the Go services. Code: [`cloudflare/`](../cloudflare).

## เหมาะกับใคร

| | Cloudflare (ไฟล์นี้) | เวอร์ชันเต็มบน VM ([deploy-free-vm.md](deploy-free-vm.md)) |
|---|---|---|
| ค่าใช้จ่าย | ฟรี | ฟรี (Oracle Always Free) ถ้าหาเครื่องได้ |
| รับ event ได้ | ประมาณ 50,000 event ต่อวัน | หลักล้านต่อวัน |
| ดูรายงาน | ประมาณ 5 ล้านแถวที่อ่านต่อวัน (พอสำหรับเปิด dashboard หลายสิบครั้งต่อวันที่ข้อมูลหลักแสน) | ไม่จำกัด |
| ตั้งค่า | หน้าเว็บอย่างเดียว | SSH + สคริปต์ |

ถ้าเกินโควตาฟรีในวันนั้น event ใหม่จะถูกปฏิเสธจนถึงเที่ยงคืน UTC (SDK จะลองส่งซ้ำให้ระยะหนึ่ง) ไม่มีการเก็บเงินเพิ่มเอง

## ขั้นตอน (ประมาณ 10 นาที)

### 1. สร้างฐานข้อมูล D1
1. เข้า [dash.cloudflare.com](https://dash.cloudflare.com) แล้วไปที่ **Storage & Databases > D1 SQL Database**
2. กด **Create** ตั้งชื่อ `analytics` แล้วกด **Create**
   ไม่ต้องสร้างตาราง ระบบสร้างให้เองตอนมี event แรก

### 2. สร้างโปรเจกต์ Pages จาก GitHub
1. ไปที่ **Workers & Pages > Create > Pages > Connect to Git**
2. เลือก repo `event-analytics` (ถ้ายังไม่เห็น กด **Add account** ให้ Cloudflare เข้าถึง repo นี้)
3. ตั้งค่า build:
   - **Project name:** เช่น `gstats` (จะได้ที่อยู่ `https://gstats.pages.dev`)
   - **Production branch:** `main`
   - **Framework preset:** None
   - **Build command:** `node build.mjs`
   - **Build output directory:** `public`
   - **Root directory (advanced):** `cloudflare`
4. กด **Save and Deploy** รอบแรกจะขึ้นว่าใช้งานไม่ได้ เพราะยังไม่ผูกฐานข้อมูล ไม่เป็นไร ทำข้อ 3 ต่อ

### 3. ผูกฐานข้อมูลและตั้ง key
เข้าโปรเจกต์ `gstats` > **Settings**

1. **Bindings > Add > D1 database**
   - Variable name: `DB` (ตัวพิมพ์ใหญ่)
   - D1 database: `analytics`
2. **Variables and Secrets > Add** สองตัว:
   - `PROJECTS` (เลือกชนิด **Secret**) ค่าแบบนี้ บรรทัดเดียว:
     ```
     1|pk_ใส่อักษรสุ่ม|rk_ใส่อักษรสุ่มอีกชุด|https://เว็บเกม.com,https://*.pages.dev|||90|ชื่อเกม
     ```
     ช่องคั่นด้วย `|` ตามลำดับ: เลขโปรเจกต์, write key (ใส่ในเกม เปิดเผยได้), read key (ใช้เปิด dashboard เก็บเป็นความลับ), เว็บที่อนุญาตให้ส่ง event (คั่นด้วย `,` ใช้ `*` = ทุกเว็บ), ว่าง, ว่าง, จำนวนวันที่เก็บข้อมูล, ชื่อที่จะแสดงบนหัว dashboard (มีเว้นวรรคได้)
     มีหลายเกมให้คั่นด้วย `;` เช่น `1|pk_a|rk_a|https://a.com|||90|เกม A;2|pk_b|rk_b|https://b.com|||90|เกม B`
     อักษรสุ่ม: ใช้ตัวอักษรและตัวเลขยาวอย่างน้อย 24 ตัว (เช่นสุ่มจากตัวจัดการรหัสผ่าน)
   - `TZ_OFFSET_MINUTES` = `420` (เวลาไทย UTC+7)
3. ไปแท็บ **Deployments** กด **...** ที่รายการล่าสุด > **Retry deployment** เพื่อให้ค่าใหม่มีผล

### 4. เปิด dashboard
เช็กก่อนว่าตั้งค่าครบ: เปิด `https://gstats.pages.dev/healthz` ต้องเห็น `database DB: connected` และ `projects: #1, #2` (หน้านี้ไม่แสดง key)

เปิด `https://gstats.pages.dev/?key=<read key>` (หรือเปิด `https://gstats.pages.dev` แล้วกรอก read key)
ลองแท็บ **ติดตั้ง** > ส่ง event ทดสอบ แล้วดูแท็บ **เหตุการณ์สด**

### 5. ใส่โค้ดในเว็บหรือเกม
```html
<script src="https://gstats.pages.dev/sdk/analytics.js"></script>
<script>
  gstats.init({ key: "pk_...", host: "https://gstats.pages.dev" });
  // gstats.capture("stage_clear", { stage: 3 });
</script>
```
รายละเอียดการส่ง event และชื่อ event ที่แนะนำสำหรับเกม ดู [INTEGRATION.md](INTEGRATION.md)

## เพิ่มโปรเจกต์และเปิดให้ลูกค้าสมัครเอง

ไม่ต้องแก้ PROJECTS ทุกครั้งที่มีเกมใหม่ ตั้งค่าเพิ่มใน **Settings > Variables and Secrets** (แล้ว Retry deployment):

| ตัวแปร | ชนิด | ใช้ทำอะไร |
|---|---|---|
| `ADMIN_KEY` | Secret | รหัสผู้ดูแล ยาวอย่างน้อย 24 ตัว ใช้เข้า `/admin.html` |
| `FREE_QUOTA` | Text | event ต่อเดือนของบัญชีใหม่ (ค่าเริ่มต้น `10000`) |
| `SIGNUP` | Text | ใส่ `off` เพื่อปิดรับสมัครชั่วคราว |
| `GOOGLE_SERVICE_ACCOUNT` | Secret | JSON key ของ Google service account สำหรับดึง Search Console และ GA4 เข้าแท็บ SEO ดู [google-search-console.md](google-search-console.md) |
| `GOOGLE_OAUTH_CLIENT_ID` | Secret | OAuth client (Web application) สำหรับเชื่อมช่อง YouTube ดู [youtube.md](youtube.md) |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Secret | client secret ของ OAuth client ด้านบน |
| `META_APP_ID` | Secret | App ID ของแอป Meta สำหรับเชื่อม Facebook Page ดู [social.md](social.md) |
| `META_APP_SECRET` | Secret | App secret ของแอป Meta |
| `META_CONFIG_ID` | Variable | Configuration ID ของ Facebook Login for Business (ถ้าแอปใช้ Login for Business) |
| `THREADS_APP_ID` | Secret | Threads app ID (อยู่ในแอป Meta เดียวกัน แต่เป็นคนละเลข) |
| `THREADS_APP_SECRET` | Secret | Threads app secret |
| `META_IG_CONFIG_ID` | Variable | (ไม่บังคับ) configuration ID แยกสำหรับ Instagram ถ้าไม่ใส่จะใช้ `META_CONFIG_ID` ซึ่งต้องมีสิทธิ์ instagram_basic และ instagram_manage_insights |
| `TIKTOK_CLIENT_KEY` | Secret | Client key ของแอปใน TikTok for Developers (ดู [social.md](social.md)) |
| `TIKTOK_CLIENT_SECRET` | Secret | Client secret ของแอป TikTok |
| `CF_API_TOKEN` | Secret | (ไม่บังคับ) API token ของ Cloudflare สิทธิ์ **Account Analytics: Read** อย่างเดียว ให้การ์ด "โควตาฟรีที่ใช้ไป" อ่านจำนวนแถวที่ D1 อ่าน/เขียนจริง |
| `CF_ACCOUNT_ID` | Variable | (ไม่บังคับ) Account ID ของ Cloudflare คู่กับ `CF_API_TOKEN` |
| `FIREBASE_PROJECTS` | Variable | (ไม่บังคับ) `app_id:firebase-project-id,...` ให้การ์ดโควตาอ่าน Firestore/Realtime Database ของเกมนั้น (service account ใน `GOOGLE_SERVICE_ACCOUNT` ต้องมีบทบาท Monitoring Viewer ในโปรเจกต์ Firebase) |

- **`/account.html`** ลูกค้าสมัครด้วยอีเมลและรหัสผ่าน สร้างโปรเจกต์ (สูงสุด 10) ได้ key และโค้ดพร้อมใช้ เห็นเฉพาะโปรเจกต์ของตัวเอง และดูว่าใช้ event ไปเท่าไรในเดือนนี้
- **`/admin.html`** ผู้ดูแลเห็นทุกโปรเจกต์ เพิ่มโปรเจกต์ที่ไม่มีโควตา (สำหรับเกมของคุณเอง) และเปลี่ยนโควตาของลูกค้าแต่ละคน เช่นหลังลูกค้าจ่ายเงิน
- เมื่อบัญชีใช้ครบโควตา event ใหม่จะถูกปฏิเสธ (HTTP 402) จนถึงต้นเดือนถัดไป หรือจนผู้ดูแลเพิ่มโควตา โปรเจกต์ใน PROJECTS และที่ผู้ดูแลเพิ่มไม่มีโควตา
- โปรเจกต์ใหม่ใช้งานได้ภายในประมาณ 30 วินาที
- ยังไม่มี: ยืนยันอีเมล, ลืมรหัสผ่าน, ตัดเงินอัตโนมัติ (ผู้ดูแลเพิ่มโควตาเองหลังรับเงิน)

## อัปเดต
ทุกครั้งที่ merge เข้า `main` Cloudflare จะ build และ deploy ใหม่ให้เอง

## ต่างจากเวอร์ชันเต็มอย่างไร
- นับผู้ใช้ตาม `distinct_id` อย่างเดียว ยังไม่รวมตัวตนหลัง `identify()` (คนเดียวกันก่อนและหลัง login จะนับเป็นสองคน)
- ไม่มี rate limit ต่อโปรเจกต์ และไม่กรอง event ซ้ำ (ถ้า SDK ส่งซ้ำตอนเน็ตหลุดอาจนับเกินเล็กน้อย)
- event ที่ผิดรูปแบบถูกทิ้งเงียบๆ ไม่มีคิว dead-letter
- ข้อมูลเก่ากว่าจำนวนวันที่ตั้งไว้จะถูกลบเป็นระยะ
- รายงานถูก cache สั้นๆ (3 วินาทีถึง 10 นาทีแล้วแต่หน้า) เพื่อประหยัดโควตาการอ่าน

## พัฒนาในเครื่อง
```sh
cd cloudflare
npm test          # unit + end-to-end tests (Node 22+, uses node:sqlite as a fake D1)
npm run dev       # wrangler pages dev with a local D1, read key rk_dev
```
