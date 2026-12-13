// 고객 응대 인박스 공용 라이브러리
// onRequest* export 가 없으므로 Pages Functions 라우트로 노출되지 않는다.

export const SESSION_COOKIE = 'inbox_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14일

export function now() {
  return Date.now();
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

export function error(message, status = 400, extra = {}) {
  return json({ ok: false, error: message, ...extra }, status);
}

export async function readJson(request) {
  try {
    return await request.json();
  } catch (_) {
    return {};
  }
}

// ── 바이너리/인코딩 유틸 ─────────────────────────────────────

export function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomToken(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return toHex(arr.buffer);
}

export function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 맥미니 에이전트(공구 중계·상담 기록 내려받기) 인증: Authorization: Bearer <GONGGU_RELAY_SECRET>
// 지식 조각 전용 키 (약사피셜 RAG 저장소 GitHub Actions). 지식 조각 업로드 외에는 쓸 수 없다.
export function checkKbSyncAuth(env, request) {
  const secret = env.KB_SYNC_SECRET;
  const auth = request.headers.get('Authorization') || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return !!(secret && given && timingSafeEqual(given, secret));
}

// 근무앱 상담 어시스턴트(yaksafficial-rag, Vercel) 전용 키. 근거 묶음 읽기(/api/ig/assist-context)만 가능.
export function checkAssistAuth(env, request) {
  const secret = env.ASSIST_SECRET;
  const auth = request.headers.get('Authorization') || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return !!(secret && given && timingSafeEqual(given, secret));
}

export function checkAgentAuth(env, request) {
  const secret = env.GONGGU_RELAY_SECRET;
  if (!secret) return { ok: false, status: 500, message: '서버에 GONGGU_RELAY_SECRET 이 설정되지 않았습니다.' };
  const auth = request.headers.get('Authorization') || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!given || !timingSafeEqual(given, secret)) return { ok: false, status: 401, message: '인증 실패' };
  return { ok: true };
}

// ── 비밀번호 (PBKDF2-SHA256) ─────────────────────────────────

export async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 20000 }, // Workers 무료 플랜 CPU 10ms 한도 내 (약 4ms)
    key,
    256
  );
  return toHex(bits);
}

export async function verifyPassword(password, salt, expectedHash) {
  const h = await hashPassword(password, salt);
  return timingSafeEqual(h, expectedHash);
}

// ── 웹훅 서명 검증 (X-Hub-Signature-256) ──────────────────────

export async function verifyHubSignature(rawBody, signatureHeader, appSecret) {
  if (!signatureHeader || !appSecret) return false;
  const [algo, sig] = signatureHeader.split('=');
  if (algo !== 'sha256' || !sig) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
  return timingSafeEqual(toHex(mac), sig.toLowerCase());
}

// ── 쿠키 / 세션 ──────────────────────────────────────────────

export function parseCookies(request) {
  const out = {};
  const header = request.headers.get('cookie') || '';
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

export function sessionCookie(token, maxAgeSec) {
  // SameSite=None + Partitioned: 근무앱(Streamlit) 화면 안에 iframe 으로 넣어도 로그인이 유지되도록
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAgeSec}`;
}

export async function createSession(db, staffName, role) {
  const token = randomToken();
  const expires = now() + SESSION_TTL_MS;
  await db.prepare('INSERT INTO sessions (token, staff_name, role, expires_at) VALUES (?, ?, ?, ?)')
    .bind(token, staffName, role, expires).run();
  // 만료 세션 정리 (가끔)
  if (Math.random() < 0.1) {
    await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()).run();
  }
  return { token, maxAgeSec: Math.floor(SESSION_TTL_MS / 1000) };
}

export async function getSession(context) {
  const token = parseCookies(context.request)[SESSION_COOKIE];
  if (!token || !context.env.DB) return null;
  const row = await context.env.DB.prepare('SELECT staff_name, role, expires_at FROM sessions WHERE token = ?')
    .bind(token).first();
  if (!row || row.expires_at < now()) return null;
  return { name: row.staff_name, role: row.role, token };
}

export async function destroySession(db, token) {
  if (token) await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
}

// ── 활동 로그 ────────────────────────────────────────────────

export async function logActivity(db, staffName, action, targetType = null, targetId = null, detail = null) {
  try {
    await db.prepare(
      'INSERT INTO activity_log (staff_name, action, target_type, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(staffName, action, targetType, targetId, detail ? String(detail).slice(0, 500) : null, now()).run();
  } catch (_) {
    // 로그 실패가 본 작업을 막지 않도록
  }
}

// ── 설정 키/값 ───────────────────────────────────────────────

export async function getSetting(db, key) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

export async function setSetting(db, key, value) {
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value == null ? null : String(value)).run();
}

// ── Instagram Graph API 클라이언트 ────────────────────────────

export const IG_SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_comments',
  'instagram_business_manage_messages',
];

// api_host: 'instagram' → graph.instagram.com (Instagram 로그인 토큰, IGAA…)
//           'facebook'  → graph.facebook.com  (통합 로그인/시스템 사용자 토큰, EAA…)
export function apiBase(env, host = 'instagram') {
  const v = env.IG_API_VERSION || 'v23.0';
  return host === 'facebook' ? `https://graph.facebook.com/${v}` : `https://graph.instagram.com/${v}`;
}

