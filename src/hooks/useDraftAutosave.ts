// 草稿自动保存 hook（阶段 4 P4D，方案 §4.6 + 判断点 1/3/4/5/7）
//
// 职责：
// - 30s 定时器 + canonical JSON diff 检测；变化 → PUT /api/canvases/:cid/draft
// - visibilitychange to hidden / pagehide → fetch keepalive 兜底（判断点 5）
// - 一次性 localStorage 迁移检测（判断点 3）：旧 'saved-flow-data' 命中则回调 onLegacyLocalStorageDetected
// - 状态文案上报 onStatusChange，供顶栏显示（判断点 4：'idle' / 'saving' / 'saved' / 'failed' / 'too_large' / 'quota'）
//
// 设计约束：
// - canonical：先按 sheets[].id 升序、sheet.nodes[].id 升序、sheet.connectors[].id 升序后 stringify（判断点 1）
// - dirty 不由本 hook 清（判断点 4）：草稿保存只更新自己的 status，dirty 由主版本保存清
// - 失败状态保留 dirty=true，下个 30s 周期重试（判断点 3 codex 补充）
// - 配额/超大错误不重试（避免刷屏）：状态切到 too_large/quota 后，定时器跳过 PUT 直到 data 变化重新进入 saving

import { useEffect, useRef, useState } from 'react';
import {
  buildPutDraftPayloadString,
  getDraft as apiGetDraft,
  isExplicitNoDraftError,
  putDraft,
  type ApiError,
  type DraftPayload,
} from '../api/canvases';
import {
  clearAdoptedDraftRevision,
  clearKnownDraftRevision,
  getDraftClientId,
  getDraftRecoveryDecision,
  getDraftRecoveryOpGen,
  getKnownDraftRevision,
  isDraftCanvasSessionActive,
  isDraftDiscardInFlight,
  nextDraftWriteStamp,
  peekNextDraftWriteStamp,
  setKnownDraftRevision,
} from '../api/draftWriteFence';
import type { MultiCanvasProject, CanvasSheet, FlowConnector } from '../types/flow';

const DRAFT_AUTOSAVE_INTERVAL_MS = 30_000;
const LEGACY_LOCAL_STORAGE_KEY = 'saved-flow-data';
// fetch keepalive 浏览器实测限制约 64KB；超过此阈值的卸载兜底直接跳过
// （codex P4 二审 #4：避免给 2MB 草稿提供不存在的可靠性承诺）
const KEEPALIVE_PAYLOAD_MAX_BYTES = 60 * 1024; // 60KB 留 4KB 余量给 headers

// ===========================================================================
// 跨 hook 协同（codex P4 二审 #3）：主版本保存时暂停草稿 PUT，避免顺序冲突
// useMultiCanvas.save() 启动时调 pauseDraftAutosave 让 30s tick 跳过；
// save 成功（含 DELETE draft）后调 resumeDraftAutosave。
// 用模块级 ref 跨 hook 共享，避免 React Context 跨多个 hook 的复杂度
// ===========================================================================

// 十二审 Codex R6：按 canvasId 隔离主保存暂停引用计数、尾缓冲与在途取消回调，
// 避免画布 A 慢保存期间切到画布 B 时误暂停 B 的定时与离页草稿兜底
const activeMainSaveCountByCanvas = new Map<number, number>();
const pauseUntilByCanvas = new Map<number, number>();
const activeTickAbortByCanvas = new Map<number, Set<() => void>>();

// 十三审 Codex R5：区分主保存实际在途锁（activeMainSaveCountByCanvas）与保存结束后的定时缓冲（pauseUntilByCanvas）：
// - isMainSaveActive(canvasId)：仅主保存真正进行中为 true（离页 flush 仅受此限制，主保存结束/失败后立即可离页兜底，无 2s 盲区）；
// - isDraftAutosavePaused(canvasId)：在途锁 || 定时尾缓冲（供 30s tick 保持短尾缓冲防瞬时竞争）
export function isMainSaveActive(canvasId?: number | null): boolean {
  if (canvasId === undefined || canvasId === null) {
    for (const count of activeMainSaveCountByCanvas.values()) {
      if (count > 0) return true;
    }
    return false;
  }
  return (activeMainSaveCountByCanvas.get(canvasId) ?? 0) > 0;
}

export function isDraftAutosavePaused(canvasId?: number | null): boolean {
  if (isMainSaveActive(canvasId)) return true;
  if (canvasId === undefined || canvasId === null) {
    const now = Date.now();
    for (const until of pauseUntilByCanvas.values()) {
      if (now < until) return true;
    }
    return false;
  }
  const pauseUntil = pauseUntilByCanvas.get(canvasId) ?? 0;
  return Date.now() < pauseUntil;
}

export function pauseDraftAutosave(canvasId: number, durationMs = 0): void {
  activeMainSaveCountByCanvas.set(canvasId, (activeMainSaveCountByCanvas.get(canvasId) ?? 0) + 1);
  if (durationMs > 0) {
    const nextUntil = Math.max(pauseUntilByCanvas.get(canvasId) ?? 0, Date.now() + durationMs);
    pauseUntilByCanvas.set(canvasId, nextUntil);
  }
  const aborters = activeTickAbortByCanvas.get(canvasId);
  if (aborters) {
    for (const abortFn of aborters) {
      abortFn();
    }
  }
}

export function releaseMainSavePause(canvasId: number, graceMs = 2000): void {
  const nextCount = Math.max(0, (activeMainSaveCountByCanvas.get(canvasId) ?? 0) - 1);
  if (nextCount === 0) {
    activeMainSaveCountByCanvas.delete(canvasId);
  } else {
    activeMainSaveCountByCanvas.set(canvasId, nextCount);
  }
  if (graceMs > 0) {
    const nextUntil = Math.max(pauseUntilByCanvas.get(canvasId) ?? 0, Date.now() + graceMs);
    pauseUntilByCanvas.set(canvasId, nextUntil);
  }
}

export function resumeDraftAutosave(canvasId?: number): void {
  if (canvasId === undefined) {
    activeMainSaveCountByCanvas.clear();
    pauseUntilByCanvas.clear();
    return;
  }
  activeMainSaveCountByCanvas.delete(canvasId);
  pauseUntilByCanvas.delete(canvasId);
}

// 十三审 Claude R5：按 canvasId 隔离主版本保存后的 snapshot 重置版本号，
// 防止画布 A 慢保存完成后误触发当前已切换到的画布 B 消费 resetPending
const snapshotResetVersionByCanvas = new Map<number, number>();
let globalSnapshotResetFallback = 0;

export function getDraftSnapshotResetVersion(canvasId: number | null): number {
  if (canvasId === null) return globalSnapshotResetFallback;
  return snapshotResetVersionByCanvas.get(canvasId) ?? 0;
}

export function resetDraftAutosaveSnapshot(canvasId?: number | null): void {
  if (canvasId === undefined || canvasId === null) {
    globalSnapshotResetFallback += 1;
    return;
  }
  snapshotResetVersionByCanvas.set(canvasId, (snapshotResetVersionByCanvas.get(canvasId) ?? 0) + 1);
}

