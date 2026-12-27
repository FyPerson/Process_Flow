// useDraftRecovery（阶段 4 P4E，方案 §4.6 + 判断点 2/3 + 十三审 Codex R2/R3 + Claude R2/R3）
//
// 职责：
// 1. 每次进入或切换画布时开启独立会话（beginDraftCanvasSession），清除旧会话修订号与 clientId 归属；
// 2. 用显式六态状态机（idle / probing / confirmed_none / has_draft / discarding / error）严格门控恢复流程：
//    - 仅当服务端明确返回 404 (no_draft) 或条件放弃确认成功后进入 confirmed_none，才允许展示/操作本地 legacyDraft；
//    - 放弃草稿期间（discarding）及 GET 异常（error）均绝不提前放行 legacyDraft；
//    - 放弃草稿或复查网络失败时恢复原 serverDraft 保留可重试弹窗出口；
// 3. 暴露 presentServerDraft，当 useDraftAutosave 补探测命中 200 时直接交回恢复弹窗，避免无入口永久阻塞；
// 4. 服务端草稿若损坏/结构不兼容，标记 corrupt=true 弹窗提供「放弃草稿」CAS 清理出口。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteDraft as apiDeleteDraft,
  getDraft as apiGetDraft,
  type ApiError,
  type DraftPayload,
} from '../api/canvases';
import {
  beginDraftCanvasSession,
  bumpDraftAdoptionEpoch,
  clearAdoptedDraftRevision,
  clearDraftCanvasSession,
  isDraftCanvasSessionActive,
  nextDraftWriteStamp,
  setAdoptedDraftRevision,
  setKnownDraftRevision,
} from '../api/draftWriteFence';
import type { DraftRecoveryInfo } from '../components/DraftRecoveryDialog';
import type { MultiCanvasProject } from '../types/flow';
import { isMultiCanvasProject } from '../types/flow';

const LEGACY_LOCAL_STORAGE_KEY = 'saved-flow-data';

export type ServerDraftProbeState =
  | 'idle'
  | 'probing'
  | 'confirmed_none'
  | 'has_draft'
  | 'discarding'
  | 'error';

interface PendingServerDraft {
  canvasId: number;
  project: MultiCanvasProject | null;
  corrupt: boolean;
  revision: number;
  baseVersion: number;
  currentVersion: number;
  savedAt: number;
}

interface PendingLegacyDraft {
  project: MultiCanvasProject;
  rawJson: string;
}

export interface UseDraftRecoveryOptions {
  /** 当前服务端画布 id；null 表示本地草稿模式 */
  canvasId: number | null;
  /** 当前主版本 version；用于警告"草稿基于过期版本"*/
  currentVersion: number | null;
  /** 是否启用 */
  enabled: boolean;
  /** 用户点"恢复"时调用：传入解析后的 project；caller 用它替换当前 project */
  onRestore: (project: MultiCanvasProject) => void;
}

export interface UseDraftRecoveryReturn {
  /** 当前显示的恢复信息（null 表示无弹窗）*/
  recoveryInfo: DraftRecoveryInfo | null;
  /** 三个按钮 handler；只在 recoveryInfo 非 null 时调用 */
  handleRestore: () => void;
  handleDiscard: () => void;
  handleKeep: () => void;
  /** 标记本地有 legacy 草稿（来自 useDraftAutosave 检测）*/
  markLegacyDraft: (legacyJson: string) => void;
  /** 十三审 Codex R3 + Claude R3：自动保存补探测命中服务端已有草稿时交回恢复弹窗 */
  presentServerDraft: (draft: DraftPayload) => void;
}

