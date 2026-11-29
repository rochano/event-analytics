# เชื่อม Facebook Page, Threads, Instagram และ TikTok

gstats ดึงตัวเลขของเพจ Facebook และบัญชี Threads มาแสดงในแท็บ **Social** ของ dashboard
(แทน Supermetrics) โดยเจ้าของบัญชีล็อกอินอนุญาตครั้งเดียว สิทธิ์เป็นแบบอ่านอย่างเดียว token เก็บเข้ารหัสใน D1

ข้อมูลที่ได้

| | Facebook Page | Threads |
|---|---|---|
| ผู้ติดตาม | จำนวนปัจจุบัน + ติดตาม/เลิกติดตามรายวัน | จำนวนปัจจุบัน |
| รายวัน | ยอดการเห็น, คนที่เห็น, การมีส่วนร่วม, วิววิดีโอ, เข้าชมเพจ | ยอดวิว |
| ช่วงเวลา | | ไลก์, ตอบกลับ, รีโพสต์, อ้างอิง (7/28/90 วัน) |
| โพสต์ล่าสุด 10 โพสต์ | รีแอ็กชัน, คอมเมนต์, แชร์ | วิว, ไลก์, ตอบ, รีโพสต์, อ้างอิง |

ข้อจำกัดของ Meta

- เพจต้องมีผู้ติดตามอย่างน้อย 100 คน Facebook ถึงจะส่งตัวเลขรายวัน (ตัวเลขโพสต์ยังใช้ได้)
- ตัวเลขรายวันช้ากว่าจริงประมาณ 1 วัน
- Meta เลิกใช้ metric บางตัวเป็นระยะ ตัวที่ถูกเลิกจะถูกข้ามไปเองโดยไม่ทำให้การดึงล้ม
- token ของ Threads มีอายุ 60 วัน gstats ต่ออายุให้เองทุกครั้งที่ดึง (ถ้าไม่มีใครเปิดแท็บ Social เกิน 60 วันต้องเชื่อมใหม่)

## 1. สร้างแอปใน Meta for Developers

1. ไปที่ https://developers.facebook.com/apps แล้วกด **Create app**
2. ตั้งชื่อ `gstats` ใส่อีเมลติดต่อ
3. Use cases เลือก **Manage everything on your Page** และ **Access the Threads API**
4. ไม่ต้องผูก Business portfolio ก็ได้ แล้วกดสร้าง

## 2. ตั้งค่า Facebook Login

1. ใน use case ของเพจ เพิ่มสิทธิ์ `pages_show_list`, `pages_read_engagement`, `read_insights`
2. ไปที่ **Facebook Login for Business** (หรือ Facebook Login) > **Settings**
3. ใส่ **Valid OAuth Redirect URIs**: `https://<โดเมน gstats>/api/social/facebook/callback`
4. **App settings > Basic**: ใส่ Privacy Policy URL `https://<โดเมน gstats>/privacy.html`,
   User data deletion URL `https://<โดเมน gstats>/privacy.html#delete` และ App domain
5. ถ้าเมนูเขียนว่า **Facebook Login for Business** ไปที่ **Configurations > Create configuration**
   ตั้งชื่อ เลือก General > User access token > ติ๊ก `pages_show_list`, `pages_read_engagement`, `read_insights` แล้ว Create
   คัดลอก **Configuration ID** (Login for Business ไม่สนใจ scope ต้องใช้ configuration แทน)
6. คัดลอก **App ID** และ **App secret**

## 3. ตั้งค่า Threads

1. ใน use case **Access the Threads API** เพิ่มสิทธิ์ `threads_basic`, `threads_manage_insights`
2. ใน **Settings** ของ Threads ใส่ Redirect callback URL: `https://<โดเมน gstats>/api/social/threads/callback`
   (Uninstall และ Delete callback ใส่ `https://<โดเมน gstats>/privacy.html` ได้)
3. เพิ่มบัญชี Threads ของตัวเองเป็น **Threads Tester** ใน App roles แล้วไปกดยอมรับในแอป Threads
   (การตั้งค่า > บัญชี > เว็บไซต์และแอป > คำเชิญ)
4. คัดลอก **Threads app ID** และ **Threads app secret** (คนละเลขกับ App ID ของ Facebook)

แอปที่ยังอยู่ในโหมด Development ใช้ได้กับบัญชีที่มีบทบาทในแอป (admin/developer/tester) ซึ่งพอสำหรับใช้กับเพจและบัญชีของตัวเอง
ถ้าจะให้ลูกค้าคนอื่นเชื่อมด้วย ต้องส่ง App Review ให้ Meta อนุมัติสิทธิ์ก่อน

## 4. ใส่ secret ใน Cloudflare

Cloudflare > Workers & Pages > โปรเจกต์ gstats > Settings > Variables and Secrets เพิ่ม 4 ตัว (แบบ Secret)