export type DraftStatus =
  | 'idle' // 未启动 / 已 unmount
  | 'no_changes' // 启动但本周期无变更
  | 'saving' // PUT 进行中
  | 'saved' // 上次 PUT 成功
  | 'failed' // 网络/服务端失败，下周期重试
  | 'too_large' // 单画布 > 2MB；不再尝试，等 data 缩小
  | 'quota'; // 用户草稿数 ≥ 200；不再尝试，等用户清理

export interface UseDraftAutosaveOptions {
  /** 画布 id；null 表示本地草稿模式（不上报）*/
  canvasId: number | null;
  /** 当前主版本 version（草稿基于这个版本号；服务端 baseVersion 字段）*/
  baseVersion: number | null;
  /** 当前 project；本 hook 不修改它，只读取 + canonical stringify */
  project: MultiCanvasProject | null;
  /** 当前画布是否有未保存编辑（债务 #44：用于区分未编辑基线与首 30s 真实编辑）*/
  dirty?: boolean;
  /** 启用开关；游客 / readOnly / 加载中 / 无 user 时禁用 */
  enabled: boolean;
  /** 一次性迁移检测命中（旧 localStorage 'saved-flow-data' 存在）— 由 caller 弹恢复弹窗 */
  onLegacyLocalStorageDetected?: (data: string) => void;
  /** 十五审 Codex R2 + Claude R1：自动保存补探测命中服务端已有草稿时交回恢复弹窗（附会话与共享操作代数） */
  onServerDraftDiscovered?: (draft: DraftPayload, expectedClientId: string, expectedOpGen: number) => boolean;
  /** 十五审 Codex R2：自动保存补探测明确收到 404 no_draft 时由恢复状态机统一裁定是否接受 */
  onServerNoDraftConfirmed?: (
    canvasId: number,
    revision: number,
    expectedClientId: string,
    expectedOpGen: number,
  ) => boolean;
}

export interface DraftWriteCommitCheckInput {
  cancelled: boolean;
  paused: boolean;
  /** 十四审 Codex R4：校验当前画布与认证会话是否仍与发起请求时一致（默认 true 兼容纯逻辑单测） */
  sessionActive?: boolean;
  capturedSeq: number;
  currentSeq: number;
  capturedCanvasId: number;
  currentCanvasId: number | null;
  capturedBaseVersion: number;
  currentBaseVersion: number | null;
  capturedResetVersion: number;
  currentResetVersion: number;
}

/**
 * 统一校验草稿 PUT 异步回包是否仍属于当前有效上下文（双外审 Codex R1/R2 + 十四审 Codex R4）：
 * - 拦截跨会话/切换账号后的迟到回包（sessionActive === false）；
 * - 拦截乱序回包（旧请求 A 晚于新请求 B 返回，capturedSeq !== currentSeq）；
 * - 拦截主版本保存/重置/切画布后的过期回包（baseVersion / resetVersion / canvasId 漂移或暂停中）。
 */
export function canCommitDraftWrite(input: DraftWriteCommitCheckInput): boolean {
  return (
    !input.cancelled &&
    !input.paused &&
    input.sessionActive !== false &&
    input.capturedSeq === input.currentSeq &&
    input.capturedCanvasId === input.currentCanvasId &&
    input.capturedBaseVersion === input.currentBaseVersion &&
    input.capturedResetVersion === input.currentResetVersion
  );
}

/**
 * 判断画布干净状态下是否允许立即抓拍基线（五审 Codex R2 + Claude R1）：
 * - 明确 resetPending（主版本保存/重载）且 !dirty：允许重抓基线并清理状态；
 * - 无 resetPending 时：仅在首次未抓基线、服务端不存在未知草稿且无在途写入时允许，
 *   防止普通写入失败（lastSnapshot=null, hasDraftOnServer=true）后被 eager baseline 误清除而跳过补发。
 */
export function shouldEagerRebaseline(input: {
  dirty: boolean;
  resetPending: boolean;
  lastSnapshot: string | null;
  hasDraftOnServer: boolean;
  hasInflightWrite: boolean;
}): boolean {
  if (input.dirty) return false;
  if (input.resetPending) return true;
  return input.lastSnapshot === null && !input.hasDraftOnServer && !input.hasInflightWrite;
}

export type DraftBlockReason = 'too_large' | 'quota' | 'stale';

export interface DraftWriteOutcomeInput {
  staleIgnored: boolean;
  currentRevision?: number;
  sentSnapshot: string;
  currentSnapshot: string | null;
}

export type DraftWriteOutcome =
  | {
      kind: 'stale_conflict';
      blockSnapshot: string;
      serverRevision: number | null;
    }
  | {
      kind: 'committed';
      lastSnapshot: string;
      /** 仅当最新画布内容仍等于本次落库快照时才更新顶栏 saved，防止旧 tick 覆盖后续大快照离页的 failed 提示（七审 Codex R5） */
      markSaved: boolean;
    };

/**
 * 统一解析草稿 PUT 正常回包（十一审严格 CAS 协议）：
 * - staleIgnored=true：绝不静默采纳他页 currentRevision 自动覆盖，也不报 saved；
 *   暂停本画布后续自动草稿覆盖（保留本地编辑与 dirty=true，待主保存/重载或用户恢复弹窗明确决策后解除）。
 * - staleIgnored=false：推进 lastSnapshot；仅在当前画布快照仍等于本次发送快照时置 saved。
 */
export function resolveDraftWriteOutcome(input: DraftWriteOutcomeInput): DraftWriteOutcome {
  if (input.staleIgnored) {
    return {
      kind: 'stale_conflict',
      blockSnapshot: input.sentSnapshot,
      serverRevision: input.currentRevision ?? null,
    };
  }
  return {
    kind: 'committed',
    lastSnapshot: input.sentSnapshot,
    markSaved: input.currentSnapshot === input.sentSnapshot,
  };
}

export interface UnloadFlushInput {
  paused: boolean;
  hasProject: boolean;
  canvasId: number | null;
  baseVersion: number | null;
  dirty: boolean;
  hasDraftOnServer: boolean;
  snapshot: string;
  lastSnapshot: string | null;
  resetPending: boolean;
  /** 十一审 Codex R2：发生跨页/版本草稿冲突后整份暂停自动覆盖，直至主保存/重载或用户显式接管 */
  draftConflictBlocked?: boolean;
  blockedSnapshot: string | null;
  blockedReason: DraftBlockReason | null;
  /** 当前正在进行的 keepalive 卸载 PUT 内容键（用于 visibilitychange+pagehide 去重，不阻挡不同快照） */
  inflightUnloadKey: string | null;
  /** 最近一次发出且尚未完成的草稿写入键（tick 或 unload），防止在途 B 时撤销回旧基线 A 被误判已同步 */
  inflightWriteKey: string | null;
  bytes: number;
  maxBytes: number;
}

export type UnloadFlushDecision =
  | { action: 'skip' }
  | { action: 'rebaseline'; snapshot: string; consumeReset: boolean }
  | { action: 'too_large' }
  | { action: 'flush'; flushKey: string; consumeReset: boolean };

export interface TickSyncInput {
  dirty: boolean;
  hasDraftOnServer: boolean;
  snapshot: string;
  lastSnapshot: string | null;
  resetPending: boolean;
  /** 十一审 Codex R2：发生跨页/版本草稿冲突后整份暂停自动覆盖，直至主保存/重载或用户显式接管 */
  draftConflictBlocked?: boolean;
  blockedSnapshot: string | null;
  blockedReason: DraftBlockReason | null;
  activeUnloadKey: string | null;
  inflightWriteKey: string | null;
  currentFlushKey: string;
}

