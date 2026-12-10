// 상담 지식 문서 업로드 (맥미니 옵시디언 보관함 → AI 초안 시스템 프롬프트)
// POST /api/ig/knowledge   헤더: Authorization: Bearer <GONGGU_RELAY_SECRET>
//   { docs: [{ key: 'style'|'criteria', title, body }] }  바뀐 문서만 쓴다.
// GET  /api/ig/knowledge   (로그인 세션) 문서 목록·갱신 시각·지식 조각 수
import { json, error, readJson, checkAgentAuth, now } from './_lib.js';

const KEYS = new Set(['style', 'criteria']);
const MAX_BODY = 40000;

export async function onRequestPost(context) {
  const auth = checkAgentAuth(context.env, context.request);
  if (!auth.ok) return error(auth.message, auth.status);
  const { docs } = await readJson(context.request);
  if (!Array.isArray(docs) || !docs.length) return error('docs 가 비어 있습니다.', 422);
  let written = 0;
  for (const d of docs) {
    if (!d || !KEYS.has(d.key) || typeof d.body !== 'string' || !d.body.trim()) continue;
    const r = await context.env.DB.prepare(`
      INSERT INTO kb_docs (key, title, body, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET title = excluded.title, body = excluded.body, updated_at = excluded.updated_at
      WHERE kb_docs.body IS NOT excluded.body OR kb_docs.title IS NOT excluded.title
    `).bind(d.key, String(d.title || '').slice(0, 200), d.body.slice(0, MAX_BODY), now()).run();
    written += (r.meta && r.meta.changes) || 0;
  }
  return json({ ok: true, received: docs.length, written });
}

export async function onRequestGet(context) {
  if (!context.data || !context.data.session) return error('로그인이 필요합니다.', 401);
  const db = context.env.DB;
  const docs = (await db.prepare('SELECT key, title, length(body) AS chars, updated_at FROM kb_docs').all()).results;
  const chunks = await db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT product) AS products FROM kb_chunks').first();
  return json({ ok: true, docs, chunks });
}
