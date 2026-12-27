// 草稿业务服务层（阶段 4 P4B，方案 §4.6 + 判断点 7 简化方案 X）
//
// 设计约束：
// - 每用户每画布只 1 份草稿（PRIMARY KEY user_id+canvas_id），upsert 覆盖
// - 单画布草稿 ≤ 2MB（约束 A）→ 服务端 413
// - 用户草稿 ≤ 200 个（判断点 7 简化方案 X）→ 服务端 429
// - data 字段为 TEXT JSON，业务层不做 schema 校验（route 层 zod 校验）
//
// 不变量：
// - DELETE 幂等（删不存在的草稿返回 ok）
// - GET 不存在返 null（route 层转 404）
// - 写入只走 putDraft；canRead 在 route 层做（service 不知道 user.role）

import { getDb } from '../db/index.ts';

export const DRAFT_QUOTA_PER_USER = 200;
export const DRAFT_DATA_MAX_BYTES = 2 * 1024 * 1024; // 2MB
const MAX_WATERMARK_TRACKED_KEYS = 2000;

export interface DraftWriteWatermark {
  clientGen: number;
  clientSeq: number;
}

// 五审 Codex R1 + R6：单实例内存写代次高水位（按 userId:canvasId 跨页重载与 DELETE 统一隔离），
// 在 SQLite 事务内只读校验、仅在 tx() 成功提交返回后再推进，避免事务回滚污染水位。
const draftWatermarkByKey = new Map<string, DraftWriteWatermark>();

function isWatermarkStale(wm: DraftWriteWatermark, prev: DraftWriteWatermark): boolean {
  return (
    wm.clientGen < prev.clientGen ||
    (wm.clientGen === prev.clientGen && wm.clientSeq <= prev.clientSeq)
  );
}

function advanceDraftWatermark(key: string, wm: DraftWriteWatermark): void {
  const prev = draftWatermarkByKey.get(key);
  if (prev && isWatermarkStale(wm, prev)) return;
  if (draftWatermarkByKey.has(key)) {
    draftWatermarkByKey.delete(key);
  }
  draftWatermarkByKey.set(key, wm);
  if (draftWatermarkByKey.size > MAX_WATERMARK_TRACKED_KEYS) {
    const oldest = draftWatermarkByKey.keys().next().value;
    if (oldest !== undefined) {
      draftWatermarkByKey.delete(oldest);
    }
  }
}

export function resetDraftWatermarksForTesting(): void {
  draftWatermarkByKey.clear();
}

export interface DraftRow {
  user_id: number;
  canvas_id: number;
  data: string; // JSON 字符串
  base_version: number;
  saved_at: number;
}

export interface PutDraftResult {
  ok: boolean;
  status?: 409 | 413 | 429;
  error?: 'draft_too_large' | 'draft_quota_exceeded' | 'stale_draft_client';
  message?: string;
  savedAt?: number;
  staleIgnored?: boolean;
  currentWatermark?: DraftWriteWatermark;
}

export interface DeleteDraftResult {
  ok: boolean;
  status?: 409;
  error?: 'stale_draft_client';
  message?: string;
  staleIgnored?: boolean;
  currentWatermark?: DraftWriteWatermark;
}