export type TickSyncDecision =
  | { action: 'rebaseline'; snapshot: string; consumeReset: boolean }
  | { action: 'no_changes' }
  | { action: 'blocked' }
  | { action: 'put'; consumeReset: boolean };

/**
 * 30s tick 与卸载兜底共享的基线/reset/阻塞/在途协调语义（十一审 Codex R2）：
 * - 发生 resetPending 时：旧冲突阻塞与旧基线一并失效；!dirty 仅 rebaseline，dirty 直接放行 PUT 并消费 reset；
 * - 发生跨页草稿冲突（draftConflictBlocked=true）时：持续阻塞后续整份覆盖（不随编辑变化自动解除），保留本地改动待用户主保存/重载；
 * - 若卸载通道已对同一内容键发出在途 keepalive PUT，tick 跳过重复发送；
 * - 若存在内容不同的在途写入（如在途 B、当前已撤销回旧基线 A），即使 snapshot===lastSnapshot 也不得跳过，必须补发覆盖。
 */
export function evaluateTickSync(input: TickSyncInput): TickSyncDecision {
  if (input.resetPending) {
    if (!input.dirty) {
      return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: true };
    }
    return { action: 'put', consumeReset: true };
  }

  if (input.draftConflictBlocked) {
    return { action: 'blocked' };
  }

  const hasConflictingInflight =
    input.inflightWriteKey !== null && input.inflightWriteKey !== input.currentFlushKey;

  // 四审 Codex R3：仅在不存在更新冲突写入时，才允许按同内容在途卸载请求去重
  if (
    !hasConflictingInflight &&
    input.activeUnloadKey !== null &&
    input.activeUnloadKey === input.currentFlushKey
  ) {
    return { action: 'no_changes' };
  }

  if (input.lastSnapshot === null) {
    // 四审 Codex R2 + Claude R1：服务端状态未知（hasDraftOnServer=true）时即使 !dirty 也必须补发同步
    if (!input.dirty && !input.hasDraftOnServer && !hasConflictingInflight) {
      return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: false };
    }
    if (input.blockedSnapshot === input.snapshot && input.blockedReason !== null) {
      return { action: 'blocked' };
    }
    return { action: 'put', consumeReset: false };
  }

  if (!input.dirty && !input.hasDraftOnServer && !hasConflictingInflight) {
    if (input.snapshot === input.lastSnapshot) {
      return { action: 'no_changes' };
    }
    return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: false };
  }

  if (input.blockedSnapshot === input.snapshot && input.blockedReason !== null) {
    return { action: 'blocked' };
  }

  if (!hasConflictingInflight && input.snapshot === input.lastSnapshot) {
    return { action: 'no_changes' };
  }

  return { action: 'put', consumeReset: false };
}

/**
 * 卸载兜底纯判定函数（债务 #44 + 十一审 Codex R2）：
 * - 跨页冲突暂停态（draftConflictBlocked=true）下同样跳过离页覆盖，避免静默覆盖他页未查看草稿；
 * - 仅在无冲突写入时对同一有效快照的在途 keepalive 卸载请求去重；
 * - 存在内容不同的在途写入（如 unload A → tick B → 撤销 A）或前次写入失败致基线失效时，必须补发覆盖。
 */
export function evaluateUnloadFlush(input: UnloadFlushInput): UnloadFlushDecision {
  if (
    input.paused ||
    !input.hasProject ||
    input.canvasId === null ||
    input.baseVersion === null
  ) {
    return { action: 'skip' };
  }

  const flushKey = `${input.canvasId}:${input.baseVersion}:${input.snapshot}`;
  const hasConflictingInflight =
    input.inflightWriteKey !== null && input.inflightWriteKey !== flushKey;

  // 主版本保存/重载后触发过 reset：无新编辑则同步重抓基线并清旧阻塞；有新编辑则忽略旧阻塞与旧基线放行 PUT
  if (input.resetPending) {
    if (!input.dirty) {
      return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: true };
    }
    if (!hasConflictingInflight && input.inflightUnloadKey === flushKey) {
      return { action: 'skip' };
    }
    if (input.bytes > input.maxBytes) {
      return { action: 'too_large' };
    }
    return { action: 'flush', flushKey, consumeReset: true };
  }

  if (input.draftConflictBlocked) {
    return { action: 'skip' };
  }

  // 四审 Codex R3：仅在无更新冲突写入时，才按同快照在途 keepalive 卸载请求去重（防 unload A → tick B → 撤销 A 被误跳过）
  if (!hasConflictingInflight && input.inflightUnloadKey === flushKey) {
    return { action: 'skip' };
  }

  // 尚未抓过基线（含失败后基线失效）：仅在无编辑、服务端无未知草稿且无冲突在途写入时允许 rebaseline
  if (input.lastSnapshot === null) {
    if (!input.dirty && !input.hasDraftOnServer && !hasConflictingInflight) {
      return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: false };
    }
  } else if (!input.dirty && !input.hasDraftOnServer && !hasConflictingInflight) {
    if (input.snapshot === input.lastSnapshot) {
      return { action: 'skip' };
    }
    return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: false };
  }

  // 与 tick 对齐：未发生 reset 时，同快照命中 413/429 阻塞则离页也不重复刷请求
  if (input.blockedSnapshot === input.snapshot && input.blockedReason !== null) {
    return { action: 'skip' };
  }

  if (!hasConflictingInflight && input.lastSnapshot !== null && input.snapshot === input.lastSnapshot) {
    return { action: 'skip' };
  }

  if (input.bytes > input.maxBytes) {
    return { action: 'too_large' };
  }

  return { action: 'flush', flushKey, consumeReset: false };
}

export interface UseDraftAutosaveReturn {
  status: DraftStatus;
  /** 上次成功的 PUT draft 时间戳（用于顶栏"草稿已保存 14:23"展示）*/
  lastSavedAt: number | null;
}

/**
 * 把 MultiCanvasProject 序列化为 canonical JSON
 * （sheets/nodes/connectors 都按 id 升序排序，避免数组重排导致假阳性 diff）
 *
 * 判断点 1 决策：选 canonical 而非浅比，准确捕获深层 detailConfig/data 变更
 */