export function guessHost(token) {
  return /^IG/.test(String(token || '')) ? 'instagram' : 'facebook';
}

export async function getAccount(db) {
  return db.prepare('SELECT * FROM ig_account WHERE id = 1').first();
}

export async function saveAccount(db, { ig_user_id, username, access_token, token_expires_at, webhook_fields, api_host }) {
  await db.prepare(`
    INSERT INTO ig_account (id, ig_user_id, username, access_token, token_expires_at, connected_at, refreshed_at, webhook_fields, api_host)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      ig_user_id = excluded.ig_user_id,
      username = excluded.username,
      access_token = excluded.access_token,
      token_expires_at = excluded.token_expires_at,
      connected_at = excluded.connected_at,
      refreshed_at = excluded.refreshed_at,
      webhook_fields = excluded.webhook_fields,
      api_host = excluded.api_host
  `).bind(ig_user_id, username || null, access_token, token_expires_at || null, now(), now(), webhook_fields || null, api_host || 'instagram').run();
}

export class IgApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

// Meta 호출 한도 초과 (앱/사용자/비즈니스 단위). 한 시간 정도 지나면 풀린다.
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80002, 80006]);
export function isRateLimited(e) {
  const code = e && e.payload && e.payload.error && e.payload.error.code;
  return RATE_LIMIT_CODES.has(Number(code));
}
export const RATE_LIMIT_MSG = '인스타그램 API 호출 한도를 초과했습니다. 약 1시간 뒤 다시 시도하세요. (새 댓글·DM은 실시간 알림으로 계속 들어옵니다)';

// auth: 계정 행({ access_token, api_host }) 또는 토큰 문자열(instagram 호스트)
// path: '/123/media' 처럼 슬래시로 시작. params 는 쿼리, body 는 JSON 바디(POST)
export async function igFetch(env, auth, path, { method = 'GET', params = {}, body = null } = {}) {
  const token = typeof auth === 'string' ? auth : auth.access_token;
  const host = typeof auth === 'string' ? 'instagram' : auth.api_host || 'instagram';
  const url = new URL(`${apiBase(env, host)}${path}`);
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  });
  url.searchParams.set('access_token', token);

  const init = { method, headers: {} };
  if (body) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url.toString(), init);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = { raw: text };
  }
  if (!res.ok || data.error) {
    const e = data.error || {};
    const msg = e.message || e.error_user_msg || `Instagram API ${res.status}`;
    throw new IgApiError(msg, res.status, data);
  }
  return data;
}

