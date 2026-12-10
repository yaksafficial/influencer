// 공구 일정·구성·공구가 (친한스토어 어드민 → 맥미니 중계 스크립트 → 여기)
//
// POST /api/ig/gonggu   맥미니 relay.py 가 하루 몇 회 '전체 스냅샷'을 보낸다.
//   헤더: Authorization: Bearer <GONGGU_RELAY_SECRET>   (세션 대신 이 비밀값으로 인증)
//   본문: { plans: [{ plan_idx, title, brand, step_code, stage, start_at, end_at,
//                     products:[{name, alias, category}], options:[{name, box_count, sale_price,
//                     discount_rate, price, gift}], comment_event }] }
//   → 바뀐 행만 쓰고(ON CONFLICT … WHERE), 스냅샷에 없는 행(취소·기간 지남)은 지운다. 쿼리 2~3회.
//
// GET /api/ig/gonggu    (로그인 필요) 저장된 공구 목록 + 마지막 수신 시각
//   ?all=1 이면 진행종료 포함 전체, 기본은 오늘 이후 끝나는 것 + 최근 종료 30일
import { json, error, readJson, now, getSetting, setSetting, timingSafeEqual } from './_lib.js';

const STAGES = new Set(['일정확정', '옵션선택', '진행예정', '진행중', '진행종료']);
const MAX_PLANS = 600;

function str(v, max = 300) {
  return v == null ? null : String(v).slice(0, max);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// 허용한 항목만 남긴다 (커미션·연락처 등이 실수로 섞여 와도 저장하지 않음)
function clean(p) {
  const plan_idx = num(p.plan_idx);
  if (!plan_idx || !p.title || !STAGES.has(p.stage)) return null;
  const products = (Array.isArray(p.products) ? p.products : []).slice(0, 20).map((x) => ({
    name: str(x.name, 200), alias: str(x.alias, 200), category: str(x.category, 200),
  }));
  const options = (Array.isArray(p.options) ? p.options : []).slice(0, 30).map((o) => ({
    name: str(o.name, 200), box_count: num(o.box_count), sale_price: num(o.sale_price),
    discount_rate: num(o.discount_rate), price: num(o.price), gift: str(o.gift, 200),
  }));
  return {
    plan_idx, title: str(p.title, 300), brand: str(p.brand, 100), step_code: str(p.step_code, 10),
    stage: p.stage, start_at: str(p.start_at, 25), end_at: str(p.end_at, 25),
    products, options, comment_event: p.comment_event ? 1 : 0,
  };
}

export async function onRequestPost(context) {
  const { env, request } = context;
  const secret = env.GONGGU_RELAY_SECRET;
  if (!secret) return error('서버에 GONGGU_RELAY_SECRET 이 설정되지 않았습니다.', 500);
  const auth = request.headers.get('Authorization') || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!given || !timingSafeEqual(given, secret)) return error('인증 실패', 401);

  const body = await readJson(request);
  if (!Array.isArray(body.plans)) return error('plans 배열이 필요합니다.');
  if (body.plans.length > MAX_PLANS) return error(`한 번에 최대 ${MAX_PLANS}개`);
  const plans = body.plans.map(clean).filter(Boolean);
  // 빈 스냅샷으로 전부 지워지는 사고 방지 (친한스토어 응답 이상 등)
  if (plans.length === 0) return error('유효한 공구가 0개라 반영하지 않았습니다.', 422);

  const db = env.DB;
  const t = now();
  const payload = JSON.stringify(plans);
  const upsert = await db.prepare(`
    INSERT INTO gonggu_plans (plan_idx, title, brand, step_code, stage, start_at, end_at, products, options, comment_event, synced_at)
    SELECT json_extract(value, '$.plan_idx'), json_extract(value, '$.title'), json_extract(value, '$.brand'),
           json_extract(value, '$.step_code'), json_extract(value, '$.stage'),
           json_extract(value, '$.start_at'), json_extract(value, '$.end_at'),
           json_extract(value, '$.products'), json_extract(value, '$.options'),
           json_extract(value, '$.comment_event'), ?2
    FROM json_each(?1) WHERE true
    ON CONFLICT(plan_idx) DO UPDATE SET
      title = excluded.title, brand = excluded.brand, step_code = excluded.step_code, stage = excluded.stage,
      start_at = excluded.start_at, end_at = excluded.end_at, products = excluded.products,
      options = excluded.options, comment_event = excluded.comment_event, synced_at = excluded.synced_at
    WHERE gonggu_plans.title IS NOT excluded.title OR gonggu_plans.brand IS NOT excluded.brand
       OR gonggu_plans.step_code IS NOT excluded.step_code OR gonggu_plans.stage IS NOT excluded.stage
       OR gonggu_plans.start_at IS NOT excluded.start_at OR gonggu_plans.end_at IS NOT excluded.end_at
       OR gonggu_plans.products IS NOT excluded.products OR gonggu_plans.options IS NOT excluded.options
       OR gonggu_plans.comment_event IS NOT excluded.comment_event
  `).bind(payload, t).run();

  // 스냅샷에 없는 행 = 취소됐거나 보관 기간이 지난 공구
  const del = await db.prepare(`
    DELETE FROM gonggu_plans WHERE plan_idx NOT IN (SELECT json_extract(value, '$.plan_idx') FROM json_each(?1))
  `).bind(payload).run();

  await setSetting(db, 'gonggu_synced_at', t);
  return json({
    ok: true, received: plans.length, skipped: body.plans.length - plans.length,
    written: upsert.meta?.changes ?? null, deleted: del.meta?.changes ?? null,
  });
}

export async function onRequestGet(context) {
  const db = context.env.DB;
  const all = new URL(context.request.url).searchParams.get('all') === '1';
  // KST 기준 오늘 - 30일
  const since = new Date(Date.now() + 9 * 3600e3 - 30 * 86400e3).toISOString().slice(0, 10);
  const rows = all
    ? await db.prepare('SELECT * FROM gonggu_plans ORDER BY start_at').all()
    : await db.prepare("SELECT * FROM gonggu_plans WHERE end_at >= ? ORDER BY start_at").bind(since).all();
  const plans = rows.results.map((r) => ({
    ...r,
    products: JSON.parse(r.products || '[]'),
    options: JSON.parse(r.options || '[]'),
  }));
  return json({ ok: true, synced_at: Number(await getSetting(db, 'gonggu_synced_at')) || null, plans });
}