function parseServerDraftToPending(
  canvasId: number,
  currentVersion: number,
  draft: DraftPayload,
): PendingServerDraft {
  const rev = typeof draft.revision === 'number' ? draft.revision : 0;
  try {
    const parsed = JSON.parse(draft.data);
    if (!isMultiCanvasProject(parsed)) {
      console.warn('[draft recovery] draft.data 不是 MultiCanvasProject；提供损坏草稿清理出口');
      return {
        canvasId,
        project: null,
        corrupt: true,
        revision: rev,
        baseVersion: draft.baseVersion,
        currentVersion,
        savedAt: draft.savedAt,
      };
    }
    return {
      canvasId,
      project: parsed,
      corrupt: false,
      revision: rev,
      baseVersion: draft.baseVersion,
      currentVersion,
      savedAt: draft.savedAt,
    };
  } catch (err) {
    console.warn('[draft recovery] draft.data parse 失败；提供损坏草稿清理出口', err);
    return {
      canvasId,
      project: null,
      corrupt: true,
      revision: rev,
      baseVersion: draft.baseVersion,
      currentVersion,
      savedAt: draft.savedAt,
    };
  }
}

export function useDraftRecovery(
  options: UseDraftRecoveryOptions,
): UseDraftRecoveryReturn {
  const { canvasId, currentVersion, enabled, onRestore } = options;
  const [serverDraft, setServerDraft] = useState<PendingServerDraft | null>(null);
  const [legacyDraft, setLegacyDraft] = useState<PendingLegacyDraft | null>(null);
  // 十三审 Codex R2/R3 + Claude R2：显式六态状态机，仅 confirmed_none 允许放行 legacyDraft
  const [probeState, setProbeState] = useState<ServerDraftProbeState>('idle');

  const activeCanvasIdRef = useRef<number | null>(canvasId);
  const currentVersionRef = useRef<number | null>(currentVersion);
  const mountedRef = useRef(true);
  const probeGenerationRef = useRef(0);

  useEffect(() => {
    activeCanvasIdRef.current = canvasId;
  }, [canvasId]);

  useEffect(() => {
    currentVersionRef.current = currentVersion;
  }, [currentVersion]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ---- 画布会话隔离：进入/切离画布或启用态变化时刷新 clientId 并清除旧缓存 ----
  useEffect(() => {
    setServerDraft(null);
    if (!enabled) {
      // 未登录/加载认证态：保持 idle，不提前放行本地旧草稿（十三审 Claude R2）
      setProbeState('idle');
      return;
    }
    if (canvasId === null) {
      // 已登录但无服务端画布（纯本地模式）：明确无服务端草稿
      setProbeState('confirmed_none');
      return;
    }
    setProbeState('probing');
    beginDraftCanvasSession(canvasId);
    const enteredCid = canvasId;
    return () => {
      clearDraftCanvasSession(enteredCid);
    };
  }, [enabled, canvasId]);

  // 用布尔 isVersionReady 触发首次探测，避免主版本保存使 currentVersion 递增（如 v1→v2）时
  // 在同画布上重复触发 GET /draft 与保存后的 DELETE /draft 竞态
  const isVersionReady = currentVersion !== null;

  // ---- 服务端草稿探测 ----
  useEffect(() => {
    if (!enabled) {
      setServerDraft(null);
      setProbeState('idle');
      return;
    }
    if (canvasId === null) {
      setServerDraft(null);
      setProbeState('confirmed_none');
      return;
    }
    if (!isVersionReady) {
      setServerDraft(null);
      setProbeState('probing');
      return;
    }
    let cancelled = false;
    const myGeneration = ++probeGenerationRef.current;
    const targetCid = canvasId;
    const targetVer = currentVersionRef.current ?? 0;
    setProbeState('probing');

    apiGetDraft(targetCid)
      .then((draft) => {
        if (cancelled || probeGenerationRef.current !== myGeneration) return;
        const pending = parseServerDraftToPending(targetCid, targetVer, draft);
        // 不提前调 setKnownDraftRevision，待用户明确点击恢复/保留/放弃后再授权写入
        setServerDraft(pending);
        setProbeState('has_draft');
      })
      .catch((err) => {
        if (cancelled || probeGenerationRef.current !== myGeneration) return;
        const apiErr = err as ApiError;
        setServerDraft(null);
        // 仅明确收到 404 (no_draft) 时才确认无服务端草稿并登记 revision；非 404 错误标记 error，不放行 legacyDraft
        if (apiErr?.status === 404) {
          setKnownDraftRevision(targetCid, typeof apiErr.revision === 'number' ? apiErr.revision : 0);
          setProbeState('confirmed_none');
        } else {
          setProbeState('error');
          console.warn('[draft recovery] GET draft failed', apiErr);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, canvasId, isVersionReady]);

  // ---- legacy localStorage 检测（来自 useDraftAutosave 回调）----
  const markLegacyDraft = useCallback((json: string) => {
    try {
      const parsed = JSON.parse(json);
      if (!isMultiCanvasProject(parsed)) {
        console.warn('[draft recovery] legacy localStorage 不是 MultiCanvasProject；跳过');
        return;
      }
      setLegacyDraft({ project: parsed, rawJson: json });
    } catch (err) {
      console.warn('[draft recovery] legacy localStorage parse 失败', err);
    }
  }, []);

  // ---- 自动保存补探测命中 200 时交回恢复弹窗（十三审 Codex R3 + Claude R3）----
  const presentServerDraft = useCallback((draft: DraftPayload) => {
    const cid = activeCanvasIdRef.current;
    if (!mountedRef.current || cid === null || draft.canvasId !== cid) return;
    const ver = currentVersionRef.current ?? draft.baseVersion;
    const pending = parseServerDraftToPending(cid, ver, draft);
    setServerDraft(pending);
    setProbeState('has_draft');
  }, []);

  // 仅取与当前 canvasId 精确匹配的服务端草稿
  const activeServerDraft = useMemo(
    () => (serverDraft && canvasId !== null && serverDraft.canvasId === canvasId ? serverDraft : null),
    [serverDraft, canvasId],
  );

  // 严格服务端优先：仅当明确处于 confirmed_none（已收到 404 或放弃已由服务端确认删除）且无服务端草稿时，才展示本地旧草稿
  const recoveryInfo = useMemo<DraftRecoveryInfo | null>(() => {
    if (activeServerDraft && probeState === 'has_draft') {
      return {
        baseVersion: activeServerDraft.baseVersion,
        currentVersion: activeServerDraft.currentVersion,
        savedAt: activeServerDraft.savedAt,
        source: 'server',
        ...(activeServerDraft.corrupt ? { corrupt: true } : {}),
      };
    }
    if (probeState === 'confirmed_none' && !activeServerDraft && legacyDraft) {
      return {
        baseVersion: 0,
        currentVersion: currentVersion ?? 0,
        savedAt: 0,
        source: 'legacy_local_storage',
      };
    }
    return null;
  }, [activeServerDraft, probeState, legacyDraft, currentVersion]);

  const handleRestore = useCallback(() => {
    if (serverDraft) {
      if (canvasId === null || serverDraft.canvasId !== canvasId || serverDraft.corrupt || !serverDraft.project) {
        setServerDraft(null);
        return;
      }
      setAdoptedDraftRevision(serverDraft.canvasId, serverDraft.revision);
      onRestore(serverDraft.project);
      // 用户已处理服务端草稿；后续若仍有本地旧草稿且已确认无未决服务端操作，可顺序处理
      setServerDraft(null);
      setProbeState('confirmed_none');
      return;
    }
    if (probeState === 'confirmed_none' && legacyDraft) {
      onRestore(legacyDraft.project);
      setLegacyDraft(null);
      try { localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY); } catch { /* ignore */ }
    }
  }, [onRestore, serverDraft, probeState, legacyDraft, canvasId]);

  const handleDiscard = useCallback(() => {
    if (serverDraft) {
      if (canvasId === null || serverDraft.canvasId !== canvasId) {
        setServerDraft(null);
        return;
      }
      const previousDraft = serverDraft;
      const capturedCid = serverDraft.canvasId;
      const capturedRev = serverDraft.revision;
      const capturedVer = serverDraft.currentVersion;
      const capturedGen = probeGenerationRef.current;
      const discardStamp = nextDraftWriteStamp(capturedCid);
      // 十三审 Codex R2 + Claude R3：进入 discarding 状态封锁 legacyDraft 展示；
      // 仅在服务端确认删除或确认 404 时才切到 confirmed_none；异常失败时恢复原弹窗供重试
      setProbeState('discarding');
      setServerDraft(null);
      void apiDeleteDraft(capturedCid, discardStamp, { expectedRevision: capturedRev })
        .then((res) => {
          if (
            !mountedRef.current ||
            activeCanvasIdRef.current !== capturedCid ||
            probeGenerationRef.current !== capturedGen ||
            !isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
          ) {
            return;
          }
          if (res.deleted) {
            if (typeof res.revision === 'number') {
              setKnownDraftRevision(capturedCid, res.revision);
            }
            clearAdoptedDraftRevision(capturedCid);
            bumpDraftAdoptionEpoch(capturedCid);
            setProbeState('confirmed_none');
          } else if (res.staleIgnored) {
            void apiGetDraft(capturedCid)
              .then((fresh) => {
                if (
                  !mountedRef.current ||
                  activeCanvasIdRef.current !== capturedCid ||
                  probeGenerationRef.current !== capturedGen ||
                  !isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
                ) {
                  return;
                }
                const nextPending = parseServerDraftToPending(capturedCid, capturedVer, fresh);
                setServerDraft(nextPending);
                setProbeState('has_draft');
              })
              .catch((getErr) => {
                if (
                  !mountedRef.current ||
                  activeCanvasIdRef.current !== capturedCid ||
                  probeGenerationRef.current !== capturedGen ||
                  !isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
                ) {
                  return;
                }
                const apiErr = getErr as ApiError;
                if (apiErr?.status === 404) {
                  if (typeof apiErr.revision === 'number') {
                    setKnownDraftRevision(capturedCid, apiErr.revision);
                  }
                  clearAdoptedDraftRevision(capturedCid);
                  bumpDraftAdoptionEpoch(capturedCid);
                  setProbeState('confirmed_none');
                } else {
                  // 重新拉取失败 → 恢复原弹窗允许用户重试放弃，不陷入无入口阻塞
                  setServerDraft(previousDraft);
                  setProbeState('has_draft');
                }
              });
          }
        })
        .catch((err) => {
          console.warn('[draft recovery] DELETE draft failed', err);
          if (
            mountedRef.current &&
            activeCanvasIdRef.current === capturedCid &&
            probeGenerationRef.current === capturedGen &&
            isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
          ) {
            // 十三审 Claude R3 + Codex R2：放弃草稿网络失败时恢复弹窗保留重试出口，不放行 legacyDraft
            setServerDraft(previousDraft);
            setProbeState('has_draft');
          }
        });
      return;
    }
    if (probeState === 'confirmed_none' && legacyDraft) {
      try { localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY); } catch { /* ignore */ }
      setLegacyDraft(null);
    }
  }, [serverDraft, probeState, legacyDraft, canvasId]);

  const handleKeep = useCallback(() => {
    if (serverDraft) {
      if (canvasId !== null && serverDraft.canvasId === canvasId && !serverDraft.corrupt) {
        setKnownDraftRevision(serverDraft.canvasId, serverDraft.revision);
        bumpDraftAdoptionEpoch(serverDraft.canvasId);
      }
      setServerDraft(null);
      setProbeState('confirmed_none');
      return;
    }
    if (probeState === 'confirmed_none' && legacyDraft) {
      setLegacyDraft(null);
    }
  }, [serverDraft, probeState, legacyDraft, canvasId]);

  return {
    recoveryInfo,
    handleRestore,
    handleDiscard,
    handleKeep,
    markLegacyDraft,
    presentServerDraft,
  };
}
