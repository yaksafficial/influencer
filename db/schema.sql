-- 고객 응대 인박스(inbox.html) 용 Cloudflare D1 스키마
-- 적용: wrangler d1 execute influencer-inbox --remote --file=db/schema.sql
-- 모든 시각은 epoch milliseconds (INTEGER)

-- 연결된 Instagram 프로페셔널 계정 (단일 행, id = 1)
CREATE TABLE IF NOT EXISTS ig_account (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  ig_user_id       TEXT NOT NULL,
  username         TEXT,
  access_token     TEXT NOT NULL,
  token_expires_at INTEGER,
  connected_at     INTEGER NOT NULL,
  refreshed_at     INTEGER,
  webhook_fields   TEXT,
  api_host         TEXT DEFAULT 'instagram'  -- instagram | facebook(통합 로그인)
);

-- 게시물 (API 동기화 캐시)
CREATE TABLE IF NOT EXISTS media (
  id              TEXT PRIMARY KEY,
  caption         TEXT,
  media_type      TEXT,
  media_url       TEXT,
  thumbnail_url   TEXT,
  permalink       TEXT,
  timestamp       INTEGER,
  comments_count  INTEGER DEFAULT 0,
  like_count      INTEGER DEFAULT 0,
  dm_kit_id       INTEGER,          -- 이 게시물 댓글에 보낼 기본 자료(킷)
  synced_at       INTEGER
);