export function canonicalizeProject(project: MultiCanvasProject): string {
  const sortedSheets: CanvasSheet[] = [...project.sheets]
    .map((sheet) => ({
      ...sheet,
      nodes: [...(sheet.nodes ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
      connectors: [...(sheet.connectors ?? [])].sort((a: FlowConnector, b: FlowConnector) =>
        a.id.localeCompare(b.id),
      ),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return JSON.stringify({ ...project, sheets: sortedSheets });
}

export function useDraftAutosave(options: UseDraftAutosaveOptions): UseDraftAutosaveReturn {
  const {
    canvasId,
    baseVersion,
    project,
    dirty = false,
    enabled,
    onLegacyLocalStorageDetected,
    onServerDraftDiscovered,
    onServerNoDraftConfirmed,
  } = options;
  const onServerDraftDiscoveredRef = useRef(onServerDraftDiscovered);
  useEffect(() => {
    onServerDraftDiscoveredRef.current = onServerDraftDiscovered;
  }, [onServerDraftDiscovered]);
  const onServerNoDraftConfirmedRef = useRef(onServerNoDraftConfirmed);
  useEffect(() => {
    onServerNoDraftConfirmedRef.current = onServerNoDraftConfirmed;
  }, [onServerNoDraftConfirmed]);

  const [status, setStatus] = useState<DraftStatus>('idle');
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);

  type ActiveDraftWrite = { seq: number; key: string };

  const tickAbortRef = useRef<AbortController | null>(null);
  // 上次成功 PUT 或刚加载时的 canonical 字符串（用于 diff）
  const lastSnapshotRef = useRef<string | null>(null);
  // 三/四/五审 Codex R1–R3：用带 seq + key 的结构化在途记录取代粗粒度布尔 inflightRef 与裸去重键；
  // 每条记录只由持有对应 seq 的请求在 finally 释放，且仅当拥有当前有效 seq 时才允许去重
  const inflightTickRef = useRef<ActiveDraftWrite | null>(null);
  const inflightUnloadRef = useRef<ActiveDraftWrite | null>(null);
  const latestInflightWriteRef = useRef<ActiveDraftWrite | null>(null);
  // 本地单调递增写序号（与 draftWriteFence 的跨重载 clientGen/clientSeq 配合，
  // 既在服务端事务内拦截同会话/跨重载/DELETE 后乱序旧写，也在客户端拦截过期回包）
  const writeSeqRef = useRef(0);
  // 双外审 Claude R2：标记当前画布本会话内是否曾实际写入过服务端草稿（或失败后服务端状态未知）
  const hasDraftOnServerRef = useRef(false);
  // ref-stable inputs（codex P4 二审 #1）：tick 从 ref 读 project/baseVersion/canvasId/dirty，
  // 避免 project 变化重启 interval 导致"最后一次编辑后 30s 才 PUT"
  const projectRef = useRef(project);
  const baseVersionRef = useRef(baseVersion);
  const canvasIdRef = useRef(canvasId);
  const dirtyRef = useRef(dirty);
  // codex P4 二审 #5：canvasId 变化时重置 lastSnapshotRef 不依赖组件 unmount
  const lastCanvasIdRef = useRef<number | null>(canvasId);
  // 监听主版本保存触发的 snapshot 重置（按 canvasId 隔离）
  const lastSeenResetVersionRef = useRef<number>(getDraftSnapshotResetVersion(canvasId));
  // codex P4 二审 #2：413/429 后阻塞同 snapshot 自动重发，等用户产生新编辑（snapshot 变化）或 reset 清阻塞
  const blockedSnapshotRef = useRef<string | null>(null);
  const blockedReasonRef = useRef<DraftBlockReason | null>(null);
  // 十一审 Codex R2：跨客户端/版本冲突后整份暂停自动草稿覆盖（绝不静默采纳他页 currentRevision），
  // 仅当主版本保存/重载或用户在恢复弹窗中明确决策（adoptionEpoch 递增）时解除
  const draftConflictBlockedRef = useRef(false);
  const lastSeenAdoptionEpochRef = useRef<number>(
    canvasId !== null ? getDraftRecoveryDecision(canvasId).epoch : 0,
  );
  useEffect(() => {
    projectRef.current = project;
  }, [project]);
  useEffect(() => {
    baseVersionRef.current = baseVersion;
  }, [baseVersion]);
  useEffect(() => {
    canvasIdRef.current = canvasId;
  }, [canvasId]);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  // ---- canvasId 变化时重置 snapshot 基线（codex P4 二审 #5 + 外审 R1：必须排在 eager baseline 之前）----
  // 切画布不依赖组件 unmount——直接代码保护，避免用旧画布 snapshot 与新画布比导致
  // 写入"初始草稿"；排在 eager baseline 之前，避免同次提交中先抓新基线再被清成 null
  // 五审 Claude R4：切画布不强制 abort 旧画布在途 tick（cancelled/seq 已阻止其污染新画布状态）
  useEffect(() => {
    if (lastCanvasIdRef.current !== canvasId) {
      lastCanvasIdRef.current = canvasId;
      tickAbortRef.current = null;
      writeSeqRef.current += 1;
      lastSnapshotRef.current = null;
      hasDraftOnServerRef.current = false;
      inflightTickRef.current = null;
      inflightUnloadRef.current = null;
      latestInflightWriteRef.current = null;
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
      draftConflictBlockedRef.current = false;
      lastSeenResetVersionRef.current = getDraftSnapshotResetVersion(canvasId);
      lastSeenAdoptionEpochRef.current =
        canvasId !== null ? getDraftRecoveryDecision(canvasId).epoch : 0;
      // 六审 Codex R4：切换画布时清零上一张画布的保存时间与状态，防干净画布 B 沿用 A 的 saved 状态
      setLastSavedAt(null);
      setStatus('idle');
    }
  }, [canvasId]);

  // ---- 债务 #44 + 五审 Codex R2 / Claude R1：画布干净加载完成或主版本刚保存完毕时立即抓拍基线 ----
  useEffect(() => {
    if (!enabled || canvasId === null || project === null || baseVersion === null) return;
    const resetPending =
      lastSeenResetVersionRef.current !== getDraftSnapshotResetVersion(canvasId);
    if (
      shouldEagerRebaseline({
        dirty,
        resetPending,
        lastSnapshot: lastSnapshotRef.current,
        hasDraftOnServer: hasDraftOnServerRef.current,
        hasInflightWrite: latestInflightWriteRef.current !== null,
      })
    ) {
      if (resetPending) {
        tickAbortRef.current?.abort();
        tickAbortRef.current = null;
      }
      writeSeqRef.current += 1;
      lastSnapshotRef.current = canonicalizeProject(project);
      lastSeenResetVersionRef.current = getDraftSnapshotResetVersion(canvasId);
      hasDraftOnServerRef.current = false;
      inflightTickRef.current = null;
      inflightUnloadRef.current = null;
      latestInflightWriteRef.current = null;
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
      if (resetPending) {
        draftConflictBlockedRef.current = false;
      }
      // 四审 Claude R2：主版本保存/重置后一并收敛 saving / failed / too_large / quota 为 no_changes
      setStatus((prev) =>
        prev === 'saving' || prev === 'failed' || prev === 'too_large' || prev === 'quota'
          ? 'no_changes'
          : prev,
      );
    }
  }, [enabled, canvasId, project, baseVersion, dirty]);

  // ---- 一次性 localStorage 迁移检测（判断点 3 codex 补充 + 十审 Codex R5：typeof localStorage 放入 try/catch）----
  // 用 ref 保证只触发一次，避免 enabled 切换时多次回调
  const legacyCheckedRef = useRef(false);
  useEffect(() => {
    if (legacyCheckedRef.current) return;
    legacyCheckedRef.current = true;
    try {
      if (typeof localStorage === 'undefined') return;
      const legacy = localStorage.getItem(LEGACY_LOCAL_STORAGE_KEY);
      if (legacy && onLegacyLocalStorageDetected) {
        onLegacyLocalStorageDetected(legacy);
      }
    } catch {
      // localStorage 访问失败（隐私模式/禁存储 SecurityError 等）→ silent
    }
  }, [onLegacyLocalStorageDetected]);

  // ---- 30s 定时器主循环（ref-stable，不被 project 变化重启）----
  useEffect(() => {
    if (!enabled) {
      setStatus('idle');
      tickAbortRef.current = null;
      writeSeqRef.current += 1;
      lastSnapshotRef.current = null;
      hasDraftOnServerRef.current = false;
      inflightTickRef.current = null;
      inflightUnloadRef.current = null;
      latestInflightWriteRef.current = null;
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
      draftConflictBlockedRef.current = false;
      return;
    }
    if (canvasId === null) {
      setStatus('idle');
      return;
    }

    let cancelled = false;
    const boundCid = canvasId;
    const abortActiveTick = () => {
      tickAbortRef.current?.abort();
      tickAbortRef.current = null;
    };
    let cidAborters = activeTickAbortByCanvas.get(boundCid);
    if (!cidAborters) {
      cidAborters = new Set();
      activeTickAbortByCanvas.set(boundCid, cidAborters);
    }
    cidAborters.add(abortActiveTick);

    // 十五审 Codex R1/R2：按决策类型（restored / discarded / kept）精确同步自动保存状态：
    // - kept：用户选择保留原服务端草稿，强制保持 draftConflictBlockedRef=true（无论是否 dirty 均禁止自动/离页覆盖原草稿）；
    // - discarded：确认服务端已无草稿，解除冲突暂停与 stale 阻塞、清 hasDraftOnServerRef，干净画布立即重抓基线防复活；
    // - restored：用户确认接管服务端草稿，解除冲突暂停与 stale 阻塞，允许后续编辑按已接管修订号继续保存
    const syncAdoptionEpoch = (cid: number) => {
      const decision = getDraftRecoveryDecision(cid);
      if (decision.epoch !== lastSeenAdoptionEpochRef.current) {
        lastSeenAdoptionEpochRef.current = decision.epoch;
        if (decision.kind === 'kept') {
          draftConflictBlockedRef.current = true;
          hasDraftOnServerRef.current = false;
          if (!dirtyRef.current && projectRef.current !== null) {
            lastSnapshotRef.current = canonicalizeProject(projectRef.current);
            setStatus('no_changes');
          }
          return;
        }
        draftConflictBlockedRef.current = false;
        if (blockedReasonRef.current === 'stale') {
          blockedSnapshotRef.current = null;
          blockedReasonRef.current = null;
        }
        if (decision.kind === 'discarded') {
          hasDraftOnServerRef.current = false;
          if (!dirtyRef.current && projectRef.current !== null) {
            lastSnapshotRef.current = canonicalizeProject(projectRef.current);
            setStatus('no_changes');
          }
        }
      }
    };

    const tick = async () => {
      if (cancelled) return;
      // 仅拦截“当前最新序号”仍在途的 tick，不让切画布/reset 前的旧请求阻塞新画布
      if (inflightTickRef.current !== null && inflightTickRef.current.seq === writeSeqRef.current) {
        return;
      }

      const cur = projectRef.current;
      const cid = canvasIdRef.current;
      const bv = baseVersionRef.current;
      if (cur === null || cid === null || bv === null) return;
      if (isDraftAutosavePaused(cid)) return; // 仅本画布主版本保存中暂停

      syncAdoptionEpoch(cid);

      const snapshot = canonicalizeProject(cur);
      const currentFlushKey = `${cid}:${bv}:${snapshot}`;
      const resetPending =
        lastSeenResetVersionRef.current !== getDraftSnapshotResetVersion(cid);

      // 四审 Codex R3：仅当在途卸载请求仍拥有当前最新序号时，才允许作为 activeUnloadKey 参与去重
      const activeUnloadKey =
        inflightUnloadRef.current !== null &&
        inflightUnloadRef.current.seq === writeSeqRef.current
          ? inflightUnloadRef.current.key
          : null;

      const tickDecision = evaluateTickSync({
        dirty: dirtyRef.current,
        hasDraftOnServer: hasDraftOnServerRef.current,
        snapshot,
        lastSnapshot: lastSnapshotRef.current,
        resetPending,
        draftConflictBlocked: draftConflictBlockedRef.current,
        blockedSnapshot: blockedSnapshotRef.current,
        blockedReason: blockedReasonRef.current,
        activeUnloadKey,
        inflightWriteKey: latestInflightWriteRef.current?.key ?? null,
        currentFlushKey,
      });

      if (tickDecision.action === 'rebaseline') {
        if (tickDecision.consumeReset) {
          lastSeenResetVersionRef.current = getDraftSnapshotResetVersion(cid);
          draftConflictBlockedRef.current = false;
        }
        tickAbortRef.current?.abort();
        tickAbortRef.current = null;
        writeSeqRef.current += 1;
        lastSnapshotRef.current = tickDecision.snapshot;
        hasDraftOnServerRef.current = false;
        inflightTickRef.current = null;
        inflightUnloadRef.current = null;
        latestInflightWriteRef.current = null;
        blockedSnapshotRef.current = null;
        blockedReasonRef.current = null;
        setStatus('no_changes');
        return;
      }

      if (tickDecision.action === 'blocked') {
        return; // 状态已是 too_large/quota/failed；不重复覆盖
      }

      if (tickDecision.action === 'no_changes') {
        setStatus((prev) => (prev === 'saved' || prev === 'no_changes' ? prev : 'no_changes'));
        return;
      }

      if (tickDecision.consumeReset) {
        lastSeenResetVersionRef.current = getDraftSnapshotResetVersion(cid);
        lastSnapshotRef.current = null;
        hasDraftOnServerRef.current = false;
        draftConflictBlockedRef.current = false;
      }

      // 十五审 Codex R2/R3：新协议 PUT 严格要求已知 expectedRevision；
      // 补探测绑定共享操作代数 probeOpGen，由恢复状态机统一裁定是否接受 200/404 结果；
      // 探测完成后重读最新 project/dirty/resetVersion 重新计算快照与写入判定，杜绝把等待期间已撤销的旧编辑写成草稿
      let effectiveSnapshot = snapshot;
      let effectiveFlushKey = currentFlushKey;
      let expectedRevision = getKnownDraftRevision(cid);
      if (expectedRevision === undefined) {
        if (isDraftDiscardInFlight(cid)) {
          return;
        }
        const probeSeq = ++writeSeqRef.current;
        const probeClientId = getDraftClientId(cid);
        const probeEpoch = getDraftRecoveryDecision(cid).epoch;
        const probeOpGen = getDraftRecoveryOpGen(cid);
        const probeWrite: ActiveDraftWrite = { seq: probeSeq, key: currentFlushKey };
        inflightTickRef.current = probeWrite;
        try {
          const discoveredDraft = await apiGetDraft(cid);
          if (
            !cancelled &&
            !isDraftAutosavePaused(cid) &&
            !isDraftDiscardInFlight(cid) &&
            isDraftCanvasSessionActive(cid, probeClientId) &&
            getDraftRecoveryDecision(cid).epoch === probeEpoch &&
            getDraftRecoveryOpGen(cid) === probeOpGen &&
            getKnownDraftRevision(cid) === undefined &&
            writeSeqRef.current === probeSeq &&
            canvasIdRef.current === cid &&
            baseVersionRef.current === bv
          ) {
            draftConflictBlockedRef.current = true;
            lastSnapshotRef.current = null;
            hasDraftOnServerRef.current = true;
            setStatus('failed');
            onServerDraftDiscoveredRef.current?.(discoveredDraft, probeClientId, probeOpGen);
          }
          return;
        } catch (probeErr) {
          if (
            cancelled ||
            isDraftAutosavePaused(cid) ||
            isDraftDiscardInFlight(cid) ||
            !isDraftCanvasSessionActive(cid, probeClientId) ||
            getDraftRecoveryDecision(cid).epoch !== probeEpoch ||
            getDraftRecoveryOpGen(cid) !== probeOpGen ||
            writeSeqRef.current !== probeSeq ||
            canvasIdRef.current !== cid ||
            baseVersionRef.current !== bv
          ) {
            return;
          }
          if (isExplicitNoDraftError(probeErr)) {
            if (onServerNoDraftConfirmedRef.current) {
              const accepted = onServerNoDraftConfirmedRef.current(
                cid,
                probeErr.revision,
                probeClientId,
                probeOpGen,
              );
              if (!accepted) {
                return;
              }
            } else {
              setKnownDraftRevision(cid, probeErr.revision);
            }
            expectedRevision = getKnownDraftRevision(cid);
            if (expectedRevision === undefined) {
              return;
            }
          } else {
            setStatus('failed');
            console.warn('[draft autosave] probe GET failed', probeErr);
            return;
          }
        } finally {
          if (inflightTickRef.current?.seq === probeSeq) {
            inflightTickRef.current = null;
          }
        }

        // 十五审 Codex R3：补探测等待期间画布可能已撤销回干净基线或继续编辑，重读最新状态重新判定
        syncAdoptionEpoch(cid);
        const latestCur = projectRef.current;
        const latestCid = canvasIdRef.current;
        const latestBv = baseVersionRef.current;
        if (latestCur === null || latestCid !== cid || latestBv !== bv || isDraftAutosavePaused(cid)) {
          return;
        }
        effectiveSnapshot = canonicalizeProject(latestCur);
        effectiveFlushKey = `${cid}:${bv}:${effectiveSnapshot}`;
        const latestResetPending =
          lastSeenResetVersionRef.current !== getDraftSnapshotResetVersion(cid);
        const latestActiveUnloadKey =
          inflightUnloadRef.current !== null &&
          inflightUnloadRef.current.seq === writeSeqRef.current
            ? inflightUnloadRef.current.key
            : null;
        const reDecision = evaluateTickSync({
          dirty: dirtyRef.current,
          hasDraftOnServer: hasDraftOnServerRef.current,
          snapshot: effectiveSnapshot,
          lastSnapshot: lastSnapshotRef.current,
          resetPending: latestResetPending,
          draftConflictBlocked: draftConflictBlockedRef.current,
          blockedSnapshot: blockedSnapshotRef.current,
          blockedReason: blockedReasonRef.current,
          activeUnloadKey: latestActiveUnloadKey,
          inflightWriteKey: latestInflightWriteRef.current?.key ?? null,
          currentFlushKey: effectiveFlushKey,
        });
        if (reDecision.action === 'rebaseline') {
          if (reDecision.consumeReset) {
            lastSeenResetVersionRef.current = getDraftSnapshotResetVersion(cid);
            draftConflictBlockedRef.current = false;
          }
          writeSeqRef.current += 1;
          lastSnapshotRef.current = reDecision.snapshot;
          hasDraftOnServerRef.current = false;
          blockedSnapshotRef.current = null;
          blockedReasonRef.current = null;
          setStatus('no_changes');
          return;
        }
        if (reDecision.action === 'blocked') return;
        if (reDecision.action === 'no_changes') {
          setStatus((prev) => (prev === 'saved' || prev === 'no_changes' ? prev : 'no_changes'));
          return;
        }
        if (reDecision.consumeReset) {
          lastSeenResetVersionRef.current = getDraftSnapshotResetVersion(cid);
          lastSnapshotRef.current = null;
          hasDraftOnServerRef.current = false;
          draftConflictBlockedRef.current = false;
        }
      }

      // snapshot 变化或 reset 消费 → 清旧阻塞与被取代的旧卸载去重记录；
      // 九审 Codex R3：记录本次新写是否取代了内容不同且结果未知的在途写入（用于 413/429 时失效不再可信的旧基线）
      const supersededDifferentInflight =
        latestInflightWriteRef.current !== null &&
        latestInflightWriteRef.current.key !== effectiveFlushKey;
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
      inflightUnloadRef.current = null;
      tickAbortRef.current?.abort();
      const abortController = new AbortController();
      tickAbortRef.current = abortController;
      const capturedResetVersion = getDraftSnapshotResetVersion(cid);
      const capturedSeq = ++writeSeqRef.current;
      const writeStamp = nextDraftWriteStamp(cid);
      const activeWrite: ActiveDraftWrite = { seq: capturedSeq, key: effectiveFlushKey };
      inflightTickRef.current = activeWrite;
      latestInflightWriteRef.current = activeWrite;
      setStatus('saving');
      try {
        const res = await putDraft(cid, effectiveSnapshot, bv, {
          signal: abortController.signal,
          clientId: writeStamp.clientId,
          clientSeq: writeStamp.clientSeq,
          expectedRevision,
        });
        const sessionActive = isDraftCanvasSessionActive(cid, writeStamp.clientId);
        const contextStillCurrent = canCommitDraftWrite({
          cancelled,
          paused: isDraftAutosavePaused(cid),
          sessionActive,
          capturedSeq,
          currentSeq: writeSeqRef.current,
          capturedCanvasId: cid,
          currentCanvasId: canvasIdRef.current,
          capturedBaseVersion: bv,
          currentBaseVersion: baseVersionRef.current,
          capturedResetVersion,
          currentResetVersion: getDraftSnapshotResetVersion(cid),
        });
        if (!contextStillCurrent) {
          if (
            !cancelled &&
            sessionActive &&
            writeSeqRef.current === capturedSeq &&
            canvasIdRef.current === cid &&
            baseVersionRef.current === bv &&
            getDraftSnapshotResetVersion(cid) === capturedResetVersion &&
            isDraftAutosavePaused(cid)
          ) {
            lastSnapshotRef.current = null;
            hasDraftOnServerRef.current = true;
            setStatus('no_changes');
          }
          return;
        }
        const currentSnapshot =
          projectRef.current !== null ? canonicalizeProject(projectRef.current) : null;
        const outcome = resolveDraftWriteOutcome({
          staleIgnored: Boolean(res.staleIgnored),
          currentRevision: res.currentRevision,
          sentSnapshot: effectiveSnapshot,
          currentSnapshot,
        });
        if (outcome.kind === 'stale_conflict') {
          // 十一审 Codex R2 + 十五审 Claude R1：发生跨页/版本草稿冲突，绝不采纳他页 currentRevision；
          // 清除已过期 knownRevision 以便主保存解除阻塞后下次编辑重新 GET 并由恢复弹窗交给用户决策
          clearKnownDraftRevision(cid);
          draftConflictBlockedRef.current = true;
          lastSnapshotRef.current = null;
          hasDraftOnServerRef.current = true;
          blockedSnapshotRef.current = outcome.blockSnapshot;
          blockedReasonRef.current = 'stale';
          setStatus('failed');
          return;
        }
        if (typeof res.revision === 'number') {
          setKnownDraftRevision(cid, res.revision);
          clearAdoptedDraftRevision(cid);
        }
        lastSnapshotRef.current = outcome.lastSnapshot;
        hasDraftOnServerRef.current = true;
        if (outcome.markSaved) {
          setLastSavedAt(Date.now());
          setStatus('saved');
        } else {
          setStatus((prev) => (prev === 'saving' ? 'no_changes' : prev));
        }
      } catch (err) {
        const sessionActive = isDraftCanvasSessionActive(cid, writeStamp.clientId);
        const contextStillCurrent = canCommitDraftWrite({
          cancelled,
          paused: isDraftAutosavePaused(cid),
          sessionActive,
          capturedSeq,
          currentSeq: writeSeqRef.current,
          capturedCanvasId: cid,
          currentCanvasId: canvasIdRef.current,
          capturedBaseVersion: bv,
          currentBaseVersion: baseVersionRef.current,
          capturedResetVersion,
          currentResetVersion: getDraftSnapshotResetVersion(cid),
        });
        if (!contextStillCurrent) {
          if (
            !cancelled &&
            sessionActive &&
            writeSeqRef.current === capturedSeq &&
            canvasIdRef.current === cid &&
            baseVersionRef.current === bv &&
            getDraftSnapshotResetVersion(cid) === capturedResetVersion &&
            isDraftAutosavePaused(cid)
          ) {
            lastSnapshotRef.current = null;
            hasDraftOnServerRef.current = true;
            // 六审 Claude R3：pauseDraftAutosave 主动 abort 在途 tick 属于程序取消，不误报 failed
            setStatus(abortController.signal.aborted ? 'no_changes' : 'failed');
          }
          return;
        }
        if (abortController.signal.aborted) {
          lastSnapshotRef.current = null;
          hasDraftOnServerRef.current = true;
          setStatus('no_changes');
          return;
        }
        const apiErr = err as ApiError;
        if (apiErr?.status === 413) {
          blockedSnapshotRef.current = effectiveSnapshot;
          blockedReasonRef.current = 'too_large';
          if (supersededDifferentInflight) {
            lastSnapshotRef.current = null;
            hasDraftOnServerRef.current = true;
          }
          setStatus('too_large');
        } else if (apiErr?.status === 429) {
          blockedSnapshotRef.current = effectiveSnapshot;
          blockedReasonRef.current = 'quota';
          if (supersededDifferentInflight) {
            lastSnapshotRef.current = null;
            hasDraftOnServerRef.current = true;
          }
          setStatus('quota');
        } else {
          // 四审 Codex R2 + Claude R1：普通网络错误可能“已落库但丢响应”，
          // 必须失效旧基线并标记 hasDraftOnServer=true，防止撤销回旧基线后跳过同步
          lastSnapshotRef.current = null;
          hasDraftOnServerRef.current = true;
          setStatus('failed');
        }
        console.warn('[draft autosave] put failed', apiErr);
      } finally {
        if (tickAbortRef.current === abortController) {
          tickAbortRef.current = null;
        }
        if (inflightTickRef.current?.seq === capturedSeq) {
          inflightTickRef.current = null;
        }
        if (latestInflightWriteRef.current?.seq === capturedSeq) {
          latestInflightWriteRef.current = null;
        }
      }
    };

    const timer = setInterval(tick, DRAFT_AUTOSAVE_INTERVAL_MS);

    // ---- 卸载兜底（codex P4 二/三审 + 债务 #44 + 十二审 Codex R2/R4/R6）----
    const flushOnUnload = () => {
      const cur = projectRef.current;
      const cid = canvasIdRef.current;
      const bv = baseVersionRef.current;
      if (cid !== null) {
        syncAdoptionEpoch(cid);
      }
      const snapshot = cur !== null ? canonicalizeProject(cur) : '';
      // 按实际发送的 JSON 请求体（含双重转义与 clientId/clientSeq/expectedRevision）精确计算 UTF-8 字节数
      const previewStamp = cid !== null ? peekNextDraftWriteStamp(cid) : null;
      const previewRevision = cid !== null ? getKnownDraftRevision(cid) : undefined;
      const bytes =
        cur !== null && previewStamp !== null
          ? new Blob([
              buildPutDraftPayloadString({
                data: snapshot,
                baseVersion: bv ?? 0,
                clientId: previewStamp.clientId,
                clientSeq: previewStamp.clientSeq,
                expectedRevision: previewRevision,
              }),
            ]).size
          : 0;
      const resetPending =
        lastSeenResetVersionRef.current !== getDraftSnapshotResetVersion(cid);

      // 四审 Codex R3：仅当在途卸载请求仍拥有当前最新写序号时才允许去重
      const inflightUnloadKey =
        inflightUnloadRef.current !== null &&
        inflightUnloadRef.current.seq === writeSeqRef.current
          ? inflightUnloadRef.current.key
          : null;

      // 十三审 Codex R5：离页兜底仅在主保存实际在途（isMainSaveActive）时跳过；
      // 主保存结束（无论成功或失败）并释放引用计数锁后，立即允许含新编辑的离页请求按 CAS 发送，消除 2s 离页盲区
      const decision = evaluateUnloadFlush({
        paused: isMainSaveActive(cid),
        hasProject: cur !== null,
        canvasId: cid,
        baseVersion: bv,
        dirty: dirtyRef.current,
        hasDraftOnServer: hasDraftOnServerRef.current,
        snapshot,
        lastSnapshot: lastSnapshotRef.current,
        resetPending,
        draftConflictBlocked: draftConflictBlockedRef.current,
        blockedSnapshot: blockedSnapshotRef.current,
        blockedReason: blockedReasonRef.current,
        inflightUnloadKey,
        inflightWriteKey: latestInflightWriteRef.current?.key ?? null,
        bytes,
        maxBytes: KEEPALIVE_PAYLOAD_MAX_BYTES,
      });

      if (decision.action === 'skip') return;
      if (decision.action === 'rebaseline') {
        if (decision.consumeReset) {
          lastSeenResetVersionRef.current = getDraftSnapshotResetVersion(cid);
          draftConflictBlockedRef.current = false;
        }
        tickAbortRef.current?.abort();
        tickAbortRef.current = null;
        writeSeqRef.current += 1;
        lastSnapshotRef.current = decision.snapshot;
        hasDraftOnServerRef.current = false;
        inflightTickRef.current = null;
        inflightUnloadRef.current = null;
        latestInflightWriteRef.current = null;
        blockedSnapshotRef.current = null;
        blockedReasonRef.current = null;
        return;
      }
      if (decision.action === 'too_large') {
        // 大草稿 keepalive 不可靠 → 跳过 + 顶栏 UI 反馈（保留在途普通 tick 不取消）
        setStatus('failed');
        console.warn(
          '[draft autosave] payload too large for keepalive flush, skipping',
          { bytes, threshold: KEEPALIVE_PAYLOAD_MAX_BYTES },
        );
        return;
      }

      // 十一审 Codex R4：同步离页路径若尚未确认服务端修订号（GET /draft 未完成或恢复弹窗未确认），
      // 绝不发出无 expectedRevision 的写请求，跳过并提示 failed 保护服务端已有草稿
      const expectedRevision = getKnownDraftRevision(cid!);
      if (expectedRevision === undefined) {
        setStatus('failed');
        return;
      }

      if (decision.consumeReset) {
        lastSeenResetVersionRef.current = getDraftSnapshotResetVersion(cid);
        lastSnapshotRef.current = null;
        hasDraftOnServerRef.current = false;
        draftConflictBlockedRef.current = false;
      }
      // 确认在 keepalive 容量内且已有权威修订号后再取消被取代的在途普通 tick
      const supersededDifferentInflight =
        latestInflightWriteRef.current !== null &&
        latestInflightWriteRef.current.key !== decision.flushKey;
      tickAbortRef.current?.abort();
      tickAbortRef.current = null;
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
      const capturedResetVersion = getDraftSnapshotResetVersion(cid!);
      const capturedSeq = ++writeSeqRef.current;
      const writeStamp = nextDraftWriteStamp(cid!);
      const activeWrite: ActiveDraftWrite = { seq: capturedSeq, key: decision.flushKey };
      inflightUnloadRef.current = activeWrite;
      latestInflightWriteRef.current = activeWrite;
      void putDraft(cid!, snapshot, bv!, {
        keepalive: true,
        clientId: writeStamp.clientId,
        clientSeq: writeStamp.clientSeq,
        expectedRevision,
      })
        .then((res) => {
          const sessionActive = isDraftCanvasSessionActive(cid!, writeStamp.clientId);
          const contextStillCurrent = canCommitDraftWrite({
            cancelled,
            paused: isMainSaveActive(cid!),
            sessionActive,
            capturedSeq,
            currentSeq: writeSeqRef.current,
            capturedCanvasId: cid!,
            currentCanvasId: canvasIdRef.current,
            capturedBaseVersion: bv!,
            currentBaseVersion: baseVersionRef.current,
            capturedResetVersion,
            currentResetVersion: getDraftSnapshotResetVersion(cid!),
          });
          if (contextStillCurrent) {
            const currentSnapshot =
              projectRef.current !== null ? canonicalizeProject(projectRef.current) : null;
            const outcome = resolveDraftWriteOutcome({
              staleIgnored: Boolean(res.staleIgnored),
              currentRevision: res.currentRevision,
              sentSnapshot: snapshot,
              currentSnapshot,
            });
            if (outcome.kind === 'stale_conflict') {
              clearKnownDraftRevision(cid!);
              draftConflictBlockedRef.current = true;
              lastSnapshotRef.current = null;
              hasDraftOnServerRef.current = true;
              blockedSnapshotRef.current = outcome.blockSnapshot;
              blockedReasonRef.current = 'stale';
              setStatus('failed');
              return;
            }
            if (typeof res.revision === 'number') {
              setKnownDraftRevision(cid!, res.revision);
              clearAdoptedDraftRevision(cid!);
            }
            lastSnapshotRef.current = outcome.lastSnapshot;
            hasDraftOnServerRef.current = true;
            if (outcome.markSaved) {
              setLastSavedAt(Date.now());
              setStatus('saved');
            } else {
              setStatus((prev) => (prev === 'saving' ? 'no_changes' : prev));
            }
          } else if (
            !cancelled &&
            sessionActive &&
            writeSeqRef.current === capturedSeq &&
            canvasIdRef.current === cid &&
            baseVersionRef.current === bv &&
            getDraftSnapshotResetVersion(cid!) === capturedResetVersion &&
            isMainSaveActive(cid!)
          ) {
            lastSnapshotRef.current = null;
            hasDraftOnServerRef.current = true;
            setStatus('no_changes');
          }
        })
        .catch((err) => {
          const sessionActive = isDraftCanvasSessionActive(cid!, writeStamp.clientId);
          const contextStillCurrent = canCommitDraftWrite({
            cancelled,
            paused: isMainSaveActive(cid!),
            sessionActive,
            capturedSeq,
            currentSeq: writeSeqRef.current,
            capturedCanvasId: cid!,
            currentCanvasId: canvasIdRef.current,
            capturedBaseVersion: bv!,
            currentBaseVersion: baseVersionRef.current,
            capturedResetVersion,
            currentResetVersion: getDraftSnapshotResetVersion(cid!),
          });
          if (contextStillCurrent) {
            const apiErr = err as ApiError;
            if (apiErr?.status === 413) {
              blockedSnapshotRef.current = snapshot;
              blockedReasonRef.current = 'too_large';
              if (supersededDifferentInflight) {
                lastSnapshotRef.current = null;
                hasDraftOnServerRef.current = true;
              }
              setStatus('too_large');
            } else if (apiErr?.status === 429) {
              blockedSnapshotRef.current = snapshot;
              blockedReasonRef.current = 'quota';
              if (supersededDifferentInflight) {
                lastSnapshotRef.current = null;
                hasDraftOnServerRef.current = true;
              }
              setStatus('quota');
            } else {
              // 四审 Codex R2 + Claude R1/R2：卸载普通网络失败后服务端状态未知，
              // 失效旧基线并标记 failed，确保返回页面后下轮 tick/离页必补发覆盖
              lastSnapshotRef.current = null;
              hasDraftOnServerRef.current = true;
              setStatus('failed');
            }
          } else if (
            // 五审 Codex R3：与 tick 统一，仅因主保存暂停期未能提交的卸载失败同样失效基线，
            // 若主保存随后失败无 reset，暂停结束后仍会补发同步
            !cancelled &&
            sessionActive &&
            writeSeqRef.current === capturedSeq &&
            canvasIdRef.current === cid &&
            baseVersionRef.current === bv &&
            getDraftSnapshotResetVersion(cid!) === capturedResetVersion &&
            isMainSaveActive(cid!)
          ) {
            lastSnapshotRef.current = null;
            hasDraftOnServerRef.current = true;
            setStatus('failed');
          }
        })
        .finally(() => {
          // 三审 Codex R3：去重与在途记录仅由拥有相同 seq 的请求在 finally 释放，
          // 既避免暂停期回包后去重键永久卡死，也避免 A→B→A 场景旧请求误清最新 A 的去重记录
          if (inflightUnloadRef.current?.seq === capturedSeq) {
            inflightUnloadRef.current = null;
          }
          if (latestInflightWriteRef.current?.seq === capturedSeq) {
            latestInflightWriteRef.current = null;
          }
        });
    };

    // 八审 Codex R2：切回前台/获焦绝不静默提代，避免旧待保存快照（如超 60KB 离页失败）在无新编辑时覆盖其他标签页较新草稿
    const onVisibility = () => {
      if (document.hidden) flushOnUnload();
    };
    const onPagehide = () => flushOnUnload();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPagehide);

    return () => {
      cancelled = true;
      const aborters = activeTickAbortByCanvas.get(boundCid);
      if (aborters) {
        aborters.delete(abortActiveTick);
        if (aborters.size === 0) {
          activeTickAbortByCanvas.delete(boundCid);
        }
      }
      // 五审 Claude R4：组件卸载或 SPA 切走时不强制 abort 已发出的在途 tick，
      // cancelled + seq 校验已阻止其污染状态，让在途草稿自然落库避免丢数据
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPagehide);
    };
    // 关键：不依赖 project / baseVersion；只在 enabled / canvasId 变化时重启
  }, [enabled, canvasId]);

  return { status, lastSavedAt };
}
