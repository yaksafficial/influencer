// 고객 메모: DM 상대별 건강 이력 요약 (기저 질환, 복용 중인 병원약·영양제, 불편 증상, 가족 상담, 주의사항)
// GET  /api/ig/profile?participant_id=   저장된 메모 (+ 새 메시지가 있어 다시 정리가 필요한지)
// POST /api/ig/profile { participant_id, force }   대화 전체(또는 새로 온 부분)를 읽어 정리·저장
// 이름·아이디·연락처·주소·주문번호는 저장하지 않는다. 고객 메시지는 scrub() 후 Claude 로 보낸다.
import { json, error, readJson, now, scrub, getSetting, setSetting, logActivity } from './_lib.js';
import { callClaude } from './_draft.js';

const DAILY_CAP = 150; // 하루 자동 정리 상한 (비용 보호). [다시 정리] 는 상한 무관
const MAX_CHARS = 40000;

const item = (extra = {}) => ({
  type: 'object', additionalProperties: false,
  required: ['text', 'when', ...Object.keys(extra)],
  properties: { text: { type: 'string' }, when: { type: 'string', description: '언급 시기 YYYY-MM (모르면 빈 문자열)' }, ...extra },
});
const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'conditions', 'rx_drugs', 'supplements', 'symptoms', 'family', 'cautions'],
  properties: {
    summary: { type: 'string', description: '이 고객과의 상담 흐름 1~2문장 (무엇을 주로 물었고 어떻게 안내했는지)' },
    conditions: { type: 'array', items: item(), description: '기저 질환·진단·검사 수치' },
    rx_drugs: { type: 'array', items: item(), description: '복용 중(또는 복용했던) 병원약·일반약' },
    supplements: { type: 'array', items: item(), description: '먹고 있는 영양제 (약사피셜 공구 제품 포함)' },
    symptoms: { type: 'array', items: item(), description: '호소한 불편 증상' },
    family: { type: 'array', items: item({ who: { type: 'string', description: '관계만 (어머니, 남편, 자녀 5세 등). 이름 금지' } }), description: '가족 건강 관련 상담' },
    cautions: { type: 'array', items: item(), description: '임신·수유, 알레르기, 수술 예정, 연령대 등 상담 시 꼭 기억할 것' },
  },
};

const SYSTEM = `당신은 약국 상담 기록 정리 담당입니다. 인스타그램 DM 대화를 읽고, 다음 상담 때 약사가 한눈에 볼 '고객 메모'를 만듭니다.
- 고객이 직접 말했거나 약사가 확인한 사실만 씁니다. 추측·진단 금지.
- 이름·아이디·전화번호·주소·주문번호·계좌는 절대 쓰지 않습니다. 가족은 관계로만 씁니다(어머니, 자녀 5세).
- 항목은 짧게 (예: "고혈압 — 암로디핀 복용", "마그네슘 400mg 저녁"). 같은 내용은 하나로 합치고, 바뀐 내용은 최신 기준으로 쓰되 "(이전: …)" 로 남깁니다. 중단한 약은 "(중단)" 표시.
- when 은 그 내용이 나온 메시지의 연-월.
- 건강 정보가 없으면 빈 배열. summary 에는 공구·구매 문의만 있었으면 그렇게 씁니다.
- '기존 메모'가 주어지면 그것을 바탕으로 새 대화 내용을 반영한 전체 메모를 다시 씁니다.`;

const ym = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 7);

async function counts(db, pid) {
  return db.prepare(`
    SELECT COUNT(*) AS n, MAX(timestamp) AS last FROM messages
    WHERE participant_id = ? AND text IS NOT NULL AND text <> '' AND COALESCE(source, '') != 'import_auto'
  `).bind(pid).first();
}

export async function getProfile(db, pid) {
  const p = await db.prepare('SELECT * FROM customer_profiles WHERE participant_id = ?').bind(pid).first();
  if (!p) return null;
  let profile = null;
  try { profile = JSON.parse(p.profile || 'null'); } catch (_) {}
  return { ...p, profile };
}