/** 获取草稿（不存在返 null） */
export function getDraft(input: { userId: number; canvasId: number }): DraftRow | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT user_id, canvas_id, data, base_version, saved_at
       FROM drafts WHERE user_id=? AND canvas_id=?`,
    )
    .get(input.userId, input.canvasId) as DraftRow | undefined;
  return row ?? null;
}

/**
 * upsert 草稿
 *
 * 配额校验：
 * - 单 data ≤ 2MB → 413
 * - 用户草稿数（含本次升级覆盖路径）≤ 200 → 429
 *   触达后服务端拒写，前端 toast 提示用户清理（不做 FIFO 自动清理，避免静默丢草稿）
 *
 * 写代次栅栏（五/六审 Codex R1–R3 + Claude R1）：
 * - 已为 (userId, canvasId) 建立水位后，无标记兼容请求返回 409 stale_draft_client，防止未刷新旧页覆写新草稿；
 * - 携带过期 (clientGen, clientSeq) 时返回 ok:true + staleIgnored:true + currentWatermark，供存活页提升代次重发，已销毁旧页无法覆盖。
 */
export function putDraft(input: {
  userId: number;
  canvasId: number;
  data: string;
  baseVersion: number;
  clientGen?: number;
  clientSeq?: number;
  now?: number;
}): PutDraftResult {
  const dataBytes = Buffer.byteLength(input.data, 'utf-8');
  if (dataBytes > DRAFT_DATA_MAX_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'draft_too_large',
      message: `draft data exceeds 2MB limit (got ${dataBytes} bytes)`,
    };
  }

  const db = getDb();
  const now = input.now ?? Date.now();
  const wmKey = `${input.userId}:${input.canvasId}`;
  const incomingWm: DraftWriteWatermark | null =
    input.clientGen !== undefined && input.clientSeq !== undefined
      ? { clientGen: input.clientGen, clientSeq: input.clientSeq }
      : null;

  // 单事务：跨重载/同会话/DELETE 后高水位校验 + 配额查 + upsert
  // 仅在"新建草稿"时查配额；如果是覆盖现有草稿（同 user_id+canvas_id），不计入新增
  const tx = db.transaction(() => {
    const existing = db
      .prepare(`SELECT saved_at FROM drafts WHERE user_id=? AND canvas_id=?`)
      .get(input.userId, input.canvasId) as { saved_at: number } | undefined;

    const prev = draftWatermarkByKey.get(wmKey);
    if (prev) {
      if (incomingWm === null) {
        return {
          ok: false as const,
          status: 409 as const,
          error: 'stale_draft_client' as const,
          currentWatermark: prev,
        };
      }
      if (isWatermarkStale(incomingWm, prev)) {
        return {
          ok: true as const,
          savedAt: existing?.saved_at ?? now,
          staleIgnored: true as const,
          currentWatermark: prev,
          committedWrite: false as const,
        };
      }
    }

    if (!existing) {
      const cnt = db
        .prepare(`SELECT COUNT(*) AS cnt FROM drafts WHERE user_id=?`)
        .get(input.userId) as { cnt: number };
      if (cnt.cnt >= DRAFT_QUOTA_PER_USER) {
        return { ok: false as const, status: 429 as const, error: 'draft_quota_exceeded' as const };
      }
    }

    db.prepare(
      `INSERT INTO drafts (user_id, canvas_id, data, base_version, saved_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, canvas_id) DO UPDATE
       SET data=excluded.data,
           base_version=excluded.base_version,
           saved_at=excluded.saved_at`,
    ).run(input.userId, input.canvasId, input.data, input.baseVersion, now);

    return { ok: true as const, savedAt: now, staleIgnored: false as const, committedWrite: true as const };
  });

  const result = tx();
  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      error: result.error,
      message:
        result.error === 'draft_quota_exceeded'
          ? `draft quota exceeded (limit ${DRAFT_QUOTA_PER_USER}); please delete unused drafts`
          : result.error === 'stale_draft_client'
            ? 'draft client version is outdated; please refresh the page'
            : 'unknown error',
      ...(result.error === 'stale_draft_client' ? { currentWatermark: result.currentWatermark } : {}),
    };
  }
  // 五审 Codex R6：仅在 SQLite 事务成功提交返回后再推进内存高水位，避免事务回滚误推进
  if (result.committedWrite && incomingWm !== null) {
    advanceDraftWatermark(wmKey, incomingWm);
  }
  return {
    ok: true,
    savedAt: result.savedAt,
    ...(result.staleIgnored
      ? { staleIgnored: true, currentWatermark: result.currentWatermark }
      : {}),
  };
}

/** 删草稿（幂等；六审 Codex R1/R3 + Claude R2：事务内统一校验高水位，过期 DELETE 禁删并返回 staleIgnored + currentWatermark） */
export function deleteDraft(input: {
  userId: number;
  canvasId: number;
  clientGen?: number;
  clientSeq?: number;
}): DeleteDraftResult {
  const db = getDb();
  const wmKey = `${input.userId}:${input.canvasId}`;
  const incomingWm: DraftWriteWatermark | null =
    input.clientGen !== undefined && input.clientSeq !== undefined
      ? { clientGen: input.clientGen, clientSeq: input.clientSeq }
      : null;

  const tx = db.transaction(() => {
    const prev = draftWatermarkByKey.get(wmKey);
    if (prev) {
      if (incomingWm === null) {
        return {
          ok: false as const,
          status: 409 as const,
          error: 'stale_draft_client' as const,
          currentWatermark: prev,
        };
      }
      if (isWatermarkStale(incomingWm, prev)) {
        return {
          ok: true as const,
          staleIgnored: true as const,
          currentWatermark: prev,
          committedDelete: false as const,
        };
      }
    }

    db.prepare(`DELETE FROM drafts WHERE user_id=? AND canvas_id=?`).run(
      input.userId,
      input.canvasId,
    );
    return { ok: true as const, staleIgnored: false as const, committedDelete: true as const };
  });

  const result = tx();
  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      error: result.error,
      message: 'draft client version is outdated; please refresh the page',
      currentWatermark: result.currentWatermark,
    };
  }
  if (result.committedDelete && incomingWm !== null) {
    advanceDraftWatermark(wmKey, incomingWm);
  }
  return {
    ok: true,
    ...(result.staleIgnored
      ? { staleIgnored: true, currentWatermark: result.currentWatermark }
      : {}),
  };
}

/** 计数：用户当前草稿数（用于配额展示） */
export function countDraftsForUser(userId: number): number {
  const db = getDb();
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM drafts WHERE user_id=?`)
    .get(userId) as { cnt: number };
  return row.cnt;
}
