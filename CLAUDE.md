# 공동구매 캘린더 & AI 스터디 플랫폼

## 프로젝트 개요
친한스토어 어드민 REST API에서 공동구매 데이터를 실시간으로 읽어와, 인스타그램용 월간 캘린더 이미지(1080x1350, 4:5비율)를 생성하는 정적 웹페이지. AI 그룹 스터디 신청 및 관리 기능 포함.

## 기술 스택
- 순수 HTML + CSS + JavaScript (프레임워크/빌드 도구 없음)
- 친한스토어 어드민 REST API (캘린더 + 대시보드 공유)
- Google Apps Script (스터디 폼 → 스프레드시트 연동)
- html2canvas (DOM → PNG 변환)
- Cloudflare Pages 정적 배포

## 프로젝트 구조
```
influencer/
├── index.html                ← 공동구매 캘린더 (메인 앱)
├── event.html                ← 이벤트 당첨자 배송지 입력 폼
├── event-admin.html          ← 이벤트 당첨자 관리자 대시보드
├── study.html                ← AI 스터디 신청 폼
├── study-admin.html          ← 스터디 관리자 대시보드
├── study-raffle.html         ← 스터디 그룹 추첨 룰렛
├── study-curriculum.html     ← 스터디 커리큘럼 안내 페이지
├── study-skills-practice.html← 스킬 실습 가이드 (수업 자료)
├── dashboard.html            ← 공구 매출 대시보드 (API 직접 호출)
├── inbox.html                ← 고객 응대 인박스 (인스타 댓글/DM 응대, 자료 DM 발송)
├── privacy.html, data-deletion.html ← 인박스(Meta 앱 '약사피셜 CS') 개인정보처리방침·데이터 삭제 안내 (앱 게시 필수 URL)
├── db/schema.sql             ← 인박스용 Cloudflare D1 스키마
├── wrangler.toml             ← Pages 설정 + D1 바인딩(DB)
├── functions/
│   ├── api/[[path]].js       ← Cloudflare Pages CORS 프록시
│   └── api/ig/               ← 인박스 백엔드 (Instagram API with Instagram Login)
│       ├── _lib.js           ← 공용: 세션, 비밀번호 해시, IG API 클라이언트, 토큰 갱신
│       ├── _middleware.js    ← 세션 검사 (webhook/callback/login 제외)
│       ├── webhook.js        ← Meta 웹훅 수신 (서명 검증, comments/messages → D1)
│       ├── connect.js, callback.js ← Business Login OAuth (장기 토큰, 웹훅 구독)
│       ├── status.js         ← 헬스체크 (토큰 만료, API, DM 접근, 웹훅 수신)
│       ├── media.js, comments.js, comments/reply.js, comments/private-reply.js
│       ├── conversations.js, messages/send.js
│       ├── gonggu.js, cases.js  ← 맥미니 에이전트용 (공구 스냅샷 수신, 비식별 상담 기록)
│       ├── _draft.js, draft.js, knowledge.js, cards/propose.js ← AI 답변 초안·정답 카드
│       ├── profile.js        ← 고객메모 (DM 상대 건강 이력 AI 정리)
│       ├── dm-import.js      ← 인스타 내보내기 DM 과거 기록 넣기 (맥미니)
│       ├── assist-context.js ← 근무앱 상담 어시스턴트(RAG 앱)용 근거 묶음 (카드·과거 답변·사용설명서·공구)
│       └── kits.js, staff.js, log.js, auth/*
├── event-prompt.md           ← 당첨자폼 상세 스펙 (참조용)
├── CLAUDE.md                 ← 이 파일
├── PLAN.md                   ← 프로젝트 플랜
├── README.md                 ← 프로젝트 소개
└── .claude/
    └── commands/             ← Claude Code 커스텀 명령어 (스킬)
```

## 커스텀 스킬 (슬래시 명령어)
| 명령어 | 설명 |
|--------|------|
| `/공구캘린더` | 공동구매 캘린더(index.html) 생성/수정 |
| `/당첨자폼` | 이벤트 당첨자 배송지 폼(event.html, event-admin.html) 생성/수정 |
| `/커리큘럼` | AI 스터디 커리큘럼(study-curriculum.html) 생성/수정 |
| `/공구대시보드` | 공구 매출 대시보드(dashboard.html) 수정 |
| `/프록시` | Cloudflare Pages Functions CORS 프록시 생성/수정 |
| `/deploy` | Cloudflare Pages 배포 |
| `/add-product` | 캘린더에 새 제품 매핑 추가 |
| `/setup` | 프로젝트 설정 상태 점검 |

