// 草稿业务服务层（阶段 4 P4B，方案 §4.6 + 判断点 7 + 体验止痛包十一审严格 CAS 协议）
//
// 设计约束：
// - 每用户每画布只 1 份草稿（PRIMARY KEY user_id+canvas_id），upsert 覆盖
// - 单画布草稿 ≤ 2MB（约束 A）→ 服务端 413
// - 用户草稿 ≤ 200 个（判断点 7 简化方案 X）→ 服务端 429
// - 服务端权威修订号（draft_revisions）与单客户端写序号栅栏（draft_client_fences）完全分离，
//   均与 drafts 表在同一 SQLite 事务内原子提交/回滚（PM2 重启不丢、无内存淘汰）：
//   1. 同客户端乱序或 DELETE 后迟到 PUT：按 draft_client_fences(user_id, canvas_id, client_id) 原子拦截；
//   2. 同客户端连续在途写入（owner_start_revision）：确认中间无删除或他页写入时允许因果推进，避免同页自冲突；
//   3. 跨重载主保存防复活（min_base_version）：本用户主保存后提高本用户在该画布的草稿 baseVersion 下界，
//      拦截重载前旧页面迟到的低版本 PUT，同时不误伤其他用户基于旧主版本编辑的草稿；
//   4. 存量草稿与旧无戳客户端：迁移回填初始修订记录并设 has_tagged_client=1；新画布旧端写入亦递增 revision，
//      一旦新端接入后未刷新旧端无标记写入返回 409 stale_draft_client。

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
  owner_start_revision: number;
  min_base_version: number;
  has_tagged_client: number;
}

