// 댓글 목록 / API 동기화 / 상태 변경
import { json, error, readJson, getAccount, refreshTokenIfNeeded, igFetch, toMs, now, logActivity, isRateLimited, RATE_LIMIT_MSG, fillMissingMedia } from './_lib.js';

const COMMENT_FIELDS = 'id,text,timestamp,username,from{id,username},parent_id,hidden,replies{id,text,timestamp,username,from{id,username},parent_id}';

async function upsertComment(db, c, mediaId, myId, source) {
  const fromId = c.from ? String(c.from.id || '') : '';
  const isMine = myId && fromId === myId ? 1 : 0;
  await db.prepare(`
    INSERT INTO comments (id, media_id, parent_id, from_user_id, from_username, text, timestamp, is_mine, status, source, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      media_id = COALESCE(comments.media_id, excluded.media_id),
      from_username = COALESCE(excluded.from_username, comments.from_username),
      text = excluded.text,
      timestamp = excluded.timestamp
    WHERE comments.text IS NOT excluded.text
       OR comments.timestamp IS NOT excluded.timestamp
       OR (comments.media_id IS NULL AND excluded.media_id IS NOT NULL)
       OR (comments.from_username IS NULL AND excluded.from_username IS NOT NULL)
  `).bind(String(c.id), String(mediaId), c.parent_id ? String(c.parent_id) : null, fromId || null,
    (c.from && c.from.username) || c.username || null, c.text || '', toMs(c.timestamp) || now(),
    isMine, isMine ? 'done' : 'open', source, now()).run();
}