## 핵심 규칙
- **단일 파일 유지**: 각 페이지는 HTML 하나에 CSS + JS 포함. 외부 파일 분리 금지.
- **빌드 없음**: 정적 호스팅. Cloudflare Pages 배포.
- **토큰/키 하드코딩 금지**: 사용자가 UI에서 로그인 또는 직접 입력. localStorage에 저장.
  - 예외: `inbox.html` 은 직원과 데이터를 공유해야 하므로 서버(Pages Functions + D1)를 사용. 비밀값은 Cloudflare 환경변수(`IG_APP_SECRET`, `IG_WEBHOOK_VERIFY_TOKEN`, `INBOX_ADMIN_PASSWORD`, `CS_SSO_SECRET`, `GONGGU_RELAY_SECRET`, `ANTHROPIC_API_KEY`, `KB_SYNC_SECRET`, `ASSIST_SECRET`)에만 둔다.
- **CSS 변수 사용**: 테마 색상은 `--accent` (RGB), `--accent-hex` (HEX) 변수 사용.
- **pseudo-element 사용 금지**: html2canvas 호환성 문제로 실제 DOM 요소 사용 (`.calendar-bg`, `.week-line`, `.date-circle`).

## 페이지별 설명

### index.html (공동구매 캘린더)
- 친한스토어 REST API로 공구 데이터 실시간 연동 (대시보드와 인증 공유)
- Bearer JWT 토큰 인증 (ID/PW + 2FA), `dashboard_bearer_token` localStorage 키 공유
- 상태 코드 필터: T4(일정확정), T6(옵션선택), T8(진행예정), Y0(진행중)만 표시 (Y8=진행종료, C0·C4=취소 — 2026-12 관리자 화면 탭 건수로 확인)
- 인스타그램 4:5 비율 캘린더 자동 생성
- 제품명/설명/배지 인라인 편집, 테마 색상 변경, PNG 다운로드

### study.html (스터디 신청 폼)
- AI 그룹 스터디 참가 신청서
- Google Apps Script를 통해 Google Sheets에 데이터 저장
- Apps Script URL은 localStorage(`study_script_url`)에 저장

### study-admin.html (관리자 대시보드)
- 스터디 신청자 목록 조회 및 관리
- Apps Script 코드 템플릿 제공
- 설정 탭에서 Apps Script URL 관리

### study-raffle.html (그룹 추첨 룰렛)
- 신청자를 2개 스터디 그룹(A/B)으로 나누는 룰렛 추첨 페이지
- localStorage(`study_submissions`)에서 신청자 자동 로드, 또는 직접 명단 입력
- SVG 기반 룰렛 회전 애니메이션 (5~6바퀴 cubic-bezier ease-out)
- 화살표가 가리키는 사람을 A/B에 번갈아 배정 (배정 후 룰렛에서 제거)
- 결과를 PNG 저장 / 클립보드 복사 가능

### study-curriculum.html (커리큘럼 페이지)
- 4주 AI 스터디 커리큘럼 안내
- 호스트 3명 + 게스트 6명 (최대 9명)
- 오프라인 1시간 미팅 + 과제 수행 방식
- 하단 CTA로 신청 폼(study.html) 연결

