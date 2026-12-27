// 草稿业务服务层（阶段 4 P4B，方案 §4.6 + 判断点 7 + 体验止痛包十审服务端 CAS 协议）
//
// 设计约束：
// - 每用户每画布只 1 份草稿（PRIMARY KEY user_id+canvas_id），upsert 覆盖
// - 单画布草稿 ≤ 2MB（约束 A）→ 服务端 413
// - 用户草稿 ≤ 200 个（判断点 7 简化方案 X）→ 服务端 429
// - 服务端权威修订号（draft_revisions）与单客户端写序号栅栏（draft_client_fences）完全分离，
//   均与 drafts 表在同一 SQLite 事务内原子提交/回滚（PM2 重启不丢、无内存淘汰）：
//   1. 同客户端乱序或 DELETE 后迟到 PUT：按 draft_client_fences(user_id, canvas_id, client_id) 原子拦截；
//   2. 跨重载/多标签页/存量无主草稿/弹窗放弃：按 draft_revisions(revision, owner_client_id) 严格 CAS 校验；
//   3. 已建立修订记录后，未刷新旧客户端的无标记写入返回 409 stale_draft_client。

import { getDb } from '../db/index.ts';

export const DRAFT_QUOTA_PER_USER = 200;
export const DRAFT_DATA_MAX_BYTES = 2 * 1024 * 1024; // 2MB

export interface DraftRow {
  user_id: number;
  canvas_id: number;
  data: string; // JSON 字符串
  base_version: number;
  saved_at: number;
  revision: number;
}

interface DraftRevisionRow {
  revision: number;
  owner_client_id: string | null;
}

function readDraftRevisionRow(
  db: ReturnType<typeof getDb>,
  userId: number,
  canvasId: number,
): DraftRevisionRow | null {
  const row = db
    .prepare(
      `SELECT revision, owner_client_id FROM draft_revisions
       WHERE user_id=? AND canvas_id=?`,
    )
    .get(userId, canvasId) as DraftRevisionRow | undefined;
  return row ?? null;
}

function upsertDraftRevisionRow(
  db: ReturnType<typeof getDb>,
  userId: number,
  canvasId: number,
  revision: number,
  ownerClientId: string | null,
  now: number,
): void {
  db.prepare(
    `INSERT INTO draft_revisions (user_id, canvas_id, revision, owner_client_id, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, canvas_id) DO UPDATE
     SET revision=excluded.revision,
         owner_client_id=excluded.owner_client_id,
         updated_at=excluded.updated_at`,
  ).run(userId, canvasId, revision, ownerClientId, now);
}

function readClientFenceSeq(
  db: ReturnType<typeof getDb>,
  userId: number,
  canvasId: number,
  clientId: string,
): number {
  const row = db
    .prepare(
      `SELECT max_seq FROM draft_client_fences
       WHERE user_id=? AND canvas_id=? AND client_id=?`,
    )
    .get(userId, canvasId, clientId) as { max_seq: number } | undefined;
  return row ? row.max_seq : 0;
}

function advanceClientFenceSeq(
  db: ReturnType<typeof getDb>,
  userId: number,
  canvasId: number,
  clientId: string,
  seq: number,
  now: number,
): void {
  db.prepare(
    `INSERT INTO draft_client_fences (user_id, canvas_id, client_id, max_seq, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, canvas_id, client_id) DO UPDATE
     SET max_seq=MAX(draft_client_fences.max_seq, excluded.max_seq),
         updated_at=excluded.updated_at`,
  ).run(userId, canvasId, clientId, seq, now);
}

export interface PutDraftResult {
  ok: boolean;
  status?: 409 | 413 | 429;
  error?: 'draft_too_large' | 'draft_quota_exceeded' | 'stale_draft_client';
  message?: string;
  savedAt?: number;
  revision?: number;
  staleIgnored?: boolean;
  currentRevision?: number;
}

export interface DeleteDraftResult {
  ok: boolean;
  status?: 409;
  error?: 'stale_draft_client';
  message?: string;
  revision?: number;
  staleIgnored?: boolean;
  currentRevision?: number;
}