-- 댓글 (웹훅 실시간 + API 동기화)
CREATE TABLE IF NOT EXISTS comments (
  id                     TEXT PRIMARY KEY,
  media_id               TEXT,
  parent_id              TEXT,
  from_user_id           TEXT,
  from_username          TEXT,
  text                   TEXT,
  timestamp              INTEGER NOT NULL,
  is_mine                INTEGER DEFAULT 0,   -- 내 계정이 단 댓글(답글)
  status                 TEXT DEFAULT 'open', -- open | done
  handled_by             TEXT,
  replied_at             INTEGER,
  private_reply_sent_at  INTEGER,
  private_reply_kit_id   INTEGER,
  private_reply_by       TEXT,
  private_reply_mode     TEXT,                -- text | attachment
  source                 TEXT,                -- webhook | sync
  created_at             INTEGER NOT NULL,
  deleted_at             INTEGER              -- 고객이 지운 댓글 (발송 실패로 확인된 시각)
);
-- 기존 DB: ALTER TABLE comments ADD COLUMN deleted_at INTEGER;  (2026-12-12 적용)
CREATE INDEX IF NOT EXISTS idx_comments_media ON comments (media_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_comments_status ON comments (status, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments (parent_id);
CREATE INDEX IF NOT EXISTS idx_comments_ts ON comments (timestamp DESC);

-- DM 대화 (상대 Instagram-scoped user id 기준)
CREATE TABLE IF NOT EXISTS conversations (
  participant_id        TEXT PRIMARY KEY,
  api_conversation_id   TEXT,
  participant_username  TEXT,
  profile_pic           TEXT,
  is_follower           INTEGER,   -- 1: 나를 팔로우함, 0: 아님, NULL: 미확인
  last_message_at       INTEGER,
  last_inbound_at       INTEGER,   -- 상대가 마지막으로 보낸 시각 (24시간 윈도우 계산)
  api_synced_at         INTEGER,   -- 인스타에서 메시지를 받아 온 시점의 대화 갱신 시각 (동기화 건너뛰기 기준)
  last_text             TEXT,
  unread                INTEGER DEFAULT 0,
  status                TEXT DEFAULT 'open',  -- open | done
  assigned_to           TEXT,
  note                  TEXT,
  updated_at            INTEGER
);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_status ON conversations (status, last_message_at DESC);

-- DM 메시지
CREATE TABLE IF NOT EXISTS messages (
  id               TEXT PRIMARY KEY,   -- mid
  participant_id   TEXT NOT NULL,
  direction        TEXT NOT NULL,      -- in | out
  text             TEXT,
  attachments      TEXT,               -- JSON
  timestamp        INTEGER NOT NULL,
  sent_by          TEXT,               -- 직원 이름 (내 웹에서 보낸 경우)
  source           TEXT,               -- webhook | sync | app
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages (participant_id, timestamp);

-- 자료 킷 (댓글 요청자에게 보낼 정리본)
CREATE TABLE IF NOT EXISTS dm_kits (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL,
  text             TEXT NOT NULL,      -- 본문 (링크 포함 가능)
  attachment_url   TEXT,               -- 공개 HTTPS URL (선택)
  attachment_type  TEXT,               -- image | video | audio | file
  keyword          TEXT,               -- 요청 댓글 판별용 키워드 (선택, 쉼표 구분)
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER
);

-- 직원 계정 (owner 는 환경변수 INBOX_ADMIN_PASSWORD 로 로그인, 여기엔 없음)
CREATE TABLE IF NOT EXISTS staff (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  salt           TEXT NOT NULL,
  active         INTEGER DEFAULT 1,
  created_at     INTEGER NOT NULL
);

-- 로그인 세션
CREATE TABLE IF NOT EXISTS sessions (
  token       TEXT PRIMARY KEY,
  staff_name  TEXT NOT NULL,
  role        TEXT NOT NULL,          -- owner | staff
  expires_at  INTEGER NOT NULL
);

-- 활동 로그 (누가 무엇을 했는지)
CREATE TABLE IF NOT EXISTS activity_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_name   TEXT,
  action       TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  detail       TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_log_created ON activity_log (created_at DESC);

-- 기타 설정 / 웹훅 수신 기록
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT
);

-- 공구 일정·구성·공구가 (맥미니 중계 스크립트가 친한스토어 어드민에서 받아 하루 몇 회 전송)
-- 고객 답변 초안용. 정산·커미션·연락처 등 내부 정보는 저장하지 않는다.
-- stage: 일정확정 | 옵션선택 | 진행예정 | 진행중 | 진행종료  (취소 C0/C4 는 받지 않음)
CREATE TABLE IF NOT EXISTS gonggu_plans (
  plan_idx     INTEGER PRIMARY KEY,   -- 친한스토어 group_purchase_plan_idx
  title        TEXT NOT NULL,
  brand        TEXT,
  step_code    TEXT,                  -- T4 T6 T8 Y0 Y8
  stage        TEXT,
  start_at     TEXT,                  -- 'YYYY-MM-DDTHH:MM:SS' (KST)
  end_at       TEXT,
  products     TEXT,                  -- JSON [{name, alias, category}]
  options      TEXT,                  -- JSON [{name, box_count, sale_price, discount_rate, price, gift}] (진행종료는 비움)
  comment_event INTEGER DEFAULT 0,    -- 댓글 이벤트 여부
  synced_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gonggu_start ON gonggu_plans (start_at);

-- ── AI 답변 초안 ──────────────────────────────────────────
-- 상담 지식 문서 (맥미니 옵시디언 보관함 → 매일 업로드: 답변 스타일 가이드, 판단 기준)
CREATE TABLE IF NOT EXISTS kb_docs (
  key         TEXT PRIMARY KEY,       -- style | criteria
  title       TEXT,
  body        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- 제품 지식 조각 (약사피셜 RAG 앱 src/chunks.js = 노션 2층 지식문서에서 생성)
CREATE TABLE IF NOT EXISTS kb_chunks (
  chunk_id  TEXT PRIMARY KEY,
  product   TEXT,
  aliases   TEXT,                     -- 쉼표 구분
  section   TEXT,
  text      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_product ON kb_chunks (product);

-- 공구템 사용설명서(질문답)·오픈피드 조각 — 맥미니 guides.py (~/Documents 의 약사님 자료). 지난 공구 가격·날짜 줄은 제외됨
CREATE TABLE IF NOT EXISTS kb_guides (
  id        TEXT PRIMARY KEY,
  product   TEXT NOT NULL,
  aliases   TEXT,                     -- 쉼표 구분
  kind      TEXT,                     -- 사용설명서 | 오픈피드
  section   TEXT,                     -- 'Q. …' 또는 '오픈피드 n'
  text      TEXT NOT NULL,
  source    TEXT
);
CREATE INDEX IF NOT EXISTS idx_kb_guides_product ON kb_guides (product);

-- 댓글·DM 답변 초안 (자동 발송 없음: 사람이 확인 후 전송)
-- target_type: comment(댓글 id) | dm(participant_id). source_id: 초안을 만든 기준 글(댓글 id / 마지막 고객 메시지 id)
CREATE TABLE IF NOT EXISTS drafts (
  target_type  TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  source_id    TEXT,
  question     TEXT,
  draft        TEXT,
  kind         TEXT,                  -- 공구 | 상담 | 자료요청 | 인사 | 기타
  basis        TEXT,                  -- JSON ["과거답변","지식문서","공구데이터"]
  need_check   INTEGER DEFAULT 0,
  check_reason TEXT,
  model        TEXT,
  status       TEXT DEFAULT 'ready',  -- ready | error
  error        TEXT,
  created_by   TEXT,                  -- auto | 직원 이름
  created_at   INTEGER NOT NULL,
  used_at      INTEGER,               -- [넣기]를 누른 시각
  in_tokens    INTEGER,
  out_tokens   INTEGER,
  cache_read   INTEGER,
  PRIMARY KEY (target_type, target_id)
);

-- 정답 카드: 주제별로 정리한 약사 답변 방향 (원본 = 맥미니 옵시디언 '상담지식/카드/*.md', 매일 밤 업로드)
-- status: pending(검토대기, 약사 과거 답변에서 자동 정리) | confirmed(약사 확정 — 초안 최우선 근거)
CREATE TABLE IF NOT EXISTS kb_cards (
  key         TEXT PRIMARY KEY,       -- 파일 이름
  topic       TEXT NOT NULL,
  keywords    TEXT,                   -- 쉼표 구분
  body        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  updated_at  INTEGER NOT NULL
);
-- 초안 토큰 사용량 (비용 확인용). 기존 DB: ALTER TABLE drafts ADD COLUMN ... (2026-12-12 적용)
--   in_tokens INTEGER, out_tokens INTEGER, cache_read INTEGER

-- 상담 사례 (질문→답변 쌍, 비식별). 맥미니 cases.jsonl → /api/ig/knowledge. AI 초안이 DM 과거 답변을 여기서 찾는다
-- (원본 messages 는 내보내기 기록까지 수만 건이라 초안마다 훑으면 D1 읽기 한도에 걸림)
CREATE TABLE IF NOT EXISTS kb_cases (
  id   TEXT PRIMARY KEY,
  ch   TEXT NOT NULL,          -- 댓글 | DM | DM과거
  q    TEXT NOT NULL,
  a    TEXT NOT NULL,
  at   INTEGER NOT NULL
);

-- 고객 메모 (DM 상대별 건강 이력 요약, AI 정리). 이름·연락처는 저장하지 않음
CREATE TABLE IF NOT EXISTS customer_profiles (
  participant_id  TEXT PRIMARY KEY,
  profile         TEXT,                -- JSON
  covered_until   INTEGER,             -- 요약에 반영한 마지막 메시지 시각
  msg_count       INTEGER,
  model           TEXT,
  in_tokens       INTEGER,
  out_tokens      INTEGER,
  status          TEXT,                -- ready | error
  error           TEXT,
  updated_at      INTEGER NOT NULL
);