// GET /api/ig/comments?media_id=&status=open|done|all&sync=1&limit=
export async function onRequestGet(context) {
  const { env } = context;
  const db = env.DB;
  const url = new URL(context.request.url);
  const mediaId = url.searchParams.get('media_id');
  const status = url.searchParams.get('status') || 'open';
  const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);

  if (url.searchParams.get('sync') === '1') {
    let account = await getAccount(db);
    if (!account) return error('Instagram 계정이 연결되지 않았습니다.', 409);
    account = await refreshTokenIfNeeded(env, db, account);
    const myId = String(account.ig_user_id);

    // 대상 게시물: 지정된 1개, 또는 인스타의 댓글 수가 저장된 댓글 수보다 많은 게시물(최신순 최대 12개).
    // 저장된 게시물 전체가 대상이라, 누를 때마다 오래된 게시물 댓글까지 점차 채워진다.
    // Meta 호출은 한 번에 최대 CALL_BUDGET 회 (게시물당 최대 3페이지 = 150개)
    const CALL_BUDGET = 36;
    const MAX_UPSERTS = 600;
    let calls = 0;
    let partial = false;
    let targets = [];
    if (mediaId) targets = [mediaId];
    else {
      const r = await db.prepare(`
        SELECT m.id FROM media m
        WHERE COALESCE(m.comments_count, 0) > (SELECT COUNT(*) FROM comments c WHERE c.media_id = m.id)
        ORDER BY COALESCE(m.timestamp, 0) DESC LIMIT 12
      `).all();
      targets = r.results.map((x) => x.id);
    }
    let synced = 0;
    for (const mid of targets) {
      if (calls >= CALL_BUDGET || synced >= MAX_UPSERTS) { partial = true; break; }
      try {
        let params = { fields: COMMENT_FIELDS, limit: 50 };
        for (let page = 0; page < 3 && calls < CALL_BUDGET && synced < MAX_UPSERTS; page++) {
          calls++;
          const data = await igFetch(env, account, `/${mid}/comments`, { params });
          for (const c of data.data || []) {
            await upsertComment(db, c, mid, myId, 'sync');
            synced++;
            const replies = (c.replies && c.replies.data) || [];
            for (const r of replies) {
              await upsertComment(db, { ...r, parent_id: r.parent_id || c.id }, mid, myId, 'sync');
              synced++;
            }
          }
          const after = data.paging && data.paging.next && data.paging.cursors && data.paging.cursors.after;
          if (!after) break;
          params = { fields: COMMENT_FIELDS, limit: 50, after };
        }
      } catch (e) {
        if (isRateLimited(e)) {
          if (!synced) return error(RATE_LIMIT_MSG, 429, { code: 'rate_limited' });
          break; // 일부만 받은 경우 저장된 만큼만 반영
        }
        if (mediaId) return error(`댓글 동기화 실패: ${e.message}`, 502, { payload: e.payload });
      }
    }
    // 내 계정(인스타 앱 포함)으로 답글이 달린 댓글은 처리 완료로 표시
    await db.prepare(`
      UPDATE comments SET status = 'done', handled_by = COALESCE(handled_by, '인스타 앱'),
        replied_at = COALESCE(replied_at, (SELECT MIN(r.timestamp) FROM comments r WHERE r.parent_id = COALESCE(comments.parent_id, comments.id) AND r.is_mine = 1 AND r.timestamp >= comments.timestamp))
      WHERE status = 'open' AND is_mine = 0
        AND EXISTS (SELECT 1 FROM comments r WHERE r.parent_id = COALESCE(comments.parent_id, comments.id) AND r.is_mine = 1 AND r.timestamp >= comments.timestamp)
    `).run();
    await logActivity(db, context.data.session.name, 'sync_comments', mediaId ? 'media' : null, mediaId, `${synced}건${partial ? ' (일부, 다시 누르면 이어서)' : ''}`);
  }

  const where = ['c.is_mine = 0', 'c.deleted_at IS NULL'];
  const binds = [];
  if (mediaId) { where.push('c.media_id = ?'); binds.push(mediaId); }
  if (status !== 'all') { where.push('c.status = ?'); binds.push(status); }

  const rows = await db.prepare(`
    SELECT c.*, m.caption AS media_caption, m.thumbnail_url AS media_thumb, m.media_url AS media_url, m.permalink AS media_permalink,
           m.media_type AS media_type, m.dm_kit_id AS media_kit_id, m.synced_at AS media_synced_at, k.name AS media_kit_name,
           (SELECT COUNT(*) FROM comments r WHERE r.parent_id = c.id AND r.is_mine = 1) AS my_reply_count,
           (SELECT text FROM comments r WHERE r.parent_id = c.id AND r.is_mine = 1 ORDER BY timestamp DESC LIMIT 1) AS my_last_reply,
           (SELECT 1 FROM comments o WHERE o.from_user_id = c.from_user_id AND o.media_id = c.media_id AND o.id != c.id
              AND o.private_reply_sent_at IS NOT NULL LIMIT 1) AS author_sent,
           d.draft AS draft, d.kind AS draft_kind, d.basis AS draft_basis, d.need_check AS draft_need_check,
           d.check_reason AS draft_check_reason, d.status AS draft_status, d.error AS draft_error, d.created_at AS draft_at, d.created_by AS draft_by
    FROM comments c
    LEFT JOIN drafts d ON d.target_type = 'comment' AND d.target_id = c.id
    LEFT JOIN media m ON m.id = c.media_id
    LEFT JOIN dm_kits k ON k.id = m.dm_kit_id
    WHERE ${where.join(' AND ')}
    ORDER BY c.timestamp DESC
    LIMIT ?
  `).bind(...binds, limit).all();

  if (rows.results.some((c) => c.media_id && c.media_caption == null)) context.waitUntil(fillMissingMedia(env, 3));
  return json({ ok: true, comments: rows.results, now: now() });
}

// PATCH /api/ig/comments { id, status }  → 처리 완료/되돌리기
export async function onRequestPatch(context) {
  const { env } = context;
  const { id, status } = await readJson(context.request);
  if (!id || !['open', 'done'].includes(status)) return error('id 와 status(open|done) 가 필요합니다.');
  await env.DB.prepare('UPDATE comments SET status = ?, handled_by = ? WHERE id = ?')
    .bind(status, status === 'done' ? context.data.session.name : null, String(id)).run();
  await logActivity(env.DB, context.data.session.name, status === 'done' ? 'comment_done' : 'comment_reopen', 'comment', String(id));
  return json({ ok: true });
}
