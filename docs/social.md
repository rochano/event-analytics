# เชื่อม Facebook Page และ Threads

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
