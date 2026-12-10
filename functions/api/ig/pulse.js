// 새 댓글·DM 이 들어왔는지 가볍게 확인 (화면이 10초마다 호출)
// 웹훅이 받을 때마다 갱신하는 시각 2개만 읽는다 → D1 2행 읽기
import { json } from './_lib.js';

export async function onRequestGet(context) {
  const rows = await context.env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN ('webhook_last_comment_at', 'webhook_last_message_at')"
  ).all();
  const v = Object.fromEntries(rows.results.map((r) => [r.key, Number(r.value) || 0]));
  // 알림 문구용 최신 댓글 1건(원글 포함)·최신 대화 1건 — 인덱스로 몇 행만 읽음
  const db = context.env.DB;
  const lc = await db.prepare(`
    SELECT c.from_username AS user, substr(c.text, 1, 40) AS text, substr(m.caption, 1, 30) AS caption
    FROM comments c LEFT JOIN media m ON m.id = c.media_id
    WHERE c.is_mine = 0 ORDER BY c.timestamp DESC LIMIT 1
  `).first();
  const lm = await db.prepare(`
    SELECT participant_username AS user, substr(last_text, 1, 40) AS text FROM conversations ORDER BY updated_at DESC LIMIT 1
  `).first();
  return json({ ok: true, c: v.webhook_last_comment_at || 0, m: v.webhook_last_message_at || 0, lc, lm });
}
