// AI 답변 초안 엔진 (댓글·DM 공용)
//
// 답변 근거 우선순위 (약사 지시)
//   ① 약사님이 과거에 실제로 한 답변 방향 (D1 댓글 답글·DM 답장)
//   ② 쌓아 둔 기본 지식 (kb_chunks = 노션 2층 지식문서, kb_docs = 판단 기준)
//   ③ 근거가 없으면 지어내지 않고 "확인 후 답변" + 약사 확인 표시
// 공구 질문은 gonggu_plans(친한스토어 스냅샷)로 답한다. 옵션선택 단계 가격은 말하지 않는다.
// 말투는 kb_docs 'style'(옵시디언 '01 답변 스타일 가이드')을 따른다.
// 초안은 저장만 한다. 고객에게 보내는 것은 항상 사람이 [넣기] → 확인 → 전송.
import { now, scrub, getSetting, setSetting } from './_lib.js';
import { getProfile, profileText } from './profile.js';

const API_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-opus-5-5';
const AUTO_DAILY_CAP = 80; // 웹훅 자동 초안 하루 상한 (비용 보호)

// ── 검색어 추출 ──────────────────────────────────────────
const STOP = new Set(('약사님 약사 안녕하세요 안녕 감사합니다 감사해요 혹시 그리고 그런데 근데 그럼 이거 저거 그거 이건 저는 제가 저희 '
  + '먹어도 먹으면 먹고 먹는 먹을 복용 복용해도 되나요 될까요 괜찮을까요 괜찮나요 궁금합니다 궁금해요 질문 문의 있나요 있을까요 '
  + '어떻게 어떤 언제 얼마나 같이 함께 요즘 지금 계속 정도 너무 많이 조금 정말 진짜 그냥 아니면 있어서 해서 하는데 '
  + '먹나 되나 하나 할까 입니다 있습니다 합니다 같아요 싶어요 싶은데 좋을까요 좋은지 좋은가요').split(/\s+/));
const SUFFIX = /(이랑|에서|으로|에게|한테|까지|부터|이나|이요|인가요|인데|은요|는요|이에요|예요|이|가|은|는|을|를|에|도|랑|와|과|로|의|요)$/;

export function extractTerms(text) {
  const out = [];
  for (let w of String(text || '').toLowerCase().split(/[^0-9a-z가-힣]+/)) {
    if (w.length < 2) continue;
    if (STOP.has(w)) continue;
    const s = w.replace(SUFFIX, '');
    if (s.length >= 2 && !STOP.has(s)) w = s;
    if (!out.includes(w)) out.push(w);
  }
  return out.sort((a, b) => b.length - a.length).slice(0, 8);
}

const GONGGU_HINT = /공구|공동구매|오픈|마감|언제|끝났|끝나|진행|예정|재진행|다음|가격|얼마|구성|할인|구매|주문|링크/;
export function looksLikeQuestion(text) {
  const t = String(text || '').trim();
  if (t.length < 6) return false;
  return /\?|？|나요|까요|가요|되요|돼요|될까|할까|인가|언제|어떻게|얼마|어디|있나|있을까|가능|괜찮|먹어도|해도|문의|궁금|추천|차이|같이|함께|부탁/.test(t);
}

// ── 근거 수집 ────────────────────────────────────────────
function likeAny(col, terms) {
  return terms.map(() => `${col} LIKE ?`).join(' OR ');
}
const scoreText = (text, terms) => terms.reduce((n, t) => n + (String(text || '').toLowerCase().includes(t) ? 1 : 0), 0);