function readDraftRevisionRow(
  db: ReturnType<typeof getDb>,
  userId: number,
  canvasId: number,
): DraftRevisionRow | null {
  const row = db
    .prepare(
      `SELECT revision, owner_client_id, owner_start_revision, min_base_version, has_tagged_client
       FROM draft_revisions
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
  ownerStartRevision: number,
  minBaseVersion: number,
  hasTaggedClient: 0 | 1,
  now: number,
): void {
  db.prepare(
    `INSERT INTO draft_revisions (
       user_id, canvas_id, revision, owner_client_id, owner_start_revision,
       min_base_version, has_tagged_client, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, canvas_id) DO UPDATE
     SET revision=excluded.revision,
         owner_client_id=excluded.owner_client_id,
         owner_start_revision=excluded.owner_start_revision,
         min_base_version=MAX(draft_revisions.min_base_version, excluded.min_base_version),
         has_tagged_client=MAX(draft_revisions.has_tagged_client, excluded.has_tagged_client),
         updated_at=excluded.updated_at`,
  ).run(
    userId,
    canvasId,
    revision,
    ownerClientId,
    ownerStartRevision,
    minBaseVersion,
    hasTaggedClient,
    now,
  );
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
  status?: 400 | 409 | 413 | 429;
  error?: 'invalid_input' | 'draft_too_large' | 'draft_quota_exceeded' | 'stale_draft_client';
  message?: string;
  savedAt?: number;
  revision?: number;
  staleIgnored?: boolean;
  currentRevision?: number;
}

export interface DeleteDraftResult {
  ok: boolean;
  status?: 400 | 409;
  error?: 'invalid_input' | 'stale_draft_client';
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

/**
 * 在主版本保存（saveCanvas）的同一 SQLite 事务内原子推进当前用户对该画布的 min_base_version 下界
 * （十二审 Codex R1：消除主版本保存与后续 DELETE /draft 之间的非原子窗口，即使页面立即关闭或 DELETE 失败，
 * 重载前旧页面迟到的低 baseVersion PUT 亦会被立即拦截，且按 user_id 隔离不误伤其他用户）。
 */
export function advanceDraftMinBaseVersionInTx(
  db: ReturnType<typeof getDb>,
  userId: number,
  canvasId: number,
  minBaseVersion: number,
  now: number,
): void {
  db.prepare(
    `INSERT INTO draft_revisions (
       user_id, canvas_id, revision, owner_client_id, owner_start_revision,
       min_base_version, has_tagged_client, updated_at
     )
     VALUES (?, ?, 0, NULL, 0, ?, 0, ?)
     ON CONFLICT(user_id, canvas_id) DO UPDATE
     SET min_base_version=MAX(draft_revisions.min_base_version, excluded.min_base_version),
         updated_at=excluded.updated_at`,
  ).run(userId, canvasId, minBaseVersion, now);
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
 * upsert 草稿（事务内原子执行：单端序号栅栏 + 主版本下界 + 严格修订号 CAS / 同端因果连续推进 + 配额校验 + 落库）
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

  const hasAnyTag =
    input.clientId !== undefined ||
    input.clientSeq !== undefined ||
    input.expectedRevision !== undefined;
  const hasStamp =
    input.clientId !== undefined &&
    input.clientSeq !== undefined &&
    input.expectedRevision !== undefined;
  if (hasAnyTag && !hasStamp) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_input',
      message: 'clientId, clientSeq, and expectedRevision must all be provided together',
    };
  }

  const db = getDb();
  const now = input.now ?? Date.now();

  const tx = db.transaction(() => {
    const existing = db
      .prepare(`SELECT saved_at FROM drafts WHERE user_id=? AND canvas_id=?`)
      .get(input.userId, input.canvasId) as { saved_at: number } | undefined;
    const revRow = readDraftRevisionRow(db, input.userId, input.canvasId);
    const currentRevision = revRow?.revision ?? 0;
    const ownerClientId = revRow?.owner_client_id ?? null;
    const ownerStartRevision = revRow?.owner_start_revision ?? currentRevision;
    const minBaseVersion = revRow?.min_base_version ?? 0;
    const hasTaggedClient = revRow?.has_tagged_client ?? 0;

    if (hasTaggedClient === 1 && !hasStamp) {
      return {
        ok: false as const,
        status: 409 as const,
        error: 'stale_draft_client' as const,
        currentRevision,
      };
    }

    // 十三审 Codex R1：带戳与无戳兼容写入统一受本用户主版本下界 min_base_version 约束，
    // 确保主版本保存成功后即便页面立即关闭或 DELETE 丢失，旧客户端迟到的低版本 PUT 亦无法复活过期草稿
    if (input.baseVersion < minBaseVersion) {
      return {
        ok: true as const,
        savedAt: existing?.saved_at ?? now,
        staleIgnored: true as const,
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

      // 十一审 Codex R1 + R4：严格要求 expectedRevision；
      // 允许精确匹配 currentRevision，或同客户端连续无中断归属区间内的因果推进（中间无删除/无他页写入）
      const exactMatch = currentRevision === input.expectedRevision!;
      const sameClientUnbrokenStreak =
        existing !== undefined &&
        ownerClientId === input.clientId! &&
        input.expectedRevision! >= ownerStartRevision &&
        input.expectedRevision! < currentRevision;

      if (!exactMatch && !sameClientUnbrokenStreak) {
        return {
          ok: true as const,
          savedAt: existing?.saved_at ?? now,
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

    const nextRevision = currentRevision + 1;
    if (hasStamp) {
      const nextOwnerStart =
        existing !== undefined && ownerClientId === input.clientId!
          ? ownerStartRevision
          : currentRevision;
      upsertDraftRevisionRow(
        db,
        input.userId,
        input.canvasId,
        nextRevision,
        input.clientId!,
        nextOwnerStart,
        minBaseVersion,
        1,
        now,
      );
      advanceClientFenceSeq(db, input.userId, input.canvasId, input.clientId!, input.clientSeq!, now);
      return { ok: true as const, savedAt: now, revision: nextRevision, staleIgnored: false as const };
    }

    // 十一审 Codex R5：未刷新旧客户端在过渡期写入同样递增 revision（保留 has_tagged_client=0），
    // 确保新页面已读出的旧 expectedRevision 立即失效，绝不误删旧端随后写入的新草稿
    upsertDraftRevisionRow(
      db,
      input.userId,
      input.canvasId,
      nextRevision,
      null,
      nextRevision,
      minBaseVersion,
      0,
      now,
    );
    return { ok: true as const, savedAt: now, revision: nextRevision, staleIgnored: false as const };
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
 * 删草稿（幂等；十一审严格条件 CAS 语义）：
 * - 带 (clientId, clientSeq) 时强制要求声明条件模式（expectedRevision 或 matchOwnOrExpected=true），不允许无条件删他页草稿；
 * - 只要传入 (clientId, clientSeq) 且未落后于本端栅栏，无论是否跳过他页草稿或当前无草稿，
 *   均在同事务内推进 draft_client_fences(clientId) 与 min_base_version（主保存防跨重载复活）；
 * - matchOwnOrExpected=true（主保存清理）：仅当草稿归属本 clientId、或当前修订号与已接管 expectedRevision 精确一致时才删除；
 * - 显式放弃（传 expectedRevision 且不传 matchOwnOrExpected）：仅当当前修订号与恢复弹窗所展示的 expectedRevision 一致时才删除。
 */
export function deleteDraft(input: {
  userId: number;
  canvasId: number;
  clientId?: string;
  clientSeq?: number;
  expectedRevision?: number;
  matchOwnOrExpected?: boolean;
  minBaseVersion?: number;
  now?: number;
}): DeleteDraftResult {
  const hasStamp = input.clientId !== undefined && input.clientSeq !== undefined;
  const hasCondition =
    input.expectedRevision !== undefined || Boolean(input.matchOwnOrExpected);
  if (hasStamp && !hasCondition) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_input',
      message: 'tagged DELETE requires expectedRevision or matchOwnOrExpected=1',
    };
  }
  if (!hasStamp && (hasCondition || input.minBaseVersion !== undefined)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_input',
      message: 'conditional DELETE options require clientId and clientSeq',
    };
  }

  const db = getDb();
  const now = input.now ?? Date.now();

  const tx = db.transaction(() => {
    const existing = db
      .prepare(`SELECT 1 AS hit FROM drafts WHERE user_id=? AND canvas_id=?`)
      .get(input.userId, input.canvasId) as { hit: number } | undefined;
    const revRow = readDraftRevisionRow(db, input.userId, input.canvasId);
    const currentRevision = revRow?.revision ?? 0;
    const ownerClientId = revRow?.owner_client_id ?? null;
    const ownerStartRevision = revRow?.owner_start_revision ?? currentRevision;
    const prevMinBaseVersion = revRow?.min_base_version ?? 0;
    const nextMinBaseVersion = Math.max(prevMinBaseVersion, input.minBaseVersion ?? 0);
    const hasTaggedClient = revRow?.has_tagged_client ?? 0;

    if (hasTaggedClient === 1 && !hasStamp) {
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

      // 先在同事务内推进本 clientId 栅栏，即便下方跳过他页草稿，本页更早在途 PUT 仍被永久拦截
      advanceClientFenceSeq(db, input.userId, input.canvasId, input.clientId!, input.clientSeq!, now);

      if (existing) {
        if (input.matchOwnOrExpected) {
          const ownedBySelf = ownerClientId !== null && ownerClientId === input.clientId!;
          const matchesAdopted =
            input.expectedRevision !== undefined && currentRevision === input.expectedRevision;
          if (!ownedBySelf && !matchesAdopted) {
            // 保护他页草稿与存量无主草稿；若本用户刚提交了更高主版本，仍落库 min_base_version 与 has_tagged_client=1
            upsertDraftRevisionRow(
              db,
              input.userId,
              input.canvasId,
              currentRevision,
              ownerClientId,
              ownerStartRevision,
              nextMinBaseVersion,
              1,
              now,
            );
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
          // 显式放弃弹窗期间草稿已变更 → 不删未见新草稿
          upsertDraftRevisionRow(
            db,
            input.userId,
            input.canvasId,
            currentRevision,
            ownerClientId,
            ownerStartRevision,
            nextMinBaseVersion,
            1,
            now,
          );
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
      const nextRevision = currentRevision + 1;
      upsertDraftRevisionRow(
        db,
        input.userId,
        input.canvasId,
        nextRevision,
        null,
        nextRevision,
        nextMinBaseVersion,
        hasStamp ? 1 : 0,
        now,
      );
      return { ok: true as const, revision: nextRevision, staleIgnored: false as const };
    }

    // 无现存草稿时：不递增 revision（避免误伤同版本其他干净标签页的首次 PUT），
    // 同时在事务内落库 nextMinBaseVersion（防跨重载旧版本 PUT 复活）与 has_tagged_client=1（维持旧端 409 防护）
    if (hasStamp) {
      upsertDraftRevisionRow(
        db,
        input.userId,
        input.canvasId,
        currentRevision,
        ownerClientId,
        ownerStartRevision,
        nextMinBaseVersion,
        1,
        now,
      );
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
