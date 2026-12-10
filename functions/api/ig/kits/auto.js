// 자료(킷)를 게시물에 자동 연결
// POST /api/ig/kits/auto { overwrite?: false }
//   게시물마다 짧은 요청 댓글(30자 이내)에서 자료 키워드가 3번 이상 나오면 가장 많이 나온 자료를 연결.
//   overwrite=false(기본)면 이미 자료가 연결된 게시물은 건드리지 않는다.
import { json, logActivity, pickKitsForMedia } from '../_lib.js';

export async function onRequestPost(context) {
  const db = context.env.DB;
  let overwrite = false;
  try { overwrite = !!(await context.request.json()).overwrite; } catch (_) { /* 본문 없음 */ }

  const kits = (await db.prepare("SELECT id, name, keyword FROM dm_kits WHERE keyword IS NOT NULL AND keyword != ''").all()).results;
  if (!kits.length) return json({ ok: true, assigned: [], note: '키워드가 있는 자료가 없습니다.' });

  const rows = (await db.prepare(`
    SELECT c.media_id, c.text FROM comments c JOIN media m ON m.id = c.media_id
    WHERE c.is_mine = 0 AND length(c.text) <= 30 ${overwrite ? '' : 'AND m.dm_kit_id IS NULL'}
      AND COALESCE(m.caption, '') NOT LIKE '%공동구매%' -- 공구 글은 제품명 댓글이 많아 오연결되므로 제외
  `).all()).results;
  const byMedia = {};
  for (const r of rows) (byMedia[r.media_id] = byMedia[r.media_id] || []).push(r.text || '');

  const pick = pickKitsForMedia(kits, byMedia);
  const entries = Object.entries(pick);
  if (entries.length) {
    await db.batch(entries.map(([mediaId, kitId]) =>
      db.prepare(`UPDATE media SET dm_kit_id = ? WHERE id = ?${overwrite ? '' : ' AND dm_kit_id IS NULL'}`).bind(kitId, mediaId)));
  }
  const name = Object.fromEntries(kits.map((k) => [k.id, k.name]));
  const caps = entries.length
    ? (await db.prepare(`SELECT id, substr(COALESCE(caption, ''), 1, 40) AS cap FROM media WHERE id IN (${entries.map(() => '?').join(',')})`)
      .bind(...entries.map(([id]) => id)).all()).results
    : [];
  const capOf = Object.fromEntries(caps.map((c) => [c.id, c.cap]));
  await logActivity(db, context.data.session.name, 'kit_auto_assign', null, null, `${entries.length}개 게시물`);
  return json({ ok: true, assigned: entries.map(([mediaId, kitId]) => ({ media_id: mediaId, caption: capOf[mediaId] || '', kit: name[kitId] })) });
}
