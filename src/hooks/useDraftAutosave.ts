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
import { putDraft, type ApiError } from '../api/canvases';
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

const moduleScopedPauseUntilRef = { current: 0 };

export function pauseDraftAutosave(durationMs = 5000): void {
  moduleScopedPauseUntilRef.current = Date.now() + durationMs;
}

export function resumeDraftAutosave(): void {
  moduleScopedPauseUntilRef.current = 0;
}

// 主版本保存成功后：清空所有 useDraftAutosave 实例的 snapshot 基线
// 避免下一轮 30s tick 用旧基线和当前 project 比 → 没变 → no_changes
// 然后接下来用户改一点 → diff 命中 → PUT，但服务端已 DELETE 了，再 PUT 又复活草稿
// 解：保存成功后强制下一轮 tick 重新抓 baseline（认为"已 sync"），等用户实际改才 PUT
const moduleScopedSnapshotResetVersion = { current: 0 };

export function resetDraftAutosaveSnapshot(): void {
  moduleScopedSnapshotResetVersion.current += 1;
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
}

export interface DraftWriteCommitCheckInput {
  cancelled: boolean;
  paused: boolean;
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
 * 统一校验草稿 PUT 异步回包是否仍属于当前有效上下文（双外审 Codex R1/R2 + Claude R3）：
 * - 拦截乱序回包（旧请求 A 晚于新请求 B 返回，capturedSeq !== currentSeq）；
 * - 拦截主版本保存/重置/切画布后的过期回包（baseVersion / resetVersion / canvasId 漂移或暂停中），
 *   防止过期成功响应覆盖新基线复活已删草稿，或过期 413/429 污染新版本阻塞状态。
 */
export function canCommitDraftWrite(input: DraftWriteCommitCheckInput): boolean {
  return (
    !input.cancelled &&
    !input.paused &&
    input.capturedSeq === input.currentSeq &&
    input.capturedCanvasId === input.currentCanvasId &&
    input.capturedBaseVersion === input.currentBaseVersion &&
    input.capturedResetVersion === input.currentResetVersion
  );
}

export interface UnloadFlushInput {
  paused: boolean;
  inflight: boolean;
  hasProject: boolean;
  canvasId: number | null;
  baseVersion: number | null;
  dirty: boolean;
  hasDraftOnServer: boolean;
  snapshot: string;
  lastSnapshot: string | null;
  resetPending: boolean;
  blockedSnapshot: string | null;
  blockedReason: 'too_large' | 'quota' | null;
  lastFlushedKey: string | null;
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
  blockedSnapshot: string | null;
  blockedReason: 'too_large' | 'quota' | null;
  activeFlushKey: string | null;
  currentFlushKey: string;
}

export type TickSyncDecision =
  | { action: 'rebaseline'; snapshot: string; consumeReset: boolean }
  | { action: 'no_changes' }
  | { action: 'blocked' }
  | { action: 'put'; consumeReset: boolean };

/**
 * 30s tick 与卸载兜底共享的基线/reset/阻塞语义（外审 R1 + 二审 Claude R2 / Codex R2-R3）：
 * - 发生 resetPending 时：旧阻塞信息与旧基线一并失效；!dirty 仅 rebaseline，dirty 直接放行 PUT 并消费 reset；
 * - 未写过草稿且 !dirty 时：绝不发无编辑幽灵草稿，仅对齐基线；
 * - 若卸载通道已对同一内容键发出在途 keepalive PUT，tick 跳过重复发送。
 */
export function evaluateTickSync(input: TickSyncInput): TickSyncDecision {
  if (input.resetPending) {
    if (!input.dirty) {
      return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: true };
    }
    return { action: 'put', consumeReset: true };
  }

  if (input.lastSnapshot === null) {
    if (!input.dirty) {
      return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: false };
    }
    if (input.blockedSnapshot === input.snapshot && input.blockedReason !== null) {
      return { action: 'blocked' };
    }
    if (input.activeFlushKey !== null && input.activeFlushKey === input.currentFlushKey) {
      return { action: 'no_changes' };
    }
    return { action: 'put', consumeReset: false };
  }

  if (!input.dirty && !input.hasDraftOnServer) {
    if (input.snapshot === input.lastSnapshot) {
      return { action: 'no_changes' };
    }
    return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: false };
  }

  if (input.blockedSnapshot === input.snapshot && input.blockedReason !== null) {
    return { action: 'blocked' };
  }

  if (input.snapshot === input.lastSnapshot) {
    return { action: 'no_changes' };
  }

  if (input.activeFlushKey !== null && input.activeFlushKey === input.currentFlushKey) {
    return { action: 'no_changes' };
  }

  return { action: 'put', consumeReset: false };
}