// 토큰이 10일 이내 만료면 갱신 (long-lived 토큰은 발급 24시간 후부터 갱신 가능)
export async function refreshTokenIfNeeded(env, db, account) {
  if (!account) return account;
  if (account.api_host === 'facebook') return account; // 시스템 사용자 토큰은 만료 없음
  const TEN_DAYS = 1000 * 60 * 60 * 24 * 10;
  const ONE_DAY = 1000 * 60 * 60 * 24;
  const expiresSoon = !account.token_expires_at || account.token_expires_at - now() < TEN_DAYS;
  const oldEnough = !account.refreshed_at || now() - account.refreshed_at > ONE_DAY;
  if (!expiresSoon || !oldEnough) return account;

  const url = new URL(`${apiBase(env)}/refresh_access_token`);
  url.searchParams.set('grant_type', 'ig_refresh_token');
  url.searchParams.set('access_token', account.access_token);
  const res = await fetch(url.toString());
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    await setSetting(db, 'token_refresh_error', JSON.stringify({ at: now(), data }));
    return account;
  }
  const expiresAt = now() + (data.expires_in || 60 * 60 * 24 * 60) * 1000;
  await db.prepare('UPDATE ig_account SET access_token = ?, token_expires_at = ?, refreshed_at = ? WHERE id = 1')
    .bind(data.access_token, expiresAt, now()).run();
  await setSetting(db, 'token_refresh_error', null);
  return { ...account, access_token: data.access_token, token_expires_at: expiresAt, refreshed_at: now() };
}

// 날짜 문자열(ISO 또는 +0000 형식) → epoch ms
export function toMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  const s = String(value).replace(/\+0000$/, 'Z');
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