async function pastCases(db, terms, exclude) {
  if (!terms.length) return [];
  const binds = terms.map((t) => `%${t}%`);
  // 인스타는 대댓글을 모두 원 댓글 아래 한 줄로 모은다(parent_id = 원 댓글).
  // 그래서 고객 글의 답 = 같은 묶음에서 그 글 이후 처음 달린 약사 답글.
  const qs = (await db.prepare(`
    SELECT q.id AS qid, q.text AS q, q.timestamp AS qts, COALESCE(q.parent_id, q.id) AS root, m.caption AS post
    FROM comments q LEFT JOIN media m ON m.id = q.media_id
    WHERE q.is_mine = 0 AND (${likeAny('q.text', terms)})
    ORDER BY q.timestamp DESC LIMIT 120
  `).bind(...binds).all()).results.filter((r) => r.root !== exclude.threadRoot);
  const roots = [...new Set(qs.map((r) => r.root))];
  const replies = new Map();
  for (let i = 0; i < roots.length; i += 90) {
    const part = roots.slice(i, i + 90);
    const rr = (await db.prepare(`
      SELECT parent_id, text, timestamp FROM comments WHERE is_mine = 1 AND parent_id IN (${part.map(() => '?').join(',')}) ORDER BY timestamp
    `).bind(...part).all()).results;
    for (const r of rr) { if (!replies.has(r.parent_id)) replies.set(r.parent_id, []); replies.get(r.parent_id).push(r); }
  }
  const out = [];
  for (const r of qs) {
    const a = (replies.get(r.root) || []).find((x) => x.timestamp >= r.qts);
    if (a) out.push({ ch: '댓글', q: r.q, a: a.text, at: a.timestamp, post: r.post, score: scoreText(r.q, terms) });
  }
  // DM 은 원본 메시지(수만 건) 대신 맥미니가 매일 올리는 '질문→답변 쌍'(kb_cases, 비식별·자동 발송 문구 제외)에서 찾는다
  // — 초안마다 전체 DM 을 훑으면 D1 하루 읽기 한도에 걸린다
  const dr = await db.prepare(`
    SELECT q, a, at FROM kb_cases WHERE ch != '댓글' AND (${likeAny('q', terms)})
    ORDER BY at DESC LIMIT 60
  `).bind(...binds).all();
  for (const h of dr.results) out.push({ ch: 'DM', q: h.q, a: h.a, at: h.at, score: scoreText(h.q, terms) });
  return out
    .filter((c) => c.score > 0 && c.a && c.a.length >= 8)
    .sort((a, b) => b.score - a.score || b.at - a.at)
    .slice(0, 8);
}

const GENERIC = new Set(['ydy', '퓨어', '파이토', '액티브', '제품', '비교', '선택', '가이드', '올', '함유', '100', '에스엘비']);
function matchProducts(prods, text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, '');
  const out = [];
  if (!t) return out;
  for (const p of prods) {
    const names = [
      ...String(p.aliases || '').split(','),
      ...String(p.product || '').replace(/[()·]/g, ' ').split(/\s+/),
      String(p.product || ''),
    ].map((s) => s.toLowerCase().replace(/\s+/g, '')).filter((s) => s.length >= 2 && !GENERIC.has(s));
    if (names.some((n) => t.includes(n))) out.push(p.product);
  }
  return out;
}

// 질문에 나온 제품 먼저, 그다음 게시물 캡션(앞부분)에 나온 제품 — 댓글은 보통 그 게시물 제품 이야기라서
async function knowledge(db, text, terms, caption) {
  const prods = (await db.prepare('SELECT product, MAX(aliases) AS aliases FROM kb_chunks GROUP BY product').all()).results;
  const matched = matchProducts(prods, text);
  for (const p of matchProducts(prods, String(caption || '').slice(0, 300))) if (!matched.includes(p)) matched.push(p);
  let rows = [];
  if (matched.length) {
    const marks = matched.slice(0, 6).map(() => '?').join(',');
    rows = (await db.prepare(`SELECT product, section, text FROM kb_chunks WHERE product IN (${marks})`).bind(...matched.slice(0, 6)).all()).results;
  } else if (terms.length) {
    rows = (await db.prepare(`SELECT product, section, text FROM kb_chunks WHERE ${likeAny('text', terms)} LIMIT 60`).bind(...terms.map((x) => `%${x}%`)).all()).results;
  }
  rows = rows.map((r) => ({ ...r, score: scoreText(r.section + ' ' + r.text, terms) + (matched.includes(r.product) ? 1 : 0) }))
    .sort((a, b) => b.score - a.score);
  const picked = [];
  let size = 0;
  for (const r of rows) {
    if (picked.length >= 7 || size > 9000) break;
    if (!matched.length && r.score < 2) continue;
    const body = r.text.length > 2200 ? r.text.slice(0, 2200) + '…' : r.text;
    picked.push({ product: r.product, section: r.section, text: body });
    size += body.length;
  }
  return { matched, chunks: picked };
}

