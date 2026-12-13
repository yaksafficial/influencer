// /api/ig/* 전체에 적용되는 세션 검사.
// 공개 경로(웹훅, OAuth 콜백, 로그인)는 통과시키고, 나머지는 로그인 필수.
import { getSession, error } from './_lib.js';

const PUBLIC_PATHS = new Set([
  '/api/ig/webhook',
  '/api/ig/callback',
  '/api/ig/auth/login',
  '/api/ig/sso',
]);

export async function onRequest(context) {
  const { pathname } = new URL(context.request.url);

  if (!context.env.DB) {
    return error('D1 바인딩(DB)이 설정되지 않았습니다. wrangler.toml 의 d1_databases 를 확인하세요.', 500);
  }

  if (PUBLIC_PATHS.has(pathname)) {
    return context.next();
  }
  // 맥미니 에이전트는 세션 대신 GONGGU_RELAY_SECRET 으로 인증 (각 파일에서 checkAgentAuth 로 검사)
  //  - POST /api/ig/gonggu : 공구 데이터 중계
  //  - GET  /api/ig/cases  : 비식별 상담 기록 내려받기 (옵시디언 지식베이스·학습 루프)
  //  - POST /api/ig/knowledge : 답변 스타일 가이드·판단 기준·정답 카드·지식 조각 업로드 (AI 초안용)
  //  - POST /api/ig/cards/propose : 상담 사례 → 정답 카드 제안 (저장 없음)
  //  - POST /api/ig/dm-import : 인스타 '내 정보 다운로드' DM 과거 기록 넣기
  //  - POST /api/ig/assist-context : 근무앱 상담 어시스턴트용 근거 묶음 (ASSIST_SECRET, 읽기 전용)
  const AGENT_POST = ['/api/ig/gonggu', '/api/ig/knowledge', '/api/ig/cards/propose', '/api/ig/dm-import', '/api/ig/assist-context'];
  const agentPost = context.request.method === 'POST' && AGENT_POST.includes(pathname);
  if (agentPost || pathname === '/api/ig/cases') {
    return context.next();
  }

  const session = await getSession(context);
  if (!session) {
    return error('로그인이 필요합니다.', 401, { code: 'unauthenticated' });
  }
  context.data.session = session;
  try {
    return await context.next();
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/limit|exceeded|too many/i.test(msg) && /d1|sql|query|rows/i.test(msg)) {
      return error('오늘 Cloudflare 무료 사용량 한도에 도달했습니다. 매일 오전 9시(한국 시간)에 다시 풀립니다.', 503, { code: 'd1_limit', detail: msg.slice(0, 200) });
    }
    return error(`서버 오류: ${msg.slice(0, 200)}`, 500);
  }
}
