// 비식별 상담 기록 내려받기 (맥미니 → 옵시디언 상담 지식베이스, 매일 학습 루프)
//
// GET /api/ig/cases?since=<epoch ms>
//   헤더: Authorization: Bearer <GONGGU_RELAY_SECRET>  (세션 대신 — _middleware 예외)
//   응답: { comments: [...], dms: [...], until }
//     comments: 고객 댓글 + 우리 답글 (답글 시각 >= since)
//     dms: 고객 메시지 묶음 + 우리 답장 묶음 (답장 시각 >= since)
//   개인정보 정리: @아이디, 전화번호, 이메일, 구매 인증 번호, '○○님' 호칭 이름을 지워서 보낸다.
//   (사용자 아이디·참여자 ID·프로필은 보내지 않음. 대화 구분용으로 해시만)
import { json, error, toHex, checkAgentAuth } from './_lib.js';

const NAME_OK = new Set(['약사', '어머', '아버', '선생', '고객', '남편', '부모', '할머', '할아버', '언니', '형', '누나', '오빠', '사장', '원장', '아드', '따', '여러분']);

function scrub(text) {
  if (!text) return '';
  return String(text)
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[이메일]')
    .replace(/@[\w.]+/g, '')
    .replace(/(01[016789])[-.\s]?\d{3,4}[-.\s]?\d{4}/g, '[전화]')
    .replace(/(구매\s*완료|구매\s*인증|구매)\s*[:#]?\s*\d{3,6}/g, '$1')
    .replace(/\b\d{4}\s*(구매\s*완료)/g, '$1')
    .replace(/([가-힣]{2,3})님/g, (m, name) => (NAME_OK.has(name) || NAME_OK.has(name.slice(0, -1)) ? m : '고객님'))
    .replace(/[ \t]+/g, ' ')
    .trim();
}

async function hashId(id) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('case:' + id));
  return toHex(buf).slice(0, 12);
}

export async function onRequestGet(context) {
  const auth = checkAgentAuth(context.env, context.request);
  if (!auth.ok) return error(auth.message, auth.status);
  const db = context.env.DB;
  const since = Number(new URL(context.request.url).searchParams.get('since')) || 0;
  const until = Date.now();

  // ── 댓글: 고객 댓글(원 댓글) → 우리 답글 ──
  const cr = await db.prepare(`
    SELECT q.id AS qid, q.text AS q, q.timestamp AS qts, r.text AS a, r.timestamp AS ats, r.handled_by AS by,
           substr(m.caption, 1, 80) AS post
    FROM comments r
    JOIN comments q ON q.id = r.parent_id
    LEFT JOIN media m ON m.id = r.media_id
    WHERE r.is_mine = 1 AND q.is_mine = 0 AND r.timestamp >= ?
    ORDER BY r.timestamp
  `).bind(since).all();
  const comments = [];
  for (const r of cr.results) {
    comments.push({
      id: 'c_' + (await hashId(r.qid)), q: scrub(r.q), a: scrub(r.a), qts: r.qts, ats: r.ats,
      by: r.by || null, post: scrub(r.post),
    });
  }

  // ── DM: 이 기간에 우리가 답한 대화만, 대화 전체를 시간순으로 읽어 '고객 묶음 → 우리 묶음'으로 짝짓기 ──
  const parts = await db.prepare(`
    SELECT DISTINCT participant_id FROM messages WHERE direction = 'out' AND timestamp >= ?
  `).bind(since).all();
  const dms = [];
  const ids = parts.results.map((r) => r.participant_id);
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const rows = await db.prepare(`
      SELECT participant_id AS p, direction AS d, text AS t, timestamp AS ts, sent_by AS by
      FROM messages WHERE participant_id IN (${chunk.map(() => '?').join(',')}) AND text IS NOT NULL AND text <> ''
      ORDER BY participant_id, timestamp
    `).bind(...chunk).all();
    let cur = null;
    const flush = async () => {
      if (cur && cur.q.length && cur.a.length && cur.ats >= since) {
        dms.push({
          id: 'd_' + (await hashId(cur.firstId)), conv: await hashId(cur.p),
          q: scrub(cur.q.join('\n')), a: scrub(cur.a.join('\n')), qts: cur.qts, ats: cur.ats, by: cur.by,
        });
      }
    };
    for (const m of rows.results) {
      if (!cur || cur.p !== m.p || (m.d === 'in' && cur.a.length)) {
        await flush();
        cur = { p: m.p, q: [], a: [], qts: null, ats: null, by: null, firstId: m.p + ':' + m.ts };
      }
      if (m.d === 'in') { cur.q.push(m.t); cur.qts = cur.qts || m.ts; }
      else if (cur.q.length) { cur.a.push(m.t); cur.ats = m.ts; cur.by = cur.by || m.by || null; }
    }
    await flush();
  }

  return json({ ok: true, since, until, comments, dms });
}