/**
 * 卸载兜底纯判定函数（债务 #44 + 一审 R1 + 二审 Claude R2 / Codex R3）：
 * 无编辑离页不发草稿 + visibilitychange/pagehide 去重 + 保存/重载后清理旧阻塞且不复活已删草稿
 */
export function evaluateUnloadFlush(input: UnloadFlushInput): UnloadFlushDecision {
  if (
    input.paused ||
    input.inflight ||
    !input.hasProject ||
    input.canvasId === null ||
    input.baseVersion === null
  ) {
    return { action: 'skip' };
  }

  const flushKey = `${input.canvasId}:${input.baseVersion}:${input.snapshot}`;

  // 主版本保存/重载后触发过 reset：无新编辑则同步重抓基线并清旧阻塞；有新编辑则忽略旧阻塞与旧基线放行 PUT
  if (input.resetPending) {
    if (!input.dirty) {
      return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: true };
    }
    if (input.lastFlushedKey === flushKey) {
      return { action: 'skip' };
    }
    if (input.bytes > input.maxBytes) {
      return { action: 'too_large' };
    }
    return { action: 'flush', flushKey, consumeReset: true };
  }

  // 尚未抓过基线（例如加载后前 30s 内离页）：无编辑时仅建基线绝不发 PUT；有真实编辑则按阻塞/去重规则放行
  if (input.lastSnapshot === null) {
    if (!input.dirty) {
      return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: false };
    }
  } else if (!input.dirty && !input.hasDraftOnServer) {
    if (input.snapshot === input.lastSnapshot) {
      return { action: 'skip' };
    }
    return { action: 'rebaseline', snapshot: input.snapshot, consumeReset: false };
  }

  // 与 tick 对齐：未发生 reset 时，同快照命中 413/429 阻塞则离页也不重复刷请求
  if (input.blockedSnapshot === input.snapshot && input.blockedReason !== null) {
    return { action: 'skip' };
  }

  if (input.lastSnapshot !== null && input.snapshot === input.lastSnapshot) {
    return { action: 'skip' };
  }

  // visibilitychange(hidden) 与 pagehide 往往在同一离页动作中连续触发：相同内容只发一次
  if (input.lastFlushedKey === flushKey) {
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
  const { canvasId, baseVersion, project, dirty = false, enabled, onLegacyLocalStorageDetected } = options;

  const [status, setStatus] = useState<DraftStatus>('idle');
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);

  // 上次成功 PUT 或刚加载时的 canonical 字符串（用于 diff）
  const lastSnapshotRef = useRef<string | null>(null);
  const inflightRef = useRef(false);
  // 债务 #44：记录最近一次卸载兜底已发出的内容键，防 visibilitychange + pagehide 双发及与 tick 重叠
  const lastFlushedUnloadKeyRef = useRef<string | null>(null);
  // 双外审 Codex R1/R2：单调递增写序号（tick / unload PUT / rebaseline / 切画布均递增），
  // 确保乱序或跨版本回包无法覆盖较新基线或污染阻塞状态
  const writeSeqRef = useRef(0);
  // 双外审 Claude R2：标记当前画布本会话内是否曾实际写入过服务端草稿
  const hasDraftOnServerRef = useRef(false);
  // ref-stable inputs（codex P4 二审 #1）：tick 从 ref 读 project/baseVersion/canvasId/dirty，
  // 避免 project 变化重启 interval 导致"最后一次编辑后 30s 才 PUT"
  const projectRef = useRef(project);
  const baseVersionRef = useRef(baseVersion);
  const canvasIdRef = useRef(canvasId);
  const dirtyRef = useRef(dirty);
  // codex P4 二审 #5：canvasId 变化时重置 lastSnapshotRef 不依赖组件 unmount
  const lastCanvasIdRef = useRef<number | null>(canvasId);
  // 监听主版本保存触发的 snapshot 重置（resetDraftAutosaveSnapshot 调用后重抓基线）
  const lastSeenResetVersionRef = useRef<number>(moduleScopedSnapshotResetVersion.current);
  // codex P4 二审 #2：413/429 后阻塞同 snapshot 重试，等 snapshot 变化或 reset 清阻塞
  const blockedSnapshotRef = useRef<string | null>(null);
  const blockedReasonRef = useRef<'too_large' | 'quota' | null>(null);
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
  useEffect(() => {
    if (lastCanvasIdRef.current !== canvasId) {
      lastCanvasIdRef.current = canvasId;
      writeSeqRef.current += 1;
      lastSnapshotRef.current = null;
      hasDraftOnServerRef.current = false;
      lastFlushedUnloadKeyRef.current = null;
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
    }
  }, [canvasId]);

  // ---- 债务 #44：画布干净加载完成或主版本刚保存完毕时立即抓拍基线（不等首个 30s tick）----
  useEffect(() => {
    if (!enabled || canvasId === null || project === null || baseVersion === null) return;
    const resetPending =
      lastSeenResetVersionRef.current !== moduleScopedSnapshotResetVersion.current;
    if (!dirty && (lastSnapshotRef.current === null || resetPending)) {
      writeSeqRef.current += 1;
      lastSnapshotRef.current = canonicalizeProject(project);
      lastSeenResetVersionRef.current = moduleScopedSnapshotResetVersion.current;
      hasDraftOnServerRef.current = false;
      lastFlushedUnloadKeyRef.current = null;
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
    }
  }, [enabled, canvasId, project, baseVersion, dirty]);

  // ---- 一次性 localStorage 迁移检测（判断点 3 codex 补充）----
  // 用 ref 保证只触发一次，避免 enabled 切换时多次回调
  const legacyCheckedRef = useRef(false);
  useEffect(() => {
    if (legacyCheckedRef.current) return;
    legacyCheckedRef.current = true;
    if (typeof localStorage === 'undefined') return;
    try {
      const legacy = localStorage.getItem(LEGACY_LOCAL_STORAGE_KEY);
      if (legacy && onLegacyLocalStorageDetected) {
        onLegacyLocalStorageDetected(legacy);
      }
    } catch {
      // localStorage 访问失败（隐私模式等）→ silent
    }
  }, [onLegacyLocalStorageDetected]);

  // ---- 30s 定时器主循环（ref-stable，不被 project 变化重启）----
  useEffect(() => {
    if (!enabled) {
      setStatus('idle');
      writeSeqRef.current += 1;
      lastSnapshotRef.current = null;
      hasDraftOnServerRef.current = false;
      lastFlushedUnloadKeyRef.current = null;
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
      return;
    }
    if (canvasId === null) {
      setStatus('idle');
      return;
    }

    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      if (inflightRef.current) return;
      if (Date.now() < moduleScopedPauseUntilRef.current) return; // 主版本保存中暂停

      const cur = projectRef.current;
      const cid = canvasIdRef.current;
      const bv = baseVersionRef.current;
      if (cur === null || cid === null || bv === null) return;

      const snapshot = canonicalizeProject(cur);
      const currentFlushKey = `${cid}:${bv}:${snapshot}`;
      const resetPending =
        lastSeenResetVersionRef.current !== moduleScopedSnapshotResetVersion.current;

      // 外审 R1 + 二审 Claude R2 / Codex R2-R3：共用 dirty / resetPending / 阻塞 / 卸载在途去重判定
      const tickDecision = evaluateTickSync({
        dirty: dirtyRef.current,
        hasDraftOnServer: hasDraftOnServerRef.current,
        snapshot,
        lastSnapshot: lastSnapshotRef.current,
        resetPending,
        blockedSnapshot: blockedSnapshotRef.current,
        blockedReason: blockedReasonRef.current,
        activeFlushKey: lastFlushedUnloadKeyRef.current,
        currentFlushKey,
      });

      if (tickDecision.action === 'rebaseline') {
        if (tickDecision.consumeReset) {
          lastSeenResetVersionRef.current = moduleScopedSnapshotResetVersion.current;
        }
        writeSeqRef.current += 1;
        lastSnapshotRef.current = tickDecision.snapshot;
        hasDraftOnServerRef.current = false;
        lastFlushedUnloadKeyRef.current = null;
        blockedSnapshotRef.current = null;
        blockedReasonRef.current = null;
        setStatus('no_changes');
        return;
      }

      if (tickDecision.action === 'blocked') {
        return; // 状态已是 too_large/quota；data 没变就不刷
      }

      if (tickDecision.action === 'no_changes') {
        setStatus((prev) => (prev === 'saved' || prev === 'no_changes' ? prev : 'no_changes'));
        return;
      }

      if (tickDecision.consumeReset) {
        lastSeenResetVersionRef.current = moduleScopedSnapshotResetVersion.current;
        lastSnapshotRef.current = null;
        hasDraftOnServerRef.current = false;
      }

      // snapshot 变化或 reset 消费 → 清旧阻塞与卸载去重键，签发新写序号
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
      lastFlushedUnloadKeyRef.current = null;
      const capturedResetVersion = moduleScopedSnapshotResetVersion.current;
      const capturedSeq = ++writeSeqRef.current;

      inflightRef.current = true;
      setStatus('saving');
      try {
        await putDraft(cid, snapshot, bv);
        const contextStillCurrent = canCommitDraftWrite({
          cancelled,
          paused: Date.now() < moduleScopedPauseUntilRef.current,
          capturedSeq,
          currentSeq: writeSeqRef.current,
          capturedCanvasId: cid,
          currentCanvasId: canvasIdRef.current,
          capturedBaseVersion: bv,
          currentBaseVersion: baseVersionRef.current,
          capturedResetVersion,
          currentResetVersion: moduleScopedSnapshotResetVersion.current,
        });
        if (!contextStillCurrent) {
          // 仅当仍是当前序号/上下文、只是中途被 pauseDraftAutosave 暂停时回退 failed；
          // 其余过期回包（切画布/主版本已保存/已有更新请求）静默丢弃，不得改写基线或状态
          if (
            !cancelled &&
            writeSeqRef.current === capturedSeq &&
            canvasIdRef.current === cid &&
            baseVersionRef.current === bv &&
            moduleScopedSnapshotResetVersion.current === capturedResetVersion &&
            Date.now() < moduleScopedPauseUntilRef.current
          ) {
            setStatus('failed');
          }
          return;
        }
        lastSnapshotRef.current = snapshot;
        hasDraftOnServerRef.current = true;
        lastFlushedUnloadKeyRef.current = null;
        setLastSavedAt(Date.now());
        setStatus('saved');
      } catch (err) {
        const contextStillCurrent = canCommitDraftWrite({
          cancelled,
          paused: Date.now() < moduleScopedPauseUntilRef.current,
          capturedSeq,
          currentSeq: writeSeqRef.current,
          capturedCanvasId: cid,
          currentCanvasId: canvasIdRef.current,
          capturedBaseVersion: bv,
          currentBaseVersion: baseVersionRef.current,
          capturedResetVersion,
          currentResetVersion: moduleScopedSnapshotResetVersion.current,
        });
        if (!contextStillCurrent) {
          if (
            !cancelled &&
            writeSeqRef.current === capturedSeq &&
            canvasIdRef.current === cid &&
            baseVersionRef.current === bv &&
            moduleScopedSnapshotResetVersion.current === capturedResetVersion &&
            Date.now() < moduleScopedPauseUntilRef.current
          ) {
            setStatus('failed');
          }
          return;
        }
        const apiErr = err as ApiError;
        if (apiErr?.status === 413) {
          blockedSnapshotRef.current = snapshot;
          blockedReasonRef.current = 'too_large';
          setStatus('too_large');
        } else if (apiErr?.status === 429) {
          blockedSnapshotRef.current = snapshot;
          blockedReasonRef.current = 'quota';
          setStatus('quota');
        } else {
          setStatus('failed');
        }
        console.warn('[draft autosave] put failed', apiErr);
      } finally {
        inflightRef.current = false;
      }
    };

    const timer = setInterval(tick, DRAFT_AUTOSAVE_INTERVAL_MS);

    // ---- 卸载兜底（codex P4 二/三审 #4 + #3-b + 债务 #44 + 双外审 R1–R3）----
    const flushOnUnload = () => {
      const cur = projectRef.current;
      const cid = canvasIdRef.current;
      const bv = baseVersionRef.current;
      const snapshot = cur !== null ? canonicalizeProject(cur) : '';
      const bytes = cur !== null ? new Blob([snapshot]).size : 0;
      const resetPending =
        lastSeenResetVersionRef.current !== moduleScopedSnapshotResetVersion.current;

      const decision = evaluateUnloadFlush({
        paused: Date.now() < moduleScopedPauseUntilRef.current,
        inflight: inflightRef.current,
        hasProject: cur !== null,
        canvasId: cid,
        baseVersion: bv,
        dirty: dirtyRef.current,
        hasDraftOnServer: hasDraftOnServerRef.current,
        snapshot,
        lastSnapshot: lastSnapshotRef.current,
        resetPending,
        blockedSnapshot: blockedSnapshotRef.current,
        blockedReason: blockedReasonRef.current,
        lastFlushedKey: lastFlushedUnloadKeyRef.current,
        bytes,
        maxBytes: KEEPALIVE_PAYLOAD_MAX_BYTES,
      });

      if (decision.action === 'skip') return;
      if (decision.action === 'rebaseline') {
        if (decision.consumeReset) {
          lastSeenResetVersionRef.current = moduleScopedSnapshotResetVersion.current;
        }
        writeSeqRef.current += 1;
        lastSnapshotRef.current = decision.snapshot;
        hasDraftOnServerRef.current = false;
        lastFlushedUnloadKeyRef.current = null;
        blockedSnapshotRef.current = null;
        blockedReasonRef.current = null;
        return;
      }
      if (decision.action === 'too_large') {
        // 大草稿 keepalive 不可靠 → 跳过 + 顶栏 UI 反馈（codex P4 三审 medium 12）
        // status='failed' 让"草稿保存失败（重试中）"提示用户，下次正常 30s tick 仍会尝试
        setStatus('failed');
        console.warn(
          '[draft autosave] payload too large for keepalive flush, skipping',
          { bytes, threshold: KEEPALIVE_PAYLOAD_MAX_BYTES },
        );
        return;
      }

      if (decision.consumeReset) {
        lastSeenResetVersionRef.current = moduleScopedSnapshotResetVersion.current;
        lastSnapshotRef.current = null;
        hasDraftOnServerRef.current = false;
      }
      blockedSnapshotRef.current = null;
      blockedReasonRef.current = null;
      const capturedResetVersion = moduleScopedSnapshotResetVersion.current;
      const capturedSeq = ++writeSeqRef.current;
      lastFlushedUnloadKeyRef.current = decision.flushKey;
      void putDraft(cid!, snapshot, bv!, { keepalive: true })
        .then(() => {
          // 双外审 Codex R1/R2 + 一审 R4：仅当序号与上下文仍完全匹配时更新基线，
          // 防止乱序回包（旧请求 A 晚于新请求 B 返回）覆盖较新基线
          if (
            canCommitDraftWrite({
              cancelled,
              paused: Date.now() < moduleScopedPauseUntilRef.current,
              capturedSeq,
              currentSeq: writeSeqRef.current,
              capturedCanvasId: cid!,
              currentCanvasId: canvasIdRef.current,
              capturedBaseVersion: bv!,
              currentBaseVersion: baseVersionRef.current,
              capturedResetVersion,
              currentResetVersion: moduleScopedSnapshotResetVersion.current,
            })
          ) {
            lastSnapshotRef.current = snapshot;
            hasDraftOnServerRef.current = true;
            if (lastFlushedUnloadKeyRef.current === decision.flushKey) {
              lastFlushedUnloadKeyRef.current = null;
            }
          }
        })
        .catch((err) => {
          // 外审 R2：卸载兜底失败时仅清掉本次对应的去重键，避免下次离页被静默跳过
          if (lastFlushedUnloadKeyRef.current === decision.flushKey) {
            lastFlushedUnloadKeyRef.current = null;
          }
          if (
            canCommitDraftWrite({
              cancelled,
              paused: Date.now() < moduleScopedPauseUntilRef.current,
              capturedSeq,
              currentSeq: writeSeqRef.current,
              capturedCanvasId: cid!,
              currentCanvasId: canvasIdRef.current,
              capturedBaseVersion: bv!,
              currentBaseVersion: baseVersionRef.current,
              capturedResetVersion,
              currentResetVersion: moduleScopedSnapshotResetVersion.current,
            })
          ) {
            const apiErr = err as ApiError;
            if (apiErr?.status === 413) {
              blockedSnapshotRef.current = snapshot;
              blockedReasonRef.current = 'too_large';
              setStatus('too_large');
            } else if (apiErr?.status === 429) {
              blockedSnapshotRef.current = snapshot;
              blockedReasonRef.current = 'quota';
              setStatus('quota');
            }
          }
        });
    };

    const onVisibility = () => {
      if (document.hidden) flushOnUnload();
    };
    const onPagehide = () => flushOnUnload();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPagehide);

    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPagehide);
    };
    // 关键：不依赖 project / baseVersion；只在 enabled / canvasId 变化时重启
  }, [enabled, canvasId]);

  return { status, lastSavedAt };
}
