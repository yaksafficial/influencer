// 상담 지식 업로드 (AI 초안 근거). 모두 '바뀐 것만 쓰기'.
// POST /api/ig/knowledge   헤더: Authorization: Bearer <GONGGU_RELAY_SECRET>
//   { docs:   [{ key: 'style'|'criteria', title, body }] }                 ← 맥미니 옵시디언 (스타일 가이드·판단 기준)
//   { cards:  [{ key, topic, keywords, body, status }], cards_full: true }  ← 맥미니 옵시디언 '카드/' 전체 (없는 카드는 삭제)
//   { chunks: [{ chunk_id, product, aliases, section, text }], chunks_full: true, chunks_part: n, chunks_total: n }
//                                                                          ← 노션 2층 지식문서(약사피셜 RAG chunks.js)
//   { guides: [{ id, product, aliases, kind, section, text, source }], guides_full: true, run, part, total }
//                                                                          ← 맥미니 guides.py (공구템 사용설명서·오픈피드)
// GET  /api/ig/knowledge   (로그인 세션) 문서·카드·지식 조각 현황
//   (지식 조각만은 KB_SYNC_SECRET 으로도 받는다 — 약사피셜 RAG 저장소 GitHub Actions, chunks.js 가 바뀔 때)
import { json, error, readJson, checkAgentAuth, checkKbSyncAuth, now, setSetting, getSetting, scrub } from './_lib.js';

const KEYS = new Set(['style', 'criteria']);
const MAX_BODY = 40000;

async function upsertJson(db, sql, rows) {
  if (!rows.length) return 0;
  const r = await db.prepare(sql).bind(JSON.stringify(rows), now()).run();
  return (r.meta && r.meta.changes) || 0;
}

