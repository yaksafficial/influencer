// AI 답변 초안
// GET  /api/ig/draft?type=comment|dm&id=     → 저장된 초안
// POST /api/ig/draft { type, id }            → 새로 작성(다시 쓰기 포함). 발송은 하지 않는다.
// PATCH /api/ig/draft { type, id, used:1 }   → [넣기]를 누름 (학습 루프에서 초안 vs 실제 답변 비교용)
import { json, error, readJson, logActivity, now } from './_lib.js';
import { getDraft, generateDraft } from './_draft.js';

const TYPES = new Set(['comment', 'dm']);

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const type = url.searchParams.get('type');
  const id = url.searchParams.get('id');
  if (!TYPES.has(type) || !id) return error('type(comment|dm) 과 id 가 필요합니다.');
  return json({ ok: true, draft: await getDraft(context.env.DB, type, id) });
}

export async function onRequestPost(context) {
  const { type, id } = await readJson(context.request);
  if (!TYPES.has(type) || !id) return error('type(comment|dm) 과 id 가 필요합니다.');
  const name = context.data.session.name;
  try {
    const d = await generateDraft(context.env, type, String(id), name);
    await logActivity(context.env.DB, name, 'draft_create', type, String(id), d.kind || null);
    return json({ ok: true, draft: d });
  } catch (e) {
    return error(`초안 작성 실패: ${e.message}`, 502);
  }
}

export async function onRequestPatch(context) {
  const { type, id } = await readJson(context.request);
  if (!TYPES.has(type) || !id) return error('type(comment|dm) 과 id 가 필요합니다.');
  await context.env.DB.prepare('UPDATE drafts SET used_at = ? WHERE target_type = ? AND target_id = ?').bind(now(), type, String(id)).run();
  return json({ ok: true });
}
