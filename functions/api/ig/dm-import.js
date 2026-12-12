// 인스타 '내 정보 다운로드' DM 과거 기록 넣기 (맥미니 dyi_import.py 가 부름)
// POST /api/ig/dm-import   헤더: Authorization: Bearer <GONGGU_RELAY_SECRET>
//   { convs: [{ u: '아이디', m: [[id, ts, 'in'|'out', text, auto(1=자동 발송 문구)], ...] }] }
//   자동 발송 문구(정리본 안내 등)는 source='import_auto' — 기록으로 보이되 AI 가 약사 답변으로 쓰지 않게 구분
// - 인박스에 이미 있는 대화(같은 아이디)는 그 대화에 붙인다. 단, 인스타 API 로 받은 가장 오래된 메시지보다
//   앞선 것만 (겹치는 구간 중복 방지).
// - 인박스에 없는 대화는 participant_id 'dyi:<아이디>' 로 메시지만 저장(DM 목록엔 안 나옴, 검색·AI 초안 근거로만).
//   나중에 그 고객이 다시 DM 하면 fetchProfile 이 아이디를 확인하면서 진짜 대화로 합친다(_lib.js mergeImportedDm).
import { json, error, readJson, checkAgentAuth, now } from './_lib.js';

export async function onRequestPost(context) {
  const auth = checkAgentAuth(context.env, context.request);
  if (!auth.ok) return error(auth.message, auth.status);
  const db = context.env.DB;
  const b = await readJson(context.request);
  const convs = (Array.isArray(b.convs) ? b.convs : []).filter((c) => c && c.u && Array.isArray(c.m)).slice(0, 300);
  if (!convs.length) return json({ ok: true, inserted: 0 });

  const names = [...new Set(convs.map((c) => String(c.u)))];
  const found = (await db.prepare(`
    SELECT participant_id, participant_username FROM conversations
    WHERE participant_username IN (SELECT value FROM json_each(?))
  `).bind(JSON.stringify(names)).all()).results;
  const pidOf = new Map(found.map((r) => [r.participant_username, r.participant_id]));
  const real = found.map((r) => r.participant_id);
  const cutoff = new Map();
  if (real.length) {
    const rows = (await db.prepare(`
      SELECT participant_id AS p, MIN(timestamp) AS t FROM messages
      WHERE participant_id IN (SELECT value FROM json_each(?)) AND id NOT LIKE 'dyi_%' GROUP BY participant_id
    `).bind(JSON.stringify(real)).all()).results;
    for (const r of rows) cutoff.set(r.p, r.t);
  }

  const rows = [];
  let matched = 0;
  for (const c of convs) {
    const u = String(c.u);
    const pid = pidOf.get(u) || `dyi:${u}`;
    if (pidOf.has(u)) matched++;
    const cut = cutoff.get(pid);
    for (const m of c.m) {
      const [id, ts, dir, text, auto] = m;
      if (!id || !ts || !text || (dir !== 'in' && dir !== 'out')) continue;
      if (cut && Number(ts) >= cut) continue;
      rows.push({ id: String(id).slice(0, 80), p: pid, d: dir, t: String(text).slice(0, 4000), ts: Number(ts), s: auto ? 'import_auto' : 'import' });
    }
  }
  if (!rows.length) return json({ ok: true, inserted: 0, matched, received: convs.length });
  const r = await db.prepare(`
    INSERT OR IGNORE INTO messages (id, participant_id, direction, text, attachments, timestamp, sent_by, source, created_at)
    SELECT json_extract(value,'$.id'), json_extract(value,'$.p'), json_extract(value,'$.d'), json_extract(value,'$.t'),
           NULL, json_extract(value,'$.ts'), NULL, json_extract(value,'$.s'), ?2
    FROM json_each(?1)
  `).bind(JSON.stringify(rows), now()).run();
  return json({ ok: true, inserted: (r.meta && r.meta.changes) || 0, sent: rows.length, matched, received: convs.length });
}