// 공구템 사용설명서·오픈피드 (kb_guides): 질문(없으면 게시물 캡션)에 나온 제품의 조각 중 질문과 관련 높은 것
async function guidesFor(db, text, terms, caption) {
  const prods = (await db.prepare('SELECT product, MAX(aliases) AS aliases FROM kb_guides GROUP BY product').all()).results;
  if (!prods.length) return { matched: [], items: [] };
  // 별칭(guides.py 에서 손으로 정한 것)과 제품명 전체로만 찾는다 — 브랜드명(닥터체크 등)만으로 여러 제품이 걸리지 않게
  const find = (src) => {
    const t = norm(src);
    if (!t) return [];
    return prods.map((p) => {
      const names = [p.product, ...String(p.aliases || '').split(',')].map((x) => norm(x)).filter((x) => x.length >= 2);
      const hit = names.filter((n) => t.includes(n)).sort((a, b) => b.length - a.length)[0];
      return hit ? { product: p.product, len: hit.length } : null;
    }).filter(Boolean).sort((a, b) => b.len - a.len).map((x) => x.product);
  };
  let matched = find(text);
  if (!matched.length) matched = find(String(caption || '').slice(0, 300));
  if (!matched.length) return { matched: [], items: [] };
  matched = matched.slice(0, 3);
  const rows = (await db.prepare(`SELECT product, kind, section, text FROM kb_guides WHERE product IN (${matched.map(() => '?').join(',')})`)
    .bind(...matched).all()).results;
  // 오픈피드의 '대상·섭취 방법' 조각은 항상 앞쪽에. 질문답(사용설명서)이 없는 제품은 오픈피드를 통째로(보통 1~3조각) 넣는다.
  const hasQa = new Set(rows.filter((r) => r.kind === '사용설명서').map((r) => r.product));
  const scored = rows.map((r) => ({
    ...r,
    score: scoreText(r.section, terms) * 2 + scoreText(r.text, terms) + (r.kind === '사용설명서' ? 0.5 : 0)
      + (/대상·섭취/.test(r.section) ? 3 : 0),
  })).sort((a, b) => b.score - a.score);
  const items = [];
  let size = 0;
  const feeds = {};
  for (const r of scored) {
    if (items.length >= 8 || size > 7500) break;
    if (r.kind === '오픈피드') {
      const cap = hasQa.has(r.product) ? 1 : 3;
      feeds[r.product] = (feeds[r.product] || 0) + 1;
      if (feeds[r.product] > cap) continue;
    }
    const body = r.text.length > 1800 ? r.text.slice(0, 1800) + '…' : r.text;
    items.push({ product: r.product, kind: r.kind, section: r.section, text: body });
    size += body.length;
  }
  return { matched, items };
}

