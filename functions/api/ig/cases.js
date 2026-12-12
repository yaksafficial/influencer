// 비식별 상담 기록 내려받기 (맥미니 → 옵시디언 상담 지식베이스, 매일 학습 루프)
//
// GET /api/ig/cases?since=<epoch ms>
//   헤더: Authorization: Bearer <GONGGU_RELAY_SECRET>  (세션 대신 — _middleware 예외)
//   응답: { comments: [...], dms: [...], until }
//     comments: 고객 댓글 + 우리 답글 (답글 시각 >= since)
//     dms: 고객 메시지 묶음 + 우리 답장 묶음 (답장 시각 >= since)
//   개인정보 정리: @아이디, 전화번호, 이메일, 구매 인증 번호, '○○님' 호칭 이름을 지워서 보낸다.
//   (사용자 아이디·참여자 ID·프로필은 보내지 않음. 대화 구분용으로 해시만)
import { json, error, toHex, checkAgentAuth, scrub } from './_lib.js';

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

  // ── 댓글: 고객 글 묶음 → 우리 답글 ──
  // 인스타는 대댓글을 모두 원 댓글 아래로 모으므로(parent_id = 원 댓글), 같은 묶음 안에서
  // '직전 우리 답글 이후 ~ 이번 답글 전'의 고객 글을 이번 답글의 질문으로 본다.
  const rows = (await db.prepare(`
    SELECT c.id, COALESCE(c.parent_id, c.id) AS root, c.is_mine, c.text, c.timestamp, c.handled_by, c.media_id
    FROM comments c
    WHERE COALESCE(c.parent_id, c.id) IN (SELECT DISTINCT parent_id FROM comments WHERE is_mine = 1 AND parent_id IS NOT NULL AND timestamp >= ?)
    ORDER BY c.timestamp
  `).bind(since).all()).results;
  const caps = new Map();
  const mids = [...new Set(rows.map((r) => r.media_id).filter(Boolean))];
  for (let i = 0; i < mids.length; i += 90) {
    const part = mids.slice(i, i + 90);
    for (const m of (await db.prepare(`SELECT id, substr(caption, 1, 80) AS cap FROM media WHERE id IN (${part.map(() => '?').join(',')})`).bind(...part).all()).results) caps.set(m.id, m.cap);
  }
  const threads = new Map();
  for (const r of rows) { if (!threads.has(r.root)) threads.set(r.root, []); threads.get(r.root).push(r); }
  const cr = { results: [] };
  for (const list of threads.values()) {
    let pending = [];
    for (const r of list) {
      if (!r.is_mine) { pending.push(r); continue; }
      if (pending.length && r.timestamp >= since) {
        cr.results.push({ qid: pending[0].id, q: pending.map((x) => x.text).join('\n'), qts: pending[0].timestamp,
          a: r.text, ats: r.timestamp, by: r.handled_by, post: caps.get(r.media_id || pending[0].media_id) || '' });
      }
      pending = [];
    }
  }
  cr.results.sort((a, b) => a.ats - b.ats);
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
        AND id NOT LIKE 'dyi_%' -- 내보내기로 넣은 과거 DM 은 맥미니가 원본에서 직접 사례로 만든다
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