- `META_APP_ID`, `META_APP_SECRET`
- `THREADS_APP_ID`, `THREADS_APP_SECRET`
- `META_CONFIG_ID` (ถ้าทำข้อ 2.5) ใส่เป็น Text ธรรมดาได้ ไม่ใช่ความลับ

แล้ว deploy ใหม่ ตรวจที่ `/healthz` ต้องเห็น `facebook: on` และ `threads: on`

## 5. เชื่อมบัญชี

เปิด `/admin.html` > การ์ด **เชื่อม Facebook Page และ Threads** > กด **เชื่อม** ของโปรเจกต์ที่ต้องการ
แล้วล็อกอินและอนุญาตทุกข้อ (Facebook จะให้เลือกเพจ ให้เลือกเพจที่ต้องการ)
ถ้าบัญชีดูแลหลายเพจ เลือกเพจจากช่องเลือกในการ์ดได้ภายหลัง

กด **ยกเลิกการเชื่อม** เพื่อลบ token และข้อมูลที่ดึงมาของบัญชีนั้น

## Instagram

ต้องเป็นบัญชี Instagram แบบมืออาชีพ (Creator หรือ ธุรกิจ) ที่ **ผูกกับเพจ Facebook** แล้ว
แอป Meta ที่สร้างใหม่ใช้ Instagram Login แยกไม่ได้แล้ว Meta ให้ใช้ Facebook Login for Business แทน จึงใช้แอปและ secret เดิมของ Facebook

1. แอป Meta เดิม > **Use cases** > **Add use cases** > **Manage messaging & content on Instagram** (ระบบจะให้ผูกแอปกับ business portfolio)
2. ใน use case นั้น > Permissions and features > **Add** `instagram_basic` และ `instagram_manage_insights`
3. Facebook Login for Business > **Configurations** > แก้ configuration เดิม > Permissions > เพิ่ม `instagram_basic` และ `instagram_manage_insights`
4. Facebook Login for Business > **Settings** > Valid OAuth Redirect URIs เพิ่ม `https://<โดเมน>/api/social/instagram/callback`
5. หน้า admin > **Instagram: เชื่อม** แล้วเลือกเพจและบัญชี IG ที่ผูกกัน

ใช้ token ของเพจซึ่งไม่หมดอายุ

## TikTok

TikTok ให้แค่ยอดรวม (ผู้ติดตาม ไลก์รวม จำนวนวิดีโอ ยอดวิวของแต่ละวิดีโอ) gstats จึงจดยอดรวมวันละครั้ง
แล้วคำนวณ "เพิ่มขึ้นต่อวัน" จากส่วนต่าง กราฟเริ่มมีตัวเลขตั้งแต่วันที่สองหลังเชื่อม

1. เข้า [TikTok for Developers](https://developers.tiktok.com/apps) > **Connect an app** > Individual > ตั้งชื่อ `gstats`
2. เปิดแท็บ **Sandbox** > **Create Sandbox** (ใช้กับบัญชีตัวเองได้โดยไม่ต้องส่งรีวิว)
3. กรอก App icon, Category, Description, Terms `https://<โดเมน>/terms.html`, Privacy `https://<โดเมน>/privacy.html`, Platform **Web** และ URL เว็บ
4. **Add products** > **Login Kit** > Redirect URI (Web): `https://<โดเมน>/api/social/tiktok/callback`
5. **Add scopes**: `user.info.profile`, `user.info.stats`, `video.list` (`user.info.basic` มากับ Login Kit)
6. **Sandbox settings > Target users > Add account** แล้วล็อกอินบัญชี TikTok ที่จะเชื่อม
7. กด **Apply changes** แล้วคัดลอก Client key และ Client secret ใส่ Cloudflare เป็น `TIKTOK_CLIENT_KEY` และ `TIKTOK_CLIENT_SECRET` แล้ว deploy ใหม่ (`/healthz` ต้องเห็น `tiktok: on`)
8. หน้า admin > การ์ดเชื่อมโซเชียล > **TikTok: เชื่อม**

access token ของ TikTok อยู่ได้ 24 ชั่วโมง gstats ต่ออายุเองทุกครั้งที่ดึง refresh token อยู่ได้ 1 ปีและต่ออายุทุกครั้งที่ใช้

## ดึงข้อมูลอัตโนมัติทุกวัน (ฟรี)

`.github/workflows/gstats-cron.yml` เรียก `POST /api/cron` ทุกวันเวลา 06:00 (เวลาไทย) ผ่าน GitHub Actions
แต่ละครั้งดึงหนึ่งแหล่งที่ถึงเวลา (Search Console, GA4, YouTube, Facebook, Threads, TikTok) แล้วเรียกซ้ำจนครบ
ไม่ต้องใช้ key เพราะดึงได้ไม่เกินทุก 6 ชั่วโมงอยู่แล้ว ถ้าย้ายโดเมน แก้ `GSTATS_URL` ใน workflow
กดรันเองได้ที่แท็บ Actions > gstats daily sync > Run workflow