// ── 상시 할인 링크 (약사피셜 특가 링크 페이지 yaksafficial-links 의 구글시트, 6시간 캐시) ──
const LINKS_CSV = 'https://docs.google.com/spreadsheets/d/1dde3qNhVycvFxyUjgnEXb_aDyugy1P9svRJTKPt0Nn8/gviz/tq?tqx=out:csv&gid=0';
const LINKS_PAGE = 'https://yaksafficial-links.vercel.app/';
function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
async function specialLinks(db) {
  const at = Number(await getSetting(db, 'special_links_at')) || 0;
  let cached = null;
  try { cached = JSON.parse((await getSetting(db, 'special_links')) || 'null'); } catch (_) {}
  if (cached && now() - at < 6 * 3600e3) return cached;
  try {
    const r = await fetch(LINKS_CSV, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(String(r.status));
    const rows = parseCsv(await r.text());
    const h = rows.shift() || [];
    const ix = (k) => h.indexOf(k);
    const list = rows.map((x) => ({
      name: String(x[ix('상품명')] || '').replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim(),
      link: String(x[ix('판매링크')] || '').trim(),
      price: String(x[ix('판매가')] || '').trim(),
      discount: String(x[ix('할인율')] || '').trim(),
    })).filter((x) => x.name && /^https?:\/\//.test(x.link));
    if (list.length) {
      await setSetting(db, 'special_links', JSON.stringify(list));
      await setSetting(db, 'special_links_at', String(now()));
      return list;
    }
  } catch (_) { /* 시트를 못 읽으면 지난 캐시 사용 */ }
  return cached || [];
}
// 질문에 나온 제품(사용설명서 별칭으로 찾은 제품 + 질문 원문)과 이름이 맞는 상시 할인 링크
async function linksFor(db, text, guideProducts) {
  const list = await specialLinks(db);
  if (!list.length) return [];
  const keys = new Set();
  if (guideProducts.length) {
    const rows = (await db.prepare(`SELECT product, MAX(aliases) AS aliases FROM kb_guides WHERE product IN (${guideProducts.map(() => '?').join(',')}) GROUP BY product`)
      .bind(...guideProducts).all()).results;
    for (const r of rows) for (const a of [r.product, ...String(r.aliases || '').split(',')]) { const k = norm(a); if (k.length >= 3) keys.add(k); }
  }
  const t = norm(text);
  return list.map((x) => {
    const n = norm(x.name);
    let hit = 0;
    for (const k of keys) if (n.includes(k)) hit = Math.max(hit, k.length);
    // 질문에 상품명 핵심(브랜드 뺀 4글자 이상 덩어리)이 그대로 있으면
    for (const w of x.name.split(/[\s()]+/)) { const k = norm(w); if (k.length >= 4 && !/^(약사피셜|스페셜|개월분|\d+)/.test(k) && t.includes(k)) hit = Math.max(hit, k.length); }
    return hit ? { ...x, hit } : null;
  }).filter(Boolean).sort((a, b) => b.hit - a.hit).slice(0, 4).map(({ hit, ...x }) => x);
}

function kstToday() {
  return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
}

// ── 정답 카드 (주제별로 약사 답변 방향을 묶은 것. 옵시디언 '카드/' → kb_cards) ──
// 확정 카드 = 약사가 검토한 최신 기준(최우선), 검토대기 = 과거 답변 요약(과거 답변과 같은 무게)
// 한글 표기 ↔ 영문 표기 통일 (비타민디 = 비타민d, 케이투 = k2 …)
const SPELL = [[/비타민디/g, '비타민d'], [/비타민씨/g, '비타민c'], [/비타민비/g, '비타민b'], [/비타민이/g, '비타민e'],
  [/케이투/g, 'k2'], [/오메가쓰리/g, '오메가3'], [/코큐텐/g, 'coq10'], [/큐텐/g, 'q10']];
function norm(s) {
  let t = String(s || '').toLowerCase().replace(/\s+/g, '');
  for (const [re, to] of SPELL) t = t.replace(re, to);
  return t;
}

async function cardsFor(db, text, terms) {
  const rows = (await db.prepare('SELECT key, topic, keywords, body, status FROM kb_cards').all()).results;
  if (!rows.length) return [];
  const t = norm(text);
  const scored = rows.map((c) => {
    const kws = String(c.keywords || '').split(',').map((k) => norm(k)).filter((k) => k.length >= 2);
    let score = 0;
    for (const k of kws) if (t.includes(k)) score += 2;
    score += scoreText(c.topic, terms);
    return { ...c, score };
  }).filter((c) => c.score >= 2);
  scored.sort((a, b) => (b.score - a.score) || ((b.status === 'confirmed') - (a.status === 'confirmed')));
  return scored.slice(0, 3).sort((a, b) => (b.status === 'confirmed') - (a.status === 'confirmed'))
    .map((c) => ({ topic: c.topic, status: c.status, body: c.body.length > 3500 ? c.body.slice(0, 3500) + '…' : c.body }));
}

// 종료된 공구는 공구 관련 질문일 때만 넣는다 (토큰 절약)
async function gongguContext(db, withEnded = true) {
  const since = new Date(Date.now() + 9 * 3600e3 - 120 * 86400e3).toISOString().slice(0, 10);
  const rows = (await db.prepare(`
    SELECT title, brand, stage, start_at, end_at, products, options FROM gonggu_plans
    WHERE stage != '진행종료' OR end_at >= ?
    ORDER BY start_at ASC
  `).bind(withEnded ? since : '9999').all()).results;
  const d = (s) => (s ? s.slice(0, 10) : '?');
  return rows.map((r) => {
    let line = `- [${r.stage}] ${r.title}${r.brand ? ` (${r.brand})` : ''} · ${d(r.start_at)} ~ ${d(r.end_at)}`;
    let prods = [];
    try { prods = JSON.parse(r.products || '[]').map((p) => p.name).filter(Boolean); } catch (_) {}
    if (prods.length) line += `\n  제품: ${prods.slice(0, 8).join(', ')}`;
    if (r.stage !== '옵션선택' && r.stage !== '진행종료') {
      let opts = [];
      try { opts = JSON.parse(r.options || '[]'); } catch (_) {}
      if (opts.length) {
        line += '\n  옵션: ' + opts.slice(0, 8).map((o) => `${o.name}${o.price ? ` ${Number(o.price).toLocaleString('ko-KR')}원` : ''}${o.discount_rate ? `(${o.discount_rate}%↓)` : ''}${o.gift ? ` +${o.gift}` : ''}`).join(' / ');
      }
    }
    return line;
  }).join('\n');
}

// ── 프롬프트 ─────────────────────────────────────────────
const BASE_RULES = `당신은 인스타그램 계정 '약사피셜'(명훈약사)의 고객 응대 초안 작성자입니다.
댓글이나 DM으로 들어온 질문에 대해, 약사가 확인한 뒤 그대로 보낼 수 있는 답변 초안을 씁니다. 초안은 자동으로 발송되지 않으며 약사 또는 직원약사가 확인합니다.

[근거 우선순위]
0. '정답 카드' 중 [확정] 카드는 약사가 검토한 최신 답변 기준입니다. 질문 주제에 맞으면 무엇보다 먼저 그 판단 방향·수치·주의를 따릅니다. [검토대기] 카드는 과거 답변을 요약한 것이라 1번과 같은 무게로 씁니다.
1. '약사님의 과거 답변'이 질문과 같은 주제를 다루면 그 답변의 방향·판단·권장량을 그대로 따릅니다. 이것이 1순위입니다.
1-1. '공구템 사용설명서·오픈피드'는 약사님이 직접 쓴 공식 제품 안내입니다. 섭취 대상·용법·시간·연령·임신수유·주의는 과거 답변과 같은 1순위로 따르고, 고객이 그 제품을 물을 때 제품을 고른 이유(원료·제형·함량)를 설명하는 근거로 씁니다. 이 자료 안의 지난 공구 날짜·가격·구성은 쓰지 마세요.
2. 과거 답변이 없거나 부족하면 '판단 기준'과 '제품 지식 문서'를 따릅니다.
3. 둘 다 없으면 지어내지 마세요. 확인 후 안내드리겠다는 짧은 답을 쓰고 need_check=true, check_reason에 무엇을 확인해야 하는지 씁니다.
- 예외: '판단 기준'에서 '약사 확정'이라고 적힌 항목은 최신 기준이므로 과거 답변보다 우선합니다. 질문의 뉘앙스가 어느 항목에 해당하는지 구분해서 적용하세요.
- 과거 답변과 지식 문서가 서로 다르면 과거 답변을 따르되 need_check=true로 하고 check_reason에 차이를 적습니다.
- 제공된 자료에 없는 용량·수치·연구 결과·제품 정보를 만들어 내지 마세요.

[공구 질문] (일정·오픈·마감·재진행·가격·구성·구매 방법 문의)
- 공구 일정은 아래 '공구 일정'(친한스토어 어드민 실시간 데이터)만 근거로 씁니다. 과거 답변·정답 카드에 나온 날짜·가격은 그때 이야기라 절대 쓰지 마세요.
- 오늘 날짜와 비교해 판단합니다.
  · 진행중: 마감일 안내. 진행예정·일정확정: 오픈일 안내(옵션·가격이 있으면 안내 가능).
  · 옵션선택 단계: 날짜는 안내해도 되지만 구성·가격은 아직 확정 전이니 "구성과 가격은 오픈 때 안내드릴게요" 식으로만 말합니다.
- '상시 할인 링크'(약사피셜 특가 링크 페이지)에 묻는 제품이 있으면, 다음 공구까지 한 달 넘게 남았거나 일정이 없을 때 "공구 전 소량이 필요하시면 상시 할인 링크도 있어요" 식으로 그 링크를 그대로 안내할 수 있습니다(공구 할인폭이 더 크다고 덧붙임). 목록에 없는 링크는 만들지 마세요. 공구 주기(3~4개월 등)를 근거로 다음 공구 날짜를 추측하지 마세요.
- 고객이 묻는 제품의 진행중·진행예정·일정확정·옵션선택 일정이 목록에 하나도 없으면(종료된 것만 있거나 아예 없으면) 고객용 답을 쓰지 마세요.
  이때 draft 는 반드시 "[약사님 직접 답변] " 으로 시작하고, 고객이 묻는 제품과 친한스토어에 잡힌 다음 일정이 없다는 사실(마지막 종료일이 있으면 함께)을 한 줄로 적습니다. 그 제품의 상시 할인 링크가 있으면 다음 줄에 '상시 할인 링크: 상품명 · 판매가 · 링크'를 붙여 약사님이 바로 쓸 수 있게 합니다. kind='공구', need_check=true, check_reason='친한스토어에 다음 공구 일정 없음 — 약사님이 직접 답변'.

[안전]
- 처방약 복용, 임신·수유, 소아, 간·신장 질환, 수술 전후, 심한 증상은 판단 기준에 따라 주의 문구와 진료·주치의 상담 권고를 넣습니다. 이런 경우 need_check=true.
- 진단하지 않습니다. 약 변경·중단을 지시하지 않습니다.

[형식]
- 말투·길이·이모지·호칭은 '답변 스타일 가이드'를 따릅니다. 댓글은 한 문단 위주로 짧게, DM은 필요하면 줄바꿈과 번호 목록을 씁니다.
- 고객 아이디(@…)나 이름을 넣지 마세요. 링크를 지어내지 마세요.
- 질문이 아니라 감사·칭찬·이모지뿐이면 짧은 감사 인사 초안을 씁니다. 자료(정리본) 요청이면 kind='자료요청'으로 하고 "DM으로 보내드렸어요" 같은 짧은 답을 씁니다.
- basis에는 실제로 근거로 쓴 것만 넣습니다.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'draft', 'basis', 'need_check', 'check_reason'],
  properties: {
    kind: { type: 'string', enum: ['공구', '상담', '자료요청', '인사', '기타'] },
    draft: { type: 'string', description: '고객에게 보낼 답변 초안 (한국어)' },
    basis: { type: 'array', items: { type: 'string', enum: ['정답카드', '과거답변', '사용설명서', '지식문서', '판단기준', '공구데이터'] } },
    need_check: { type: 'boolean', description: '약사가 내용을 꼭 확인해야 하면 true' },
    check_reason: { type: 'string', description: '확인이 필요한 이유 (없으면 빈 문자열)' },
  },
};

async function kbDocs(db) {
  const rows = (await db.prepare("SELECT key, title, body FROM kb_docs WHERE key IN ('style','criteria') ORDER BY key DESC").all()).results;
  if (!rows.length) return '(답변 스타일 가이드·판단 기준 문서가 아직 업로드되지 않았습니다. 과거 답변의 말투를 따르세요.)';
  return rows.map((r) => `<<${r.key === 'style' ? '답변 스타일 가이드' : '판단 기준'}>>\n${r.body}`).join('\n\n');
}

function fmtDate(ms) {
  return new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
}

function buildUser({ channel, question, thread, post, cases, kb, gonggu, cards, memo, guides, links }) {
  const parts = [`오늘 날짜(KST): ${kstToday()}`, `채널: ${channel}`];
  if (post) parts.push(`게시물 캡션(앞부분):\n${post}`);
  parts.push(`## 공구 일정 (친한스토어${GONGGU_HINT.test(question) ? ', 최근 120일 종료분 포함' : ', 진행중·예정만'})\n${gonggu || '(없음)'}`);
  if (links && links.length) parts.push(`## 상시 할인 링크 (약사피셜 특가 링크 페이지 ${LINKS_PAGE} — 실시간, 이 링크만 사용)\n${links.map((l) => `- ${l.name} · ${l.price}${l.discount ? ` (${l.discount} 할인)` : ''} · ${l.link}`).join('\n')}`);
  if (cards && cards.length) parts.push(`## 정답 카드 (주제별 답변 기준)\n${cards.map((c) => `### [${c.status === 'confirmed' ? '확정' : '검토대기'}] ${c.topic}\n${c.body}`).join('\n\n')}`);
  parts.push(`## 약사님의 과거 답변 (관련도순, 1순위 근거)\n${cases.length ? cases.map((c, i) => `[${i + 1}] (${c.ch}, ${fmtDate(c.at)})\n고객: ${scrub(c.q).slice(0, 500)}\n약사: ${scrub(c.a).slice(0, 900)}`).join('\n\n') : '(관련 과거 답변 없음)'}`);
  if (guides && guides.items.length) parts.push(`## 공구템 사용설명서·오픈피드 (약사님이 직접 쓴 제품 안내 — 대상·용법·주의는 1순위, 지난 공구 날짜·가격은 무시)\n${guides.items.map((g) => `### ${g.product} — ${g.kind} · ${g.section}\n${g.text}`).join('\n\n')}`);
  parts.push(`## 제품 지식 문서 (2순위 근거)\n${kb.chunks.length ? kb.chunks.map((c) => `### ${c.product} — ${c.section}\n${c.text}`).join('\n\n') : '(관련 문서 없음)'}`);
  if (memo) parts.push(`## 이 고객의 상담 이력 (고객 메모 — 복용약·질환·주의사항을 답변에 반영하고, 상충하면 need_check)\n${memo}`);
  if (thread) parts.push(`## 이 ${channel === '댓글' ? '댓글 묶음' : 'DM 대화'}의 앞선 흐름 (이미 답한 내용은 반복하지 말고 새 질문에 답하세요)\n${thread}`);
  parts.push(`## 답변할 고객 ${channel === '댓글' ? '댓글' : '메시지'}\n${question}`);
  return parts.join('\n\n');
}

// 글자 수로 자르다 이모지(서로게이트 쌍)가 반쪽 나면 Claude API 가 JSON 오류(400)를 낸다 → 반쪽 제거
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const wellFormed = (t) => String(t).replace(LONE_SURROGATE, '');

// 구조화 출력(JSON) Claude 호출 — 초안·카드 제안 공용
export async function callClaude(env, system, user, opts = {}) {
  const model = env.DRAFT_MODEL || DEFAULT_MODEL;
  system = system.map((b) => ({ ...b, text: wellFormed(b.text) }));
  user = wellFormed(user);
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2026-10-21',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: opts.maxTokens || 6000,
      fallbacks: 'default',
      output_config: { effort: opts.effort || 'low', format: { type: 'json_schema', schema: opts.schema || SCHEMA } },
      system,
      messages: [{ role: 'user', content: user }],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${(data.error && data.error.message) || 'unknown'}`);
  if (data.stop_reason === 'refusal') throw new Error('모델이 이 질문의 초안 작성을 거절했습니다. 직접 답변해 주세요.');
  if (data.stop_reason === 'max_tokens') throw new Error('초안이 너무 길어 중단되었습니다. 다시 쓰기를 눌러 주세요.');
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const out = JSON.parse(text);
  return { out, model: data.model || model, usage: data.usage };
}

// ── 대상별 질문 구성 ─────────────────────────────────────
async function commentTarget(db, id) {
  const c = await db.prepare(`
    SELECT c.id, c.text, c.parent_id, c.is_mine, m.caption FROM comments c LEFT JOIN media m ON m.id = c.media_id WHERE c.id = ?
  `).bind(id).first();
  if (!c) throw new Error('댓글을 찾을 수 없습니다.');
  // 같은 묶음(원 댓글 + 대댓글)에서 이 글 앞의 대화 — 같은 고객이 이어서 묻는 경우가 많다
  const root = c.parent_id || c.id;
  const prev = (await db.prepare(`
    SELECT is_mine, text, timestamp FROM comments WHERE (id = ? OR parent_id = ?) AND id != ? AND timestamp <= (SELECT timestamp FROM comments WHERE id = ?)
    ORDER BY timestamp DESC LIMIT 10
  `).bind(root, root, c.id, c.id).all()).results.reverse();
  const thread = prev.map((m) => `${m.is_mine ? '약사' : '고객'}: ${scrub(m.text).slice(0, 600)}`).join('\n');
  return { channel: '댓글', sourceId: c.id, question: scrub(c.text), raw: c.text, thread,
    post: c.caption ? scrub(c.caption).slice(0, 400) : '', exclude: { commentId: c.id, threadRoot: root } };
}

async function dmTarget(db, pid) {
  const msgs = (await db.prepare(`
    SELECT id, direction, text, timestamp FROM messages WHERE participant_id = ? ORDER BY timestamp DESC LIMIT 14
  `).bind(pid).all()).results.reverse();
  if (!msgs.length) throw new Error('메시지가 없습니다.');
  const lastOut = msgs.map((m) => m.direction).lastIndexOf('out');
  const pending = msgs.slice(lastOut + 1).filter((m) => m.direction === 'in' && m.text);
  if (!pending.length) throw new Error('답장이 필요한 고객 메시지가 없습니다 (마지막 메시지가 우리 답장).');
  const thread = msgs.slice(0, lastOut + 1).slice(-8)
    .map((m) => `${m.direction === 'in' ? '고객' : '약사'}: ${scrub(m.text || '(첨부)').slice(0, 400)}`).join('\n');
  const raw = pending.map((m) => m.text).join('\n');
  const memo = profileText(await getProfile(db, pid));
  return { channel: 'DM', memo, sourceId: pending[pending.length - 1].id, question: scrub(raw), raw, thread, exclude: { participantId: pid } };
}

// ── 공개 함수 ────────────────────────────────────────────
export async function getDraft(db, type, id) {
  return db.prepare('SELECT * FROM drafts WHERE target_type = ? AND target_id = ?').bind(type, String(id)).first();
}

export async function generateDraft(env, type, id, by) {
  const db = env.DB;
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY 가 설정되지 않았습니다.');
  const t = type === 'dm' ? await dmTarget(db, String(id)) : await commentTarget(db, String(id));
  const terms = extractTerms(t.raw);
  const [allCases, kb, gonggu, docs, cards, guides] = await Promise.all([
    pastCases(db, terms, t.exclude),
    knowledge(db, t.raw, terms, t.post),
    gongguContext(db, GONGGU_HINT.test(t.raw)),
    kbDocs(db),
    cardsFor(db, t.raw, terms),
    guidesFor(db, t.raw, terms, t.post),
  ]);
  // 맞는 카드가 있으면 원 사례는 줄인다 (카드가 이미 그 사례들의 요약)
  const cases = cards.length ? allCases.slice(0, 4) : allCases;
  const system = [
    { type: 'text', text: BASE_RULES },
    { type: 'text', text: docs, cache_control: { type: 'ephemeral' } },
  ];
  const links = GONGGU_HINT.test(t.raw) ? await linksFor(db, t.raw, guides.matched) : [];
  const user = buildUser({ ...t, cases, kb, gonggu, cards, guides, links });
  const ts = now();
  try {
    const { out, model, usage } = await callClaude(env, system, user);
    const u = usage || {};
    await db.prepare(`
      INSERT INTO drafts (target_type, target_id, source_id, question, draft, kind, basis, need_check, check_reason, model, status, error, created_by, created_at, used_at, in_tokens, out_tokens, cache_read)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', NULL, ?, ?, NULL, ?, ?, ?)
      ON CONFLICT(target_type, target_id) DO UPDATE SET
        source_id = excluded.source_id, question = excluded.question, draft = excluded.draft, kind = excluded.kind,
        basis = excluded.basis, need_check = excluded.need_check, check_reason = excluded.check_reason, model = excluded.model,
        status = 'ready', error = NULL, created_by = excluded.created_by, created_at = excluded.created_at, used_at = NULL,
        in_tokens = excluded.in_tokens, out_tokens = excluded.out_tokens, cache_read = excluded.cache_read
    `).bind(type, String(id), t.sourceId, t.question.slice(0, 2000), out.draft, out.kind, JSON.stringify(out.basis || []),
      out.need_check ? 1 : 0, out.check_reason || '', model, by, ts,
      (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), u.output_tokens || 0, u.cache_read_input_tokens || 0).run();
  } catch (e) {
    await db.prepare(`
      INSERT INTO drafts (target_type, target_id, source_id, question, status, error, created_by, created_at)
      VALUES (?, ?, ?, ?, 'error', ?, ?, ?)
      ON CONFLICT(target_type, target_id) DO UPDATE SET source_id = excluded.source_id, status = 'error', error = excluded.error, created_at = excluded.created_at
    `).bind(type, String(id), t.sourceId, t.question.slice(0, 2000), String(e.message).slice(0, 300), by, ts).run();
    throw e;
  }
  const d = await getDraft(db, type, id);
  return { ...d, refs: { cards: cards.map((c) => c.topic), guides: guides.items.length, links: links.length, cases: cases.length, chunks: kb.chunks.length, products: kb.matched.slice(0, 6) } };
}

// 근무앱 상담 어시스턴트(yaksafficial-rag)용 근거 묶음 — Claude 호출 없음, 읽기만.
// 제품 지식(kb_chunks)은 RAG 앱이 자체 검색하므로 카드·과거 답변·공구 일정·판단 기준만 준다.
export async function assistContext(db, question) {
  const q = String(question || '').slice(0, 1000);
  const terms = extractTerms(q);
  const gongguAsk = GONGGU_HINT.test(q);
  const [cards, allCases, gonggu, criteria, guides] = await Promise.all([
    cardsFor(db, q, terms),
    pastCases(db, terms, {}),
    gongguContext(db, gongguAsk),
    db.prepare("SELECT body FROM kb_docs WHERE key = 'criteria'").first(),
    guidesFor(db, q, terms, ''),
  ]);
  const cases = (cards.length ? allCases.slice(0, 4) : allCases.slice(0, 6)).map((c) => ({
    ch: c.ch, date: fmtDate(c.at), q: scrub(c.q).slice(0, 500), a: scrub(c.a).slice(0, 900),
  }));
  return {
    today: kstToday(),
    cards,
    cases,
    guides: guides.items,
    links: gongguAsk ? await linksFor(db, q, guides.matched) : [],
    gonggu_ask: gongguAsk,
    gonggu: gonggu || '',
    criteria: criteria && criteria.body ? String(criteria.body).slice(0, 6000) : '',
  };
}

// 웹훅에서 부르는 자동 초안: 질문처럼 보이는 고객 댓글만, 하루 상한 안에서. 실패는 조용히 기록만.
export async function autoDraftComment(env, commentId, text) {
  try {
    if (!env.ANTHROPIC_API_KEY || !looksLikeQuestion(text)) return;
    if (await getDraft(env.DB, 'comment', commentId)) return; // 같은 웹훅이 두 번 와도 한 번만
    const key = `draft_auto_${kstToday()}`;
    const n = Number(await getSetting(env.DB, key)) || 0;
    if (n >= AUTO_DAILY_CAP) return;
    await setSetting(env.DB, key, n + 1);
    await generateDraft(env, 'comment', commentId, 'auto');
  } catch (_) { /* drafts.status='error' 로 남음 */ }
}
