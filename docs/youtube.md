# เชื่อมช่อง YouTube เข้า gstats

แท็บ **YouTube** ใน dashboard แสดงยอดวิว เวลาดู ผู้ติดตาม ไลก์/คอมเมนต์/แชร์ คนดูมาจากไหน และวิดีโอยอดนิยม
ข้อมูลมาจาก YouTube Data API และ YouTube Analytics API (ฟรี) ดึงเก็บใน D1 วันละหลายรอบ

YouTube ไม่ให้ service account อ่านช่อง จึงต้องให้เจ้าของช่องล็อกอิน Google อนุญาตหนึ่งครั้ง (OAuth)
gstats เก็บ refresh token แบบเข้ารหัส (AES-GCM ด้วยกุญแจจาก client secret) และขอสิทธิ์อ่านอย่างเดียว

## ตั้งค่าครั้งเดียว (ผู้ดูแลระบบ)

ใช้โปรเจกต์ Google Cloud เดียวกับ service account ของ Search Console ก็ได้

1. **เปิด API:** APIs & Services > Library เปิด **YouTube Data API v3** และ **YouTube Analytics API**
2. **OAuth consent screen (Google Auth Platform):**
   - User type: **External**
   - ใส่ชื่อแอป (เช่น gstats) และอีเมลติดต่อ
   - Data access: เพิ่ม scope `youtube.readonly` และ `yt-analytics.readonly`
   - Audience: กด **Publish app** เป็น In production
     (ถ้าค้างไว้เป็น Testing สิทธิ์จะหมดอายุทุก 7 วัน) แอปที่ยังไม่ผ่านการตรวจจะขึ้นคำเตือน "Google hasn't verified this app"
     ตอนล็อกอิน ให้กด Advanced > Go to gstats ได้ เพราะเป็นแอปของเราเอง
3. **สร้าง OAuth client:** Clients > Create client > **Web application**
   - Authorized redirect URI: `https://<ชื่อโปรเจกต์>.pages.dev/api/youtube/callback`
     (ที่อยู่ที่ถูกต้องแสดงในหน้า admin)
4. **ใส่ใน Cloudflare:** Workers & Pages > โปรเจกต์ > Settings > Variables and Secrets เพิ่มแบบ Secret
   - `GOOGLE_OAUTH_CLIENT_ID`
   - `GOOGLE_OAUTH_CLIENT_SECRET`
   แล้ว Deployments > Retry deployment เช็กที่ `/healthz` ว่าขึ้น `youtube: on`

## เชื่อมช่อง

1. เปิด `/admin.html` ส่วน **เชื่อมช่อง YouTube** กด **เชื่อมช่อง** ที่โปรเจกต์ที่ต้องการ
2. ล็อกอินด้วยบัญชี Google ที่เป็นเจ้าของช่อง (ถ้ามีหลายช่อง เลือกช่องที่ต้องการ) แล้วกดอนุญาต
3. กลับมาหน้า admin จะขึ้น "เชื่อมช่อง ... สำเร็จ" และดึงข้อมูลย้อนหลัง 180 วันทันที

## หมายเหตุ

- YouTube Analytics ช้ากว่าจริง 2-3 วัน กราฟจึงจบที่วันล่าสุดที่ YouTube มีข้อมูล
- ถ้าขึ้น "สิทธิ์หมดอายุหรือถูกยกเลิก" ให้กด **เชื่อมช่องใหม่**
- **ยกเลิกการเชื่อม** จะคืนสิทธิ์ให้เจ้าของช่องและลบข้อมูล YouTube ของโปรเจกต์นั้น