// AI 초안용 한 덩어리 텍스트
export function profileText(p) {
  if (!p || !p.profile) return '';
  const pr = p.profile;
  const line = (label, arr, f = (x) => x.text) => (arr && arr.length ? `${label}: ${arr.map(f).join(' / ')}` : '');
  return [pr.summary ? `요약: ${pr.summary}` : '',
    line('기저 질환', pr.conditions), line('병원약', pr.rx_drugs), line('영양제', pr.supplements),
    line('불편 증상', pr.symptoms), line('가족', pr.family, (x) => `${x.who} ${x.text}`), line('주의', pr.cautions),
  ].filter(Boolean).join('\n');
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const pid = url.searchParams.get('participant_id');
  if (!pid) return error('participant_id 가 필요합니다.');
  const db = context.env.DB;
  const [p, c] = await Promise.all([getProfile(db, pid), counts(db, pid)]);
  return json({ ok: true, profile: p, msg_count: c.n, stale: !p || p.msg_count !== c.n });
}

export async function onRequestPost(context) {
  const { env } = context;
  const db = env.DB;
  const b = await readJson(context.request);
  const pid = String(b.participant_id || '');
  if (!pid) return error('participant_id 가 필요합니다.');
  if (!env.ANTHROPIC_API_KEY) return error('ANTHROPIC_API_KEY 가 설정되지 않았습니다.', 500);

  const prev = await getProfile(db, pid);
  const c = await counts(db, pid);
  if (prev && prev.status === 'ready' && prev.msg_count === c.n && !b.force) return json({ ok: true, profile: prev, cached: true });
  if (!c.n) return json({ ok: true, profile: null, empty: true });

  if (!b.force) {
    const key = `profile_auto_${new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)}`;
    const n = Number(await getSetting(db, key)) || 0;
    if (n >= DAILY_CAP) return json({ ok: true, profile: prev, capped: true });
    await setSetting(db, key, n + 1);
  }

  // 기존 메모가 있고 새 메시지만 늘었으면 그 부분(+앞 맥락 6개)만, 아니면 전체(최근부터 MAX_CHARS)
  const incremental = prev && prev.status === 'ready' && prev.profile && !b.force && prev.covered_until;
  const msgs = (await db.prepare(`
    SELECT direction, text, timestamp FROM messages
    WHERE participant_id = ? AND text IS NOT NULL AND text <> '' AND COALESCE(source, '') != 'import_auto'
    ORDER BY timestamp ASC
  `).bind(pid).all()).results;
  let use = msgs;
  if (incremental) {
    const i = msgs.findIndex((m) => m.timestamp > prev.covered_until);
    use = i < 0 ? msgs.slice(-6) : msgs.slice(Math.max(0, i - 6));
  }
  const lines = [];
  let size = 0;
  for (let i = use.length - 1; i >= 0 && size < MAX_CHARS; i--) {
    const m = use[i];
    const t = `[${ym(m.timestamp)}] ${m.direction === 'in' ? '고객' : '약사'}: ${scrub(m.text).slice(0, 1200)}`;
    lines.unshift(t);
    size += t.length;
  }
  const user = [
    incremental ? `## 기존 메모\n${JSON.stringify(prev.profile)}` : '',
    `## ${incremental ? '새로 온 대화 (앞 맥락 포함)' : 'DM 대화 전체'} (${lines.length}개)\n${lines.join('\n')}`,
  ].filter(Boolean).join('\n\n');

  const ts = now();
  try {
    const { out, model, usage } = await callClaude(env, [{ type: 'text', text: SYSTEM }], user, { schema: SCHEMA, maxTokens: 8000, effort: 'low' });
    const u = usage || {};
    await db.prepare(`
      INSERT INTO customer_profiles (participant_id, profile, covered_until, msg_count, model, in_tokens, out_tokens, status, error, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', NULL, ?)
      ON CONFLICT(participant_id) DO UPDATE SET profile = excluded.profile, covered_until = excluded.covered_until,
        msg_count = excluded.msg_count, model = excluded.model, in_tokens = excluded.in_tokens, out_tokens = excluded.out_tokens,
        status = 'ready', error = NULL, updated_at = excluded.updated_at
    `).bind(pid, JSON.stringify(out), c.last, c.n, model, (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), u.output_tokens || 0, ts).run();
    if (b.force && context.data.session) await logActivity(db, context.data.session.name, 'profile_refresh', 'dm', pid);
  } catch (e) {
    await db.prepare(`
      INSERT INTO customer_profiles (participant_id, status, error, updated_at) VALUES (?, 'error', ?, ?)
      ON CONFLICT(participant_id) DO UPDATE SET status = 'error', error = excluded.error, updated_at = excluded.updated_at
    `).bind(pid, String(e.message || e).slice(0, 300), ts).run();
    return error(String(e.message || e).slice(0, 300), 502);
  }
  return json({ ok: true, profile: await getProfile(db, pid) });
}