/** 读取当前 (userId, canvasId) 的权威修订号（无记录为 0） */
export function getDraftRevision(input: { userId: number; canvasId: number }): number {
  const db = getDb();
  return readDraftRevisionRow(db, input.userId, input.canvasId)?.revision ?? 0;
}

/** 获取草稿（不存在返 null；存在时附带当前权威修订号 revision） */
export function getDraft(input: { userId: number; canvasId: number }): DraftRow | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT user_id, canvas_id, data, base_version, saved_at
       FROM drafts WHERE user_id=? AND canvas_id=?`,
    )
    .get(input.userId, input.canvasId) as Omit<DraftRow, 'revision'> | undefined;
  if (!row) return null;
  const revision = readDraftRevisionRow(db, input.userId, input.canvasId)?.revision ?? 0;
  return { ...row, revision };
}

/**
 * upsert 草稿（事务内原子执行：单端序号栅栏 + 修订号 CAS + 配额校验 + 落库）
 */
export function putDraft(input: {
  userId: number;
  canvasId: number;
  data: string;
  baseVersion: number;
  clientId?: string;
  clientSeq?: number;
  expectedRevision?: number;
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
  const hasStamp = input.clientId !== undefined && input.clientSeq !== undefined;

  const tx = db.transaction(() => {
    const existing = db
      .prepare(`SELECT saved_at FROM drafts WHERE user_id=? AND canvas_id=?`)
      .get(input.userId, input.canvasId) as { saved_at: number } | undefined;
    const revRow = readDraftRevisionRow(db, input.userId, input.canvasId);
    const currentRevision = revRow?.revision ?? 0;
    const ownerClientId = revRow?.owner_client_id ?? null;

    if (revRow && !hasStamp) {
      return {
        ok: false as const,
        status: 409 as const,
        error: 'stale_draft_client' as const,
        currentRevision,
      };
    }

    if (hasStamp) {
      const prevSeq = readClientFenceSeq(db, input.userId, input.canvasId, input.clientId!);
      if (input.clientSeq! <= prevSeq) {
        return {
          ok: true as const,
          savedAt: existing?.saved_at ?? now,
          staleIgnored: true as const,
          currentRevision,
        };
      }

      if (input.expectedRevision !== undefined) {
        if (currentRevision !== input.expectedRevision) {
          return {
            ok: true as const,
            savedAt: existing?.saved_at ?? now,
            staleIgnored: true as const,
            currentRevision,
          };
        }
      } else if (existing && ownerClientId !== input.clientId!) {
        // 未显式声明 expectedRevision 时，不允许静默覆盖其他标签页或存量无主草稿
        return {
          ok: true as const,
          savedAt: existing.saved_at,
          staleIgnored: true as const,
          currentRevision,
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

    if (hasStamp) {
      const nextRevision = currentRevision + 1;
      upsertDraftRevisionRow(db, input.userId, input.canvasId, nextRevision, input.clientId!, now);
      advanceClientFenceSeq(db, input.userId, input.canvasId, input.clientId!, input.clientSeq!, now);
      return { ok: true as const, savedAt: now, revision: nextRevision, staleIgnored: false as const };
    }

    return { ok: true as const, savedAt: now, revision: currentRevision, staleIgnored: false as const };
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
      ...(result.error === 'stale_draft_client' ? { currentRevision: result.currentRevision } : {}),
    };
  }
  return {
    ok: true,
    savedAt: result.savedAt,
    ...(result.staleIgnored
      ? { staleIgnored: true, currentRevision: result.currentRevision }
      : { revision: result.revision }),
  };
}

/**
 * 删草稿（幂等；十审完整 CAS 语义）：
 * - 只要传入 (clientId, clientSeq) 且未落后于本端栅栏，无论条件删除是否跳过他页草稿，
 *   均在同一事务内推进 draft_client_fences(clientId)，永久封堵本页更早的在途 PUT（防复活/覆写）；
 * - matchOwnOrExpected=true（主保存清理）：仅当草稿归属本 clientId、或当前修订号与已接管 expectedRevision 精确一致时才删除；
 *   他页草稿与存量无主草稿均受保护不误删；
 * - 显式放弃（传 expectedRevision 且不传 matchOwnOrExpected）：仅当当前修订号与恢复弹窗所展示的 expectedRevision 一致时才删除。
 */
export function deleteDraft(input: {
  userId: number;
  canvasId: number;
  clientId?: string;
  clientSeq?: number;
  expectedRevision?: number;
  matchOwnOrExpected?: boolean;
  now?: number;
}): DeleteDraftResult {
  const db = getDb();
  const now = input.now ?? Date.now();
  const hasStamp = input.clientId !== undefined && input.clientSeq !== undefined;

  const tx = db.transaction(() => {
    const existing = db
      .prepare(`SELECT 1 AS hit FROM drafts WHERE user_id=? AND canvas_id=?`)
      .get(input.userId, input.canvasId) as { hit: number } | undefined;
    const revRow = readDraftRevisionRow(db, input.userId, input.canvasId);
    const currentRevision = revRow?.revision ?? 0;
    const ownerClientId = revRow?.owner_client_id ?? null;

    if (revRow && !hasStamp) {
      return {
        ok: false as const,
        status: 409 as const,
        error: 'stale_draft_client' as const,
        currentRevision,
      };
    }

    if (hasStamp) {
      const prevSeq = readClientFenceSeq(db, input.userId, input.canvasId, input.clientId!);
      if (input.clientSeq! <= prevSeq) {
        return {
          ok: true as const,
          staleIgnored: true as const,
          currentRevision,
        };
      }

      // 十审 Codex R1：先在同事务内推进本 clientId 的防复活栅栏，
      // 即使下方条件删除跳过他页草稿，本页更早发出的在途 keepalive PUT 仍被永久拦截
      advanceClientFenceSeq(db, input.userId, input.canvasId, input.clientId!, input.clientSeq!, now);

      if (existing) {
        if (input.matchOwnOrExpected) {
          const ownedBySelf = ownerClientId !== null && ownerClientId === input.clientId!;
          const matchesAdopted =
            input.expectedRevision !== undefined && currentRevision === input.expectedRevision;
          if (!ownedBySelf && !matchesAdopted) {
            // 保护他页草稿与存量无主草稿（十审 Codex R2 + Claude R1）
            return {
              ok: true as const,
              staleIgnored: true as const,
              currentRevision,
            };
          }
        } else if (
          input.expectedRevision !== undefined &&
          currentRevision !== input.expectedRevision
        ) {
          // 显式放弃弹窗期间有他页更新了草稿 → 不删未见新草稿（十审 Codex R3 + Claude R3）
          return {
            ok: true as const,
            staleIgnored: true as const,
            currentRevision,
          };
        }
      }
    }

    if (existing) {
      db.prepare(`DELETE FROM drafts WHERE user_id=? AND canvas_id=?`).run(
        input.userId,
        input.canvasId,
      );
      if (hasStamp) {
        const nextRevision = currentRevision + 1;
        upsertDraftRevisionRow(db, input.userId, input.canvasId, nextRevision, null, now);
        return { ok: true as const, revision: nextRevision, staleIgnored: false as const };
      }
      return { ok: true as const, revision: currentRevision, staleIgnored: false as const };
    }

    // 无现存草稿时：不递增 revision（避免误伤其他干净标签页基于当前 revision 的首次 PUT），
    // 若尚未建立 revRow 则以 revision=0 建行以保持旧客户端 409 防护；
    // 本客户端的 draft_client_fences 已在上方推进，仍可永久拦住本页更早发出的在途 PUT。
    if (hasStamp && !revRow) {
      upsertDraftRevisionRow(db, input.userId, input.canvasId, 0, null, now);
    }
    return { ok: true as const, revision: currentRevision, staleIgnored: false as const };
  });

  const result = tx();
  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      error: result.error,
      message: 'draft client version is outdated; please refresh the page',
      currentRevision: result.currentRevision,
    };
  }
  return {
    ok: true,
    ...(result.staleIgnored
      ? { staleIgnored: true, currentRevision: result.currentRevision }
      : { revision: result.revision }),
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
