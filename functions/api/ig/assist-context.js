// 근무앱 상담 어시스턴트(약사피셜 RAG 앱, Vercel 서버)가 질문마다 부르는 근거 묶음.
// POST { question } → { cards, cases, gonggu, criteria, today }
// 인증: Authorization: Bearer <ASSIST_SECRET> (세션 예외, 이 경로 전용 키 — 읽기만 가능)
// 고객 상담 내용은 비식별(scrub) 후 질문과 관련된 몇 건만 돌려준다. Claude 호출·저장 없음.
import { json, error, readJson, checkAssistAuth } from './_lib.js';
import { assistContext } from './_draft.js';

export async function onRequestPost({ request, env }) {
  if (!checkAssistAuth(env, request)) return error('인증 실패', 401);
  const body = await readJson(request);
  const question = String((body && body.question) || '').trim();
  if (!question) return error('question 이 비어 있습니다.');
  return json({ ok: true, ...(await assistContext(env.DB, question)) });
}
