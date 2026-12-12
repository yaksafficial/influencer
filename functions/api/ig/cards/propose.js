// 정답 카드 제안 (맥미니 cards_build.py 가 부름). 저장은 하지 않는다 — 결과는 맥미니가 옵시디언 '카드/'에
// '검토대기' 카드나 '## 수정 제안' 으로 적고, 약사가 확정해야 초안에서 최우선 기준이 된다.
// POST /api/ig/cards/propose   헤더: Authorization: Bearer <GONGGU_RELAY_SECRET>
//   { cases: [{ id, q, a, kind, at }], cards: [{ key, topic, keywords, summary }] }
//   → { proposals: [{ action: new|update, key, topic, keywords[], guidance, facts, cautions, example, case_ids[], change_note }], usage }
import { json, error, readJson, checkAgentAuth, scrub } from '../_lib.js';
import { callClaude } from '../_draft.js';

const SYSTEM = `당신은 인스타그램 계정 '약사피셜'(명훈약사)의 상담 지식 정리 담당입니다.
약사님이 실제로 고객에게 한 답변(질문-답변 쌍)을 읽고, 같은 주제끼리 묶어 '정답 카드'를 만들거나 기존 카드의 수정을 제안합니다.
정답 카드는 다음에 비슷한 질문이 오면 AI 초안이 가장 먼저 따르는 기준이 됩니다. 약사가 검토한 뒤 확정합니다.

[규칙]
- 카드는 '주제' 단위입니다. 예: "마그네슘 복용 시간", "비타민D 하루 용량", "철분과 다른 영양제 간격", "오메가3 고르는 기준". 제품명 하나보다 고객이 묻는 질문 유형으로 묶으세요. 특정 제품 질문이 여러 번 반복되면 제품 카드도 됩니다.
- 사례에 실제로 있는 약사님 답변의 방향·수치·표현만 씁니다. 사례에 없는 수치나 연구를 보태지 마세요.
- 사례 1건뿐이고 일반화하기 어려운 내용(인사, 배송, 단순 감사, 개인 사정)은 카드로 만들지 않습니다. 공구 일정·가격은 매번 바뀌므로 카드로 만들지 않습니다(공구 '안내 방식' 자체가 반복되면 예외).
- 같은 주제에서 약사님 답이 시기에 따라 달라졌다면 최신 답을 기준으로 쓰고 change_note 에 차이를 적습니다.
- 기존 카드 목록에 같은 주제가 있으면 action='update', key 는 그 카드의 key 그대로, 그리고 새 사례가 더하는 내용만 반영한 '전체' 카드 내용을 씁니다. change_note 에 무엇이 달라졌는지 한 줄로. 새 사례가 기존 카드와 같은 말이면 제안하지 마세요.
- 새 주제는 action='new', key 는 topic 과 같게(파일 이름이 됩니다, / \\ : 등 특수문자 금지).
- keywords: 고객 질문에 실제로 나올 단어 3~8개 (제품명, 성분명, 증상, 상황). 너무 흔한 단어(영양제, 복용, 같이) 금지.
- guidance: 판단 방향. 질문 뉘앙스별로 어떻게 답하는지 불릿 2~6줄.
- facts: 약사님이 답에 쓴 핵심 수치·사실 불릿 (없으면 빈 문자열).
- cautions: 주의·진료 권고·하지 말아야 할 말 (없으면 빈 문자열).
- example: 약사님 말투 그대로의 대표 답변 1개 (사례에서 가장 잘 쓴 답을 골라 다듬지 말고 거의 그대로).
- case_ids: 근거가 된 사례 id.
- 고객 아이디·이름·연락처는 절대 쓰지 마세요.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['proposals'],
  properties: {
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'key', 'topic', 'keywords', 'guidance', 'facts', 'cautions', 'example', 'case_ids', 'change_note'],
        properties: {
          action: { type: 'string', enum: ['new', 'update'] },
          key: { type: 'string' },
          topic: { type: 'string' },
          keywords: { type: 'array', items: { type: 'string' } },
          guidance: { type: 'string' },
          facts: { type: 'string' },
          cautions: { type: 'string' },
          example: { type: 'string' },
          case_ids: { type: 'array', items: { type: 'string' } },
          change_note: { type: 'string' },
        },
      },
    },
  },
};

export async function onRequestPost(context) {
  const { env, request } = context;
  const auth = checkAgentAuth(env, request);
  if (!auth.ok) return error(auth.message, auth.status);
  if (!env.ANTHROPIC_API_KEY) return error('ANTHROPIC_API_KEY 가 설정되지 않았습니다.', 500);
  const b = await readJson(request);
  const cases = (Array.isArray(b.cases) ? b.cases : []).filter((c) => c && c.q && c.a).slice(0, 80);
  if (!cases.length) return json({ proposals: [] });
  const cards = (Array.isArray(b.cards) ? b.cards : []).slice(0, 400);

  const user = [
    `## 기존 카드 목록 (${cards.length}개)`,
    cards.length ? cards.map((c) => `- key: ${c.key} | 키워드: ${c.keywords || ''}\n  ${String(c.summary || '').slice(0, 600)}`).join('\n') : '(아직 없음)',
    `## 새 상담 사례 (${cases.length}건)`,
    cases.map((c) => `[${c.id}] (${c.kind || ''} ${c.at || ''})\n고객: ${scrub(String(c.q)).slice(0, 600)}\n약사: ${scrub(String(c.a)).slice(0, 1200)}`).join('\n\n'),
  ].join('\n\n');

  try {
    const { out, model, usage } = await callClaude(env, [{ type: 'text', text: SYSTEM }], user,
      { schema: SCHEMA, maxTokens: 24000, effort: 'medium' });
    return json({ proposals: out.proposals || [], model, usage });
  } catch (e) {
    return error(String(e.message || e).slice(0, 300), 502);
  }
}