### inbox.html (고객 응대 인박스)
- Instagram API with Instagram Login (Facebook 페이지 불필요). 권한: `instagram_business_basic`, `instagram_business_manage_comments`, `instagram_business_manage_messages`
- 댓글 인박스: 게시물별 댓글 조회, 공개 답글, 숨기기, 처리 상태. 웹훅 실시간 + [동기화] 버튼
- 자료 DM: 댓글 작성자에게 Private Reply 로 자료(킷) 발송. **댓글당 1회, 작성 후 7일 이내** (Meta 강제). 첨부 시도 후 실패하면 본문(링크)으로 대체
- DM 인박스: 대화 목록/스레드/전송. 인스타 앱의 1차/일반/요청 폴더는 API가 제공하지 않으므로 자체 필터(안 읽음·24h 답장 가능·팔로워·담당) 사용. 24시간 윈도우 타이머 표시
- 로그인: `owner`(환경변수 비밀번호) + 직원 계정(D1, PBKDF2). 세션 쿠키 14일. 모든 행동은 activity_log 에 기록
- 계정 연결: **신규 Meta 앱은 통합 로그인(Unified login)만 지원**. 대시보드 '2. 액세스 토큰 생성'에서 받은 토큰을 inbox 설정 › [토큰으로 연결]에 붙여넣음 (`functions/api/ig/token.js`). 토큰 접두어로 호스트 판별: `EAA…` → graph.facebook.com(`api_host='facebook'`, 만료 없음), `IGAA…` → graph.instagram.com(구 Instagram 로그인, 60일·자동 갱신)
- 모든 IG 호출은 `/{ig_user_id}/...` 경로 + `igFetch(env, account, …)` 로 호스트 자동 선택. `IG_APP_SECRET` 은 Meta 앱 시크릿(웹훅 서명 검증)
- 과거 응대 검색: 댓글·DM 상단 검색란 / [검색] 탭 → `GET /api/ig/search?q=&scope=all|comments|dm` (띄어쓰기 단어 AND, LIKE 부분 일치). 댓글은 원 댓글+답글 묶음, DM은 일치 메시지 앞2·뒤3 맥락. 우리 답변에 [복사]
- 과거 기록 채우기: DM 은 인스타 내보내기 파일로 채움(아래 '내 정보 다운로드' 참고) — [이전 대화 더 불러오기] 버튼은 2026-12-12 제거(API `older=1` 은 남아 있음). [동기화]는 유지(DM 웹훅이 빠질 때 최근 대화를 받아 옴). 댓글 동기화는 저장 수 < 인스타 댓글 수인 게시물을 최신순 12개, 게시물당 최대 3페이지(Meta 호출 36회 한도)
- 게시물 목록 기본 정렬은 최근 댓글순(`media?sort=activity`, 업로드순은 `sort=posted`). 캡션 없는 게시물(웹훅으로 먼저 생긴 행)은 `fillMediaInfo`/`fillMissingMedia` 로 채움(실패 시 하루 뒤 재시도)
- 자료 자동화: 자료 키워드가 짧은 댓글(30자 이내)에 3번 이상 → 게시물 기본 자료로 자동 연결(웹훅 `autoAssignKit`, [게시물에 자동 연결] `kits/auto`). 발송 `kit_id:'auto'` = 댓글마다 그 게시물의 자료. 자료 출처는 노션 '명훈약사 라이브러리' → 공개 링크 `https://cut-smile-1fe.notion.site/<페이지ID>`
- DM: Enter 전송/Shift+Enter 줄바꿈(한글 조합 중 무시), [안 읽음으로](CS 내부 표시만). 동기화 건너뛰기 기준은 `conversations.api_synced_at`(웹훅이 last_message_at 을 올려도 다른 앱 답장 누락 안 되게)
- 근무앱 자동 로그인: `GET /api/ig/sso?u=이름&ts=초&sig=HMAC-SHA256(CS_SSO_SECRET, "이름.초")` (유효 10분) → 세션 생성 후 /inbox.html. 기본 권한 명훈약사=owner, 지우약사=staff (`CS_SSO_USERS` 로 변경). 근무앱(yaksa-work-app) `lib/sso.py` 가 같은 방식으로 서명
- D1 적용: `wrangler d1 execute influencer-inbox --remote --file=db/schema.sql`
- 공구 데이터(상담 초안용): 맥미니 `~/yaksa-agent/gonggu-relay/relay.py`(launchd `com.yaksa.gonggu-relay`, 매일 07:10·12:10·17:10·22:10, 로그 `logs/relay.log`. 바탕화면은 macOS 보호 폴더라 예약 실행 불가)가 친한스토어 어드민 API(`api.store.friendly-pharmacist.com`, 기본 python User-Agent 는 403 → 브라우저 UA 필요)에서 일정확정·옵션선택·진행예정·진행중 + 최근 400일 진행종료를 받아 `POST /api/ig/gonggu`(Bearer `GONGGU_RELAY_SECRET`, 세션 예외)로 스냅샷 전송 → D1 `gonggu_plans`. 바뀐 행만 쓰고 스냅샷에 없는 행(취소)은 삭제. 커미션·정산·연락처는 보내지도 저장하지도 않음. 옵션선택(T6) 가격은 미확정일 수 있어 고객에게 안내하지 않음(날짜는 거의 확정). 토큰·설정은 맥미니 `~/.config/yaksa/`(권한 600)
- 상담 기록 내려받기: `GET /api/ig/cases?since=<ms>` (Bearer `GONGGU_RELAY_SECRET`, 세션 예외). 고객 댓글→우리 답글, DM 고객 묶음→우리 답장 묶음을 비식별(@아이디·전화·이메일·구매번호·호칭 이름 제거, 대화는 해시) 후 반환. 맥미니 `~/yaksa-agent/gonggu-relay/cases_sync.py`(launchd `com.yaksa.cases-sync`, 매일 23:40)가 옵시디언 보관함 `~/yaksa-agent/상담지식/`(스타일 가이드·판단 기준·월별 사례·cases.jsonl)에 누적. **고객 상담 내용은 이 공개 저장소에 절대 커밋하지 않는다.**
- AI 답변 초안 (`functions/api/ig/_draft.js`, `draft.js`, `knowledge.js`): 근거 우선순위 ⓪ 정답 카드 [확정](kb_cards) ① 약사 과거 답변(D1 댓글 답글·DM 답장)·카드 [검토대기] ② 판단 기준(kb_docs)·제품 지식(kb_chunks) ③ 없으면 "확인 후 안내" + ⚠️약사 확인. 공구 질문은 gonggu_plans(옵션선택 가격 미안내). 말투는 kb_docs 'style'. Claude API(`ANTHROPIC_API_KEY`, 모델 기본 `claude-opus-5-5`, 바꾸려면 Pages 환경변수 `DRAFT_MODEL`), 구조화 출력. **자동 발송 없음** — 화면의 [넣기] → 사람이 확인·전송
  - 자동 작성: 웹훅으로 들어온 질문형 고객 댓글(하루 80건 상한), DM 은 대화를 열 때 마지막 고객 메시지 기준으로 1회. 나머지는 [✨ AI 초안 쓰기]
  - kb_docs: 맥미니 `kb_upload.py`(cases_sync 끝에서 매일 23:40)가 옵시디언 `01 답변 스타일 가이드`·`02 판단 기준`을 `POST /api/ig/knowledge`(Bearer `GONGGU_RELAY_SECRET`)로 올림 — 옵시디언에서 고치면 다음 날 초안에 반영
  - kb_chunks: 약사피셜 RAG 앱(yaksafficial-rag) `src/chunks.js`(노션 2층 지식문서). rag 저장소에 `src/chunks.js` 가 push 되면(상담 지식화 후 자동) GitHub Actions `cs-kb-sync.yml` → `scripts/push_cs_kb.mjs` 가 `POST /api/ig/knowledge`(Bearer `KB_SYNC_SECRET`, 지식 조각만 가능)로 100개씩 나눠 전체 동기화(바뀐 것만 쓰고 없어진 조각 삭제). rag 저장소 시크릿 `KB_SYNC_SECRET` 필요(값 사본: 맥미니 `~/.config/yaksa/kb_sync_secret.txt`)
  - 정답 카드(kb_cards): 주제별로 약사 답변 방향을 묶은 것. 옵시디언 `상담지식/카드/<주제>.md`. 맥미니 `cards.py`(cases_sync 끝, 매일 23:40)가 ① 체크된 승인 반영(맨 위 '- [x] 약사 확인 완료' = 확정, '## 수정 제안'의 '이 제안 적용/버리기') ② 새 질문형 상담을 `POST /api/ig/cards/propose`(Bearer `GONGGU_RELAY_SECRET`, 저장 없음)로 보내 새 카드/수정 제안 ③ 전체 카드를 knowledge 로 업로드(`cards_full`). 처리한 사례 id 는 `~/.config/yaksa/cards_state.json`. 2026-12-12 첫 생성: 질문형 492건 → 53장(모두 검토대기). '## 근거 사례'·'## 수정 제안'은 서버에 안 올라감
  - 비용: drafts.in_tokens/out_tokens/cache_read 에 기록. 실측(2026-12-12) 초안 1건 약 $0.03~0.08 (45~110원)
  - 공구 문의: 날짜·가격은 gonggu_plans 만 근거(과거 답변·카드의 날짜 사용 금지). 묻는 제품의 진행중·예정·일정확정·옵션선택 일정이 없으면 초안 대신 '[약사님 직접 답변] …' 메모 + need_check (화면에서 [넣기] 버튼 숨김)
  - 인스타 '내 정보 다운로드' DM: 맥미니 `dyi_inbox.py` 가 `POST /api/ig/dm-import`(Bearer `GONGGU_RELAY_SECRET`)로 D1 messages 에 넣음(id `dyi_…`, source 'import', 하루 12,000건 — D1 쓰기 한도, cases_sync 끝에서 이어서). 인박스에 있는 대화는 API 로 받은 구간 이전만 붙이고, 없는 대화는 participant_id `dyi:<아이디>`(DM 목록에 안 나옴, 검색·초안 근거만). 그 고객이 다시 DM 하면 `fetchProfile` → `mergeImportedDm` 으로 합침. 원본은 맥미니 `~/yaksa-agent/인스타_내보내기/`(공개 저장소 금지). 사례화는 `dyi_import.py`(kind 'DM과거')
  - DM 과거 답변 검색은 원본 messages 가 아니라 kb_cases(질문→답변 쌍, 서버에서 scrub)에서 — 맥미니 `cards.py` 가 매일 cases.jsonl 질문형 전체를 `knowledge` 로 올림(`cases_full`, 300개씩). messages 가 수만 건이라 초안마다 훑으면 D1 읽기 한도(하루 500만) 위험
  - 내보내기 DM 의 자동 발송 문구(같은 문장 4회 이상)는 source='import_auto' — 스레드에 [자동 발송]으로 흐리게, 고객메모·AI 는 제외. 상담 메시지 먼저 넣고 자동 발송 기록은 나중에
  - 정답 카드에 내보내기 과거 DM(kind 'DM과거', 2,428건)을 쓰려면 맥미니 `~/.config/yaksa/cards_dyi_ok` 파일 생성(비용 약 2~3만원, 약사 승인 후)