export function siteOrigin(request) {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

// 상대 프로필(이름/팔로우 여부) 조회 — 응답 지연을 피하려고 백그라운드로 실행
export async function fetchProfile(env, account, participantId) {
  if (!account) return;
  try {
    const p = await igFetch(env, account, `/${participantId}`, {
      params: { fields: 'name,username,profile_pic,is_user_follow_business' },
    });
    await env.DB.prepare(`
      UPDATE conversations SET participant_username = ?, profile_pic = ?, is_follower = ? WHERE participant_id = ?
    `).bind(p.username || p.name || null, p.profile_pic || null,
      typeof p.is_user_follow_business === 'boolean' ? (p.is_user_follow_business ? 1 : 0) : null,
      participantId).run();
    if (p.username) await mergeImportedDm(env.DB, participantId, p.username);
  } catch (_) {
    // 프로필 조회 실패는 무시 (상대가 계정을 비공개로 했거나 권한 문제)
  }
}

// 내보내기 파일로 넣어 둔 과거 DM('dyi:<아이디>')을 진짜 대화로 합친다. 인스타 API 로 받은 구간과 겹치는 과거분은 지운다.
export async function mergeImportedDm(db, participantId, username) {
  const tmp = `dyi:${username}`;
  const r = await db.prepare('UPDATE messages SET participant_id = ? WHERE participant_id = ?').bind(participantId, tmp).run();
  if (!r.meta || !r.meta.changes) return;
  await db.prepare(`
    DELETE FROM messages WHERE participant_id = ?1 AND id LIKE 'dyi_%'
      AND timestamp >= (SELECT MIN(timestamp) FROM messages WHERE participant_id = ?1 AND id NOT LIKE 'dyi_%')
  `).bind(participantId).run();
}

// 붙여넣은 토큰으로 연결 정보 파악: 호스트, Instagram 계정 ID, 사용자명, 만료
// ig_user_id 를 주면 그 계정으로 확정, 없으면 토큰 정보에서 찾는다.
export async function detectToken(env, token, igUserIdHint) {
  const tried = [];
  const order = guessHost(token) === 'instagram' ? ['instagram', 'facebook'] : ['facebook', 'instagram'];
  for (const host of order) {
    const auth = { access_token: token, api_host: host };
    try {
      if (host === 'instagram') {
        const me = await igFetch(env, auth, '/me', { params: { fields: 'user_id,username' } });
        const id = String(igUserIdHint || me.user_id || me.id);
        return { api_host: host, ig_user_id: id, username: me.username || null, token_expires_at: now() + 60 * 86400000 };
      }
      // facebook: debug_token 으로 권한 대상(Instagram 계정 ID)과 만료 확인
      let ids = [];
      let expiresAt = null;
      try {
        const dbg = await igFetch(env, auth, '/debug_token', { params: { input_token: token } });
        const d = dbg.data || {};
        (d.granular_scopes || []).forEach((g) => {
          if (/^instagram_/.test(g.scope)) (g.target_ids || []).forEach((t) => ids.push(String(t)));
        });
        if (d.expires_at && d.expires_at > 0) expiresAt = d.expires_at * 1000;
      } catch (e) {
        tried.push(`debug_token: ${e.message}`);
      }
      if (igUserIdHint) ids = [String(igUserIdHint)];
      ids = [...new Set(ids)];
      if (!ids.length) {
        // 페이지 연결형 토큰인 경우
        try {
          const pages = await igFetch(env, auth, '/me/accounts', { params: { fields: 'instagram_business_account{id,username}' } });
          (pages.data || []).forEach((p) => p.instagram_business_account && ids.push(String(p.instagram_business_account.id)));
        } catch (e) {
          tried.push(`me/accounts: ${e.message}`);
        }
      }
      for (const id of ids) {
        try {
          const ig = await igFetch(env, auth, `/${id}`, { params: { fields: 'id,username' } });
          if (ig.username) return { api_host: host, ig_user_id: String(ig.id || id), username: ig.username, token_expires_at: expiresAt };
        } catch (e) {
          tried.push(`${id}: ${e.message}`);
        }
      }
      if (!ids.length) tried.push('facebook: 토큰에서 Instagram 계정 ID를 찾지 못했습니다.');
    } catch (e) {
      tried.push(`${host}: ${e.message}`);
    }
  }
  const err = new Error('토큰을 확인하지 못했습니다.');
  err.tried = tried;
  throw err;
}

// 웹훅 구독 시도 (호스트별로 엔드포인트가 다를 수 있어 실패는 기록만)
export async function subscribeWebhooks(env, account, fields = 'comments,messages') {
  try {
    await igFetch(env, account, `/${account.ig_user_id}/subscribed_apps`, { method: 'POST', params: { subscribed_fields: fields } });
    return { ok: true, fields };
  } catch (e) {
    return { ok: false, error: e.message, payload: e.payload };
  }
}

// ── 자료(킷) 자동 연결 ──
// 짧은 요청 댓글(30자 이내)에 자료 키워드가 3번 이상 나오면 그 게시물의 기본 자료로 연결한다.
const KIT_MIN_HITS = 3;

function kitKeywords(kit) {
  return String(kit.keyword || '').split(',').map((k) => k.trim()).filter(Boolean);
}

// 게시물별 짧은 댓글 목록 → { mediaId: kitId }
export function pickKitsForMedia(kits, commentsByMedia) {
  const out = {};
  for (const [mediaId, texts] of Object.entries(commentsByMedia)) {
    let best = null;
    for (const k of kits) {
      const n = texts.filter((t) => kitKeywords(k).some((kw) => t.includes(kw))).length;
      if (n >= KIT_MIN_HITS && (!best || n > best.n)) best = { id: k.id, n };
    }
    if (best) out[mediaId] = best.id;
  }
  return out;
}

// 새 댓글 1건이 들어왔을 때: 자료 키워드가 들어 있고 게시물에 자료가 없으면 연결 시도 (쿼리 최대 4회)
export async function autoAssignKit(db, mediaId, text) {
  try {
    const kits = (await db.prepare("SELECT id, keyword FROM dm_kits WHERE keyword IS NOT NULL AND keyword != ''").all()).results;
    const t = String(text || '');
    if (!t || t.length > 30 || !kits.some((k) => kitKeywords(k).some((kw) => t.includes(kw)))) return;
    const media = await db.prepare('SELECT dm_kit_id, caption FROM media WHERE id = ?').bind(mediaId).first();
    if (!media || media.dm_kit_id) return;
    if (String(media.caption || '').includes('공동구매')) return; // 공구 글은 제품명 댓글로 오연결되므로 제외
    const rows = (await db.prepare('SELECT text FROM comments WHERE media_id = ? AND is_mine = 0 AND length(text) <= 30 LIMIT 500').bind(mediaId).all()).results;
    const pick = pickKitsForMedia(kits, { [mediaId]: rows.map((r) => r.text || '') });
    if (pick[mediaId]) await db.prepare('UPDATE media SET dm_kit_id = ? WHERE id = ? AND dm_kit_id IS NULL').bind(pick[mediaId], mediaId).run();
  } catch (_) {
    // 자동 연결 실패는 응대에 영향 없음
  }
}

// 캡션·링크가 없는 게시물 정보를 인스타에서 채운다 (웹훅으로 먼저 들어온 댓글의 원글 등).
// 실패해도 synced_at 을 기록해 하루 동안은 다시 시도하지 않는다 (삭제된 글 등으로 호출이 반복되지 않게).
export async function fillMediaInfo(env, account, mediaId) {
  if (!account || !mediaId) return false;
  const db = env.DB;
  try {
    const m = await igFetch(env, account, `/${mediaId}`, {
      params: { fields: 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,comments_count,like_count' },
    });
    await db.prepare(`
      UPDATE media SET caption = ?, media_type = ?, media_url = ?, thumbnail_url = ?, permalink = ?, timestamp = ?,
        comments_count = ?, like_count = ?, synced_at = ?
      WHERE id = ?
    `).bind(m.caption || '', m.media_type || null, m.media_url || null, m.thumbnail_url || null, m.permalink || null,
      toMs(m.timestamp), m.comments_count || 0, m.like_count || 0, now(), String(mediaId)).run();
    return true;
  } catch (e) {
    // 광고(홍보하기)로 집행한 캐러셀은 웹훅이 '하위 이미지' ID 를 보내는데, 하위 이미지는 캡션을 주지 않는다.
    // → 그 게시물에 달린 댓글 하나로 진짜 게시물(광고 캐러셀) ID 를 찾아, 그 정보를 이 행에 채운다.
    if (/carousel children/i.test(String(e && e.message))) {
      if (await fillFromParentMedia(env, account, mediaId)) return true;
    }
    await db.prepare('UPDATE media SET synced_at = ? WHERE id = ?').bind(now(), String(mediaId)).run();
    return false;
  }
}

async function fillFromParentMedia(env, account, childId) {
  const db = env.DB;
  try {
    const c = await db.prepare('SELECT id FROM comments WHERE media_id = ? ORDER BY timestamp DESC LIMIT 1').bind(String(childId)).first();
    if (!c) return false;
    const cm = await igFetch(env, account, `/${c.id}`, { params: { fields: 'media{id}' } });
    const parentId = cm.media && cm.media.id;
    if (!parentId || String(parentId) === String(childId)) return false;
    const m = await igFetch(env, account, `/${parentId}`, {
      params: { fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,comments_count,like_count' },
    });
    const kids = await igFetch(env, account, `/${childId}`, { params: { fields: 'media_url' } }).catch(() => ({}));
    await db.prepare(`
      UPDATE media SET caption = ?, media_type = ?, media_url = ?, thumbnail_url = ?, permalink = ?, timestamp = ?,
        comments_count = ?, like_count = ?, synced_at = ?
      WHERE id = ?
    `).bind(m.caption || '', m.media_product_type === 'AD' ? 'AD' : m.media_type || null, kids.media_url || m.media_url || null,
      m.thumbnail_url || kids.media_url || null, m.permalink || null, toMs(m.timestamp), m.comments_count || 0, m.like_count || 0,
      now(), String(childId)).run();
    return true;
  } catch (_) {
    return false;
  }
}

// 캡션 없는 게시물 몇 개를 백그라운드로 채운다 (목록을 열 때마다 조금씩)
export async function fillMissingMedia(env, limit = 5) {
  const account = await getAccount(env.DB);
  if (!account) return;
  const rows = await env.DB.prepare(`
    SELECT id FROM media WHERE caption IS NULL AND (synced_at IS NULL OR synced_at < ?)
    ORDER BY COALESCE(timestamp, 0) DESC LIMIT ?
  `).bind(now() - 86400000, limit).all();
  for (const r of rows.results) await fillMediaInfo(env, account, r.id);
}

const NAME_OK = new Set(['약사', '어머', '아버', '선생', '고객', '남편', '부모', '할머', '할아버', '언니', '형', '누나', '오빠', '사장', '원장', '아드', '따', '여러분']);

// 고객 글 비식별: @아이디·전화·이메일·구매 인증 번호·'○○님' 호칭 이름 제거 (상담 기록 내려받기, AI 초안 맥락)
export function scrub(text) {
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
