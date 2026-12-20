# แท็บ ความปลอดภัย (Security)

แสดงผลตรวจความปลอดภัยรอบล่าสุดของแต่ละโปรเจกต์: วันที่ตรวจ, จำนวนข้อที่พบแยกตามความรุนแรง, สถานะแก้ไข, รอบหน้า, ลิงก์รายงานเต็ม และประวัติทุกรอบ (Cloudflare edition)

gstats ไม่ได้ตรวจเอง คนที่ตรวจ (หรืองานตรวจตามรอบ) บันทึกผลทีละรอบด้วยรหัสผู้ดูแล:

- หน้า `admin.html#security`: เลือกโปรเจกต์ วาง JSON แล้วกดบันทึก
- หรือ API: `PUT /api/admin/security/{app_id}` พร้อม header `X-Admin-Key`

```sh
curl -X PUT "https://gstats.pages.dev/api/admin/security/2" \
  -H "X-Admin-Key: $ADMIN_KEY" -H "Content-Type: application/json" \
  --data @round.json
```

รอบที่ `checked_on` ซ้ำกับรอบเดิมจะเขียนทับรอบนั้น ใช้แก้สถานะเมื่อแก้ข้อไหนเสร็จ
ลบรอบ: `DELETE /api/admin/security/{app_id}/{YYYY-MM-DD}`
อ่าน (read key): `GET /api/security` ได้ `{ latest, history }`

## รูปแบบ JSON

```json
{
  "checked_on": "2026-12-20",
  "title": "รอบที่ 1",
  "scope": "เว็บเกม, ฐานข้อมูล, Apps Script",
  "summary": "สรุปสั้น 1-2 ประโยค",
  "report_url": "https://...",
  "next_check": "2027-01-01",
  "findings": [
    { "id": "M1", "severity": "medium", "title": "โกงคะแนนด้วยสคริปต์", "area": "Firestore",
      "status": "partial", "note": "จำกัด 40 เกม/วันแล้ว รอเปิด App Check", "fixed_on": "" }
  ],
  "passed": ["ข้อมูลส่วนตัวอ่านไม่ได้จากภายนอก"]
}
```

| ช่อง | ค่า |
| --- | --- |
| `severity` | `critical`, `high`, `medium`, `low` |
| `status` | `open` ยังไม่แก้, `waiting` รอเจ้าของทำ, `partial` แก้บางส่วน, `fixed` แก้แล้ว, `accepted` ยอมรับความเสี่ยง |
| `report_url` | ต้องเป็น https |
| `fixed_on`, `next_check` | `YYYY-MM-DD` หรือเว้นว่าง |

`open`, `waiting`, `partial` นับเป็น "ยังค้าง" ข้อความทุกช่องแสดงแบบ escape (ไม่รับ HTML) อย่าใส่ขั้นตอนโจมตีละเอียดในหัวข้อหรือหมายเหตุ เพราะใครที่มี read key ก็เห็นแท็บนี้ ให้ไว้ในรายงานเต็มแทน