- 공구템 사용설명서·오픈피드 (D1 `kb_guides`): 맥미니 `~/Documents/공구템 사용설명서/`(질문답)·`~/Documents/오픈피드/`(미리캔버스에서 옮긴 약사님 자료)를 `guides.py`(cases_sync 끝, 매일 23:40)가 조각(Q 하나 = 조각, 오픈피드는 1,500자 묶음, 지난 공구 가격·날짜 줄 제외, 중복 제거)으로 만들어 `POST /api/ig/knowledge`(`guides`, `guides_full`)로 올림. 파일 제목 → 제품명·별칭은 guides.py `PRODUCTS` 표(새 제품 파일을 넣으면 여기에 한 줄 추가). AI 초안·근무앱 어시스턴트가 별칭으로 제품을 찾아 대상·용법·주의를 1순위 근거로 사용
- 근무앱 상담 어시스턴트 연결 (`assist-context.js`): 약사피셜 RAG 앱(yaksafficial-rag, Vercel) `api/ask.js` 가 질문마다 `POST /api/ig/assist-context`(Bearer `ASSIST_SECRET`, 읽기 전용·세션 예외)로 정답 카드·비식별 과거 답변·공구 일정(공구 질문일 때)·판단 기준을 받아 노션 청크와 함께 Claude 에 넘김. Vercel 환경변수 `ASSIST_SECRET` 이 없거나 4초 내 응답이 없으면 예전처럼 청크만 사용. 값 사본: 맥미니 `~/.config/yaksa/assist_secret.txt`
- 고객메모 (`profile.js`, D1 `customer_profiles`): DM 스레드 상단 [🗂 고객메모] — 대화(자동 발송 제외)를 읽어 요약·기저 질환·병원약·영양제·불편 증상·가족(관계만)·주의를 연-월과 함께 정리. 이름·아이디·연락처·주소·주문번호는 저장 안 함. 대화를 열 때 메시지 수가 바뀌었으면 자동 갱신(기존 메모 + 새 메시지만 보내는 증분, 하루 150건 상한), [다시 정리]는 전체 재작성. DM AI 초안에 이 메모가 함께 들어감. 비용 실측: 176메시지 대화 1회 약 170원
  - drafts.used_at: [넣기]를 누른 시각 → 학습 루프에서 초안과 실제 보낸 답 비교용