export async function onRequestPost(context) {
  const auth = checkAgentAuth(context.env, context.request);
  const chunksOnly = !auth.ok && checkKbSyncAuth(context.env, context.request);
  if (!auth.ok && !chunksOnly) return error(auth.message, auth.status);
  const db = context.env.DB;
  const b = await readJson(context.request);
  if (chunksOnly) { delete b.docs; delete b.cards; delete b.guides; }
  const out = { ok: true };

  if (Array.isArray(b.docs)) {
    let written = 0;
    for (const d of b.docs) {
      if (!d || !KEYS.has(d.key) || typeof d.body !== 'string' || !d.body.trim()) continue;
      const r = await db.prepare(`
        INSERT INTO kb_docs (key, title, body, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET title = excluded.title, body = excluded.body, updated_at = excluded.updated_at
        WHERE kb_docs.body IS NOT excluded.body OR kb_docs.title IS NOT excluded.title
      `).bind(d.key, String(d.title || '').slice(0, 200), d.body.slice(0, MAX_BODY), now()).run();
      written += (r.meta && r.meta.changes) || 0;
    }
    out.received = b.docs.length;
    out.written = written;
  }

  if (Array.isArray(b.cards)) {
    const cards = b.cards
      .filter((c) => c && c.key && c.topic && typeof c.body === 'string' && c.body.trim())
      .slice(0, 600)
      .map((c) => ({
        key: String(c.key).slice(0, 120), topic: String(c.topic).slice(0, 120), keywords: String(c.keywords || '').slice(0, 500),
        body: c.body.slice(0, 8000), status: c.status === 'confirmed' ? 'confirmed' : 'pending',
      }));
    out.cards_written = await upsertJson(db, `
      INSERT INTO kb_cards (key, topic, keywords, body, status, updated_at)
      SELECT json_extract(value,'$.key'), json_extract(value,'$.topic'), json_extract(value,'$.keywords'),
             json_extract(value,'$.body'), json_extract(value,'$.status'), ?2
      FROM json_each(?1) WHERE true
      ON CONFLICT(key) DO UPDATE SET topic = excluded.topic, keywords = excluded.keywords, body = excluded.body,
        status = excluded.status, updated_at = excluded.updated_at
      WHERE kb_cards.topic IS NOT excluded.topic OR kb_cards.keywords IS NOT excluded.keywords
         OR kb_cards.body IS NOT excluded.body OR kb_cards.status IS NOT excluded.status
    `, cards);
    if (b.cards_full) {
      const r = await db.prepare("DELETE FROM kb_cards WHERE key NOT IN (SELECT json_extract(value,'$.key') FROM json_each(?))")
        .bind(JSON.stringify(cards)).run();
      out.cards_deleted = (r.meta && r.meta.changes) || 0;
    }
    out.cards = cards.length;
  }

  // 지식 조각은 크기가 커서 여러 번 나눠 받는다. 마지막 조각을 받은 뒤 이번 묶음에 없던 조각을 지운다.
  if (Array.isArray(b.chunks)) {
    const chunks = b.chunks.filter((c) => c && c.chunk_id && c.text).map((c) => ({
      chunk_id: String(c.chunk_id), product: String(c.product || ''), aliases: Array.isArray(c.aliases) ? c.aliases.join(',') : String(c.aliases || ''),
      section: String(c.section || ''), text: String(c.text).slice(0, 12000),
    }));
    out.chunks_written = await upsertJson(db, `
      INSERT INTO kb_chunks (chunk_id, product, aliases, section, text)
      SELECT json_extract(value,'$.chunk_id'), json_extract(value,'$.product'), json_extract(value,'$.aliases'),
             json_extract(value,'$.section'), json_extract(value,'$.text')
      FROM json_each(?1) WHERE ?2 IS NOT NULL
      ON CONFLICT(chunk_id) DO UPDATE SET product = excluded.product, aliases = excluded.aliases, section = excluded.section, text = excluded.text
      WHERE kb_chunks.text IS NOT excluded.text OR kb_chunks.section IS NOT excluded.section
         OR kb_chunks.product IS NOT excluded.product OR kb_chunks.aliases IS NOT excluded.aliases
    `, chunks);
    if (b.chunks_full) {
      const run = String(b.chunks_run || '');
      const seenKey = `chunks_seen_${run}`;
      const prev = run ? JSON.parse((await getSetting(db, seenKey)) || '[]') : [];
      const seen = prev.concat(chunks.map((c) => c.chunk_id));
      const last = !run || Number(b.chunks_part) >= Number(b.chunks_total);
      if (last) {
        const r = await db.prepare('DELETE FROM kb_chunks WHERE chunk_id NOT IN (SELECT value FROM json_each(?))').bind(JSON.stringify(seen)).run();
        out.chunks_deleted = (r.meta && r.meta.changes) || 0;
        if (run) await db.prepare('DELETE FROM settings WHERE key = ?').bind(seenKey).run();
        await setSetting(db, 'chunks_synced_at', now());
      } else {
        await setSetting(db, seenKey, JSON.stringify(seen));
      }
    }
    out.chunks = chunks.length;
  }

  // 공구템 사용설명서·오픈피드 조각 (맥미니 guides.py). 여러 번 나눠 받고 마지막에 이번 묶음에 없던 조각 삭제.
  if (Array.isArray(b.guides) && !chunksOnly) {
    const guides = b.guides.filter((g) => g && g.id && g.product && g.text).slice(0, 400).map((g) => ({
      id: String(g.id).slice(0, 40), product: String(g.product).slice(0, 120), aliases: String(g.aliases || '').slice(0, 300),
      kind: String(g.kind || '').slice(0, 20), section: String(g.section || '').slice(0, 200), text: String(g.text).slice(0, 4000),
      source: String(g.source || '').slice(0, 120),
    }));
    out.guides_written = await upsertJson(db, `
      INSERT INTO kb_guides (id, product, aliases, kind, section, text, source)
      SELECT json_extract(value,'$.id'), json_extract(value,'$.product'), json_extract(value,'$.aliases'), json_extract(value,'$.kind'),
             json_extract(value,'$.section'), json_extract(value,'$.text'), json_extract(value,'$.source')
      FROM json_each(?1) WHERE ?2 IS NOT NULL
      ON CONFLICT(id) DO UPDATE SET product = excluded.product, aliases = excluded.aliases, kind = excluded.kind,
        section = excluded.section, text = excluded.text, source = excluded.source
      WHERE kb_guides.product IS NOT excluded.product OR kb_guides.aliases IS NOT excluded.aliases OR kb_guides.source IS NOT excluded.source
    `, guides);
    if (b.guides_full) {
      const run = String(b.run || '');
      const seenKey = `guides_seen_${run}`;
      const prev = run ? JSON.parse((await getSetting(db, seenKey)) || '[]') : [];
      const seen = prev.concat(guides.map((g) => g.id));
      if (!run || Number(b.part) >= Number(b.total)) {
        const r = await db.prepare('DELETE FROM kb_guides WHERE id NOT IN (SELECT value FROM json_each(?))').bind(JSON.stringify(seen)).run();
        out.guides_deleted = (r.meta && r.meta.changes) || 0;
        if (run) await db.prepare('DELETE FROM settings WHERE key = ?').bind(seenKey).run();
      } else {
        await setSetting(db, seenKey, JSON.stringify(seen));
      }
    }
    out.guides = guides.length;
  }

  // 상담 사례(질문→답변 쌍, 비식별) — AI 초안이 DM 과거 답변을 찾는 곳. 맥미니 cases.jsonl 전체를 나눠 받는다.
  if (Array.isArray(b.cases) && !chunksOnly) {
    const cases = b.cases.filter((c) => c && c.id && c.q && c.a).map((c) => ({
      id: String(c.id).slice(0, 40), ch: String(c.ch || 'DM').slice(0, 10), q: scrub(String(c.q)).slice(0, 1500), a: scrub(String(c.a)).slice(0, 2500), at: Number(c.at) || 0,
    }));
    out.cases_written = await upsertJson(db, `
      INSERT INTO kb_cases (id, ch, q, a, at)
      SELECT json_extract(value,'$.id'), json_extract(value,'$.ch'), json_extract(value,'$.q'), json_extract(value,'$.a'), json_extract(value,'$.at')
      FROM json_each(?1) WHERE ?2 IS NOT NULL
      ON CONFLICT(id) DO UPDATE SET ch = excluded.ch, q = excluded.q, a = excluded.a, at = excluded.at
      WHERE kb_cases.q IS NOT excluded.q OR kb_cases.a IS NOT excluded.a OR kb_cases.ch IS NOT excluded.ch
    `, cases);
    if (b.cases_full) {
      const run = String(b.cases_run || '');
      const seenKey = `cases_seen_${run}`;
      const prev = run ? JSON.parse((await getSetting(db, seenKey)) || '[]') : [];
      const seen = prev.concat(cases.map((c) => c.id));
      if (!run || Number(b.cases_part) >= Number(b.cases_total)) {
        const r = await db.prepare('DELETE FROM kb_cases WHERE id NOT IN (SELECT value FROM json_each(?))').bind(JSON.stringify(seen)).run();
        out.cases_deleted = (r.meta && r.meta.changes) || 0;
        if (run) await db.prepare('DELETE FROM settings WHERE key = ?').bind(seenKey).run();
      } else {
        await setSetting(db, seenKey, JSON.stringify(seen));
      }
    }
    out.cases = cases.length;
  }
  return json(out);
}

export async function onRequestGet(context) {
  if (!context.data || !context.data.session) return error('로그인이 필요합니다.', 401);
  const db = context.env.DB;
  const docs = (await db.prepare('SELECT key, title, length(body) AS chars, updated_at FROM kb_docs').all()).results;
  const cards = (await db.prepare('SELECT status, COUNT(*) AS n FROM kb_cards GROUP BY status').all()).results;
  const chunks = await db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT product) AS products FROM kb_chunks').first();
  const guides = await db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT product) AS products FROM kb_guides').first();
  return json({ ok: true, docs, cards, chunks, guides, chunks_synced_at: Number(await getSetting(db, 'chunks_synced_at')) || null });
}