### dashboard.html (공구 매출 대시보드)
- 친한스토어 어드민 REST API 직접 호출 (캘린더와 인증 토큰 공유)
- Bearer JWT 토큰 인증 (ID/PW + Slack 2FA)
- 셀러 목록, 공구 플랜 상세, 상품/옵션/커미션 시각화
- 통계 카드, CSS 바 차트, 정렬/검색/필터 테이블, 상세 모달
- 엑셀/CSV 내보내기

## 친한스토어 API 데이터 매핑
| API 필드 | 캘린더 product 객체 |
|----------|-------------------|
| `group_purchase_plan_idx` | `id` |
| `group_purchase_title` | `title` |
| `start_date` | `startDate` (+ `startDay`, `startYear`, `startMonth` 파싱) |
| `end_date` | `endDate` |
| `image_url` | `thumbnail` |
| (없음) | `salesLink` (빈 문자열) |
| `group_purchase_plan_step_code` | 필터링용 (T4, T6, T8, Y0만 표시) |

## 배포
- **자동 배포**: `main` 에 push 하면 GitHub Actions(`.github/workflows/deploy.yml`)가 Cloudflare Pages 프로젝트 `influencer` 운영(https://influencer-6d1.pages.dev)으로 배포. 다른 브랜치 push 는 미리보기(`https://<브랜치>.influencer-6d1.pages.dev`)로만 배포. 저장소 시크릿 `CLOUDFLARE_API_TOKEN` 필요.
- D1 데이터베이스: `influencer-inbox` (wrangler.toml 의 database_id). 스키마 변경 시 `wrangler d1 execute influencer-inbox --remote --file=db/schema.sql`
- Pages 비밀값(환경변수)은 `wrangler pages secret put <이름> --project-name=influencer` 로 등록
- 수동 배포:
```bash
# Cloudflare Pages (전체 배포)
CLOUDFLARE_API_TOKEN=<토큰> wrangler pages deploy . --project-name=<your-project> --commit-dirty=true
```
- 프로덕션 URL은 본인 Cloudflare Pages 프로젝트명에 따라 달라집니다 (예: `https://<your-project>.pages.dev`)
- 프로젝트명: (예: `influencer`, 본인 환경에 맞게 변경)

## 인박스 운영 주의 (중요)
- **운영 = `main`** (2026-11-09 인박스 작업 브랜치 병합). 오래된 체크아웃(인박스·functions/api/ig 가 없는 상태)에서 `wrangler pages deploy` 를 실행하면 **운영 인박스가 사라진다** → 수동 배포 전 `git pull` 로 최신 main 인지 확인. 보통은 main push 자동 배포만 쓴다.
- Meta 호출 한도(code 4 등)는 시간당. 동기화 버튼은 '바뀐 것만' 조회하고 한도 시 즉시 중단하도록 되어 있음 — 루프·자동 동기화 추가 금지.
- Cloudflare 무료 플랜: D1 하루 읽기 500만·쓰기 10만 행(2026-09부터 초과 시 쿼리 실패, 매일 09:00 KST 초기화), 요청당 쿼리 수 제한. 대량 저장은 '바뀐 행만 쓰기'(ON CONFLICT … WHERE) + 요청당 상한(댓글 동기화 600건) 유지.
- 화면 자동 갱신은 `/api/ig/pulse`(D1 2행) 10초 + 전체 5분. 짧은 주기로 무거운 API 를 부르지 말 것.
- 만료/점검 일정: Cloudflare API 토큰(GitHub 시크릿 `CLOUDFLARE_API_TOKEN`, 권한 Pages·D1 Edit) — 만료 없음 (2026-11-09 변경 확인). Meta 앱 '약사피셜 CS'는 연 1회 '데이터 사용 점검' 요청이 오면 개발자 대시보드에서 완료해야 앱이 제한되지 않음. Meta 토큰은 시스템 사용자 토큰(만료 없음).
- 아직 미해결: DM 실시간 수신·고객 대상 DM 발송은 Meta 고급 액세스(앱 검수) 필요 가능성. privacy.html 의 '최대 1년 보관' 문구와 실제(자동 삭제 없음) 불일치 — 사용자가 보류 결정.

## 주의사항
- html2canvas에서 `createPattern` 0크기 에러 방지를 위해 `CanvasRenderingContext2D.prototype.createPattern`을 monkey-patch함
- 이미지 CORS 우회를 위해 저장 시 canvas/fetch/corsproxy.io 3단계 변환 시도, 실패 시 placeholder 픽셀 대체
- `contenteditable` 요소에는 반드시 `spellcheck="false"` 포함
