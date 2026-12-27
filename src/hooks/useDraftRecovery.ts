// useDraftRecovery（阶段 4 P4E，方案 §4.6 + 判断点 2/3 + 十五审 Codex R1–R3 + Claude R1–R3）
//
// 职责：
// 1. 每次进入或切换画布时开启独立会话（beginDraftCanvasSession），首次探测、自动保存补探测与条件放弃共享
//    draftWriteFence 的操作代数（recoveryOpGen），任何放弃启动/冲突复查/用户决策均推进代数使更早探测失效；
// 2. 用显式七态状态机（idle / probing / confirmed_none / has_draft / discarding / resolved / error）严格门控恢复流程：
//    - 仅当服务端明确返回 404 no_draft（含合法非负整数 revision）或条件放弃确认成功后进入 confirmed_none，
//      才允许展示/操作本地 legacyDraft；
//    - handleKeep（稍后再说/保留服务端草稿）：绝不写入 knownRevision，记录 kept 决策并进入 resolved，
//      无论当前画布是否 dirty 均禁止自动草稿/离页覆盖原服务端草稿（十五审 Codex R1）；
//    - handleDiscard：按写戳键绑定 discardInFlight 并在 finally 精确清理自身，避免残留（十五审 Claude R3）；
// 3. presentServerDraft 与 confirmServerNoDraft 均校验共享操作代数与会话有效性，由恢复状态机统一决定是否接受补探测结果；
//    当他页写入更高修订号的新草稿（revision > lastResolvedRevision）时允许再次弹窗交由用户处理（十五审 Claude R1）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteDraft as apiDeleteDraft,
  getDraft as apiGetDraft,
  isExplicitNoDraftError,
  type DraftPayload,
} from '../api/canvases';
import {
  advanceDraftRecoveryOpGen,
  beginDraftCanvasSession,
  beginDraftDiscardInFlight,
  clearAdoptedDraftRevision,
  clearDraftCanvasSession,
  clearDraftDiscardInFlightForCanvas,
  endDraftDiscardInFlight,
  getDraftClientId,
  getDraftRecoveryOpGen,
  isDraftCanvasSessionActive,
  isDraftDiscardInFlight,
  nextDraftWriteStamp,
  recordDraftRecoveryDecision,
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
  | 'resolved'
  | 'error';

interface PendingServerDraft {
  canvasId: number;
  project: MultiCanvasProject | null;
  corrupt: boolean;
  revision: number;
  baseVersion: number;
  fallbackCurrentVersion: number;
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
  /** 十五审 Codex R2 + Claude R1：自动保存补探测命中 200 时交由恢复状态机统一按会话与共享操作代数校验 */
  presentServerDraft: (draft: DraftPayload, expectedClientId: string, expectedOpGen: number) => boolean;
  /** 十五审 Codex R2：自动保存补探测明确收到 404 no_draft 时由恢复状态机统一决定是否接受并授权修订号 */
  confirmServerNoDraft: (
    canvasId: number,
    revision: number,
    expectedClientId: string,
    expectedOpGen: number,
  ) => boolean;
}

function parseServerDraftToPending(
  canvasId: number,
  fallbackCurrentVersion: number,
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
        fallbackCurrentVersion,
        savedAt: draft.savedAt,
      };
    }
    return {
      canvasId,
      project: parsed,
      corrupt: false,
      revision: rev,
      baseVersion: draft.baseVersion,
      fallbackCurrentVersion,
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
      fallbackCurrentVersion,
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
  const [probeState, setProbeState] = useState<ServerDraftProbeState>('idle');

  const activeCanvasIdRef = useRef<number | null>(canvasId);
  const currentVersionRef = useRef<number | null>(currentVersion);
  const probeStateRef = useRef<ServerDraftProbeState>(probeState);
  // 记录上次用户在该画布完成恢复/保留决策时的草稿修订号：同修订号不再重复骚扰，他页写入更高修订号时允许再次弹出
  const lastResolvedRevisionRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    activeCanvasIdRef.current = canvasId;
  }, [canvasId]);

  useEffect(() => {
    currentVersionRef.current = currentVersion;
  }, [currentVersion]);

  useEffect(() => {
    probeStateRef.current = probeState;
  }, [probeState]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ---- 画布会话隔离：进入/切离画布或启用态变化时刷新 clientId、共享操作代数并清除旧缓存 ----
  useEffect(() => {
    setServerDraft(null);
    lastResolvedRevisionRef.current = null;
    if (!enabled) {
      setProbeState('idle');
      return;
    }
    if (canvasId === null) {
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

  // 用布尔 isVersionReady 触发首次探测，避免主版本保存使 currentVersion 递增（如 v1→v2）时重复 GET 竞态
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
    const targetCid = canvasId;
    const targetVer = currentVersionRef.current ?? 0;
    const sessionClientId = getDraftClientId(targetCid);
    // 十五审 Claude R3：新一轮探测开始时作废任何旧放弃标记并推进共享操作代数
    clearDraftDiscardInFlightForCanvas(targetCid);
    const myOpGen = advanceDraftRecoveryOpGen(targetCid);
    setProbeState('probing');

    apiGetDraft(targetCid)
      .then((draft) => {
        if (
          cancelled ||
          getDraftRecoveryOpGen(targetCid) !== myOpGen ||
          !isDraftCanvasSessionActive(targetCid, sessionClientId)
        ) {
          return;
        }
        const pending = parseServerDraftToPending(targetCid, targetVer, draft);
        setServerDraft(pending);
        setProbeState('has_draft');
      })
      .catch((err) => {
        if (
          cancelled ||
          getDraftRecoveryOpGen(targetCid) !== myOpGen ||
          !isDraftCanvasSessionActive(targetCid, sessionClientId)
        ) {
          return;
        }
        setServerDraft(null);
        if (isExplicitNoDraftError(err)) {
          setKnownDraftRevision(targetCid, err.revision);
          setProbeState('confirmed_none');
        } else {
          setProbeState('error');
          console.warn('[draft recovery] GET draft failed', err);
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

  // ---- 自动保存补探测命中 200 时交回恢复弹窗（十五审 Codex R2 + Claude R1）----
  const presentServerDraft = useCallback(
    (draft: DraftPayload, expectedClientId: string, expectedOpGen: number): boolean => {
      const cid = activeCanvasIdRef.current;
      if (
        !mountedRef.current ||
        cid === null ||
        draft.canvasId !== cid ||
        !isDraftCanvasSessionActive(cid, expectedClientId) ||
        isDraftDiscardInFlight(cid) ||
        getDraftRecoveryOpGen(cid) !== expectedOpGen ||
        probeStateRef.current === 'discarding' ||
        probeStateRef.current === 'has_draft'
      ) {
        return false;
      }
      const incomingRev = typeof draft.revision === 'number' ? draft.revision : 0;
      // 若当前处于 resolved（用户已保留或已恢复旧版草稿），仅当服务端出现更高修订号的新草稿时才再次弹窗（十五审 Claude R1）
      if (
        probeStateRef.current === 'resolved' &&
        lastResolvedRevisionRef.current !== null &&
        incomingRev <= lastResolvedRevisionRef.current
      ) {
        return false;
      }
      advanceDraftRecoveryOpGen(cid);
      const ver = currentVersionRef.current ?? draft.baseVersion;
      const pending = parseServerDraftToPending(cid, ver, draft);
      setServerDraft(pending);
      setProbeState('has_draft');
      return true;
    },
    [],
  );

  // ---- 自动保存补探测明确收到 404 no_draft 时由恢复状态机统一裁定是否接受（十五审 Codex R2）----
  const confirmServerNoDraft = useCallback(
    (
      targetCid: number,
      revision: number,
      expectedClientId: string,
      expectedOpGen: number,
    ): boolean => {
      if (
        !mountedRef.current ||
        activeCanvasIdRef.current !== targetCid ||
        !isDraftCanvasSessionActive(targetCid, expectedClientId) ||
        isDraftDiscardInFlight(targetCid) ||
        getDraftRecoveryOpGen(targetCid) !== expectedOpGen
      ) {
        return false;
      }
      if (
        probeStateRef.current !== 'error' &&
        probeStateRef.current !== 'probing' &&
        probeStateRef.current !== 'confirmed_none' &&
        probeStateRef.current !== 'resolved'
      ) {
        return false;
      }
      advanceDraftRecoveryOpGen(targetCid);
      setKnownDraftRevision(targetCid, revision);
      setServerDraft(null);
      setProbeState('confirmed_none');
      return true;
    },
    [],
  );

  const activeServerDraft = useMemo(
    () => (serverDraft && canvasId !== null && serverDraft.canvasId === canvasId ? serverDraft : null),
    [serverDraft, canvasId],
  );

  const recoveryInfo = useMemo<DraftRecoveryInfo | null>(() => {
    if (activeServerDraft && probeState === 'has_draft') {
      return {
        baseVersion: activeServerDraft.baseVersion,
        currentVersion: currentVersion ?? activeServerDraft.fallbackCurrentVersion,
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
      advanceDraftRecoveryOpGen(serverDraft.canvasId);
      lastResolvedRevisionRef.current = serverDraft.revision;
      setAdoptedDraftRevision(serverDraft.canvasId, serverDraft.revision);
      onRestore(serverDraft.project);
      setServerDraft(null);
      setProbeState('resolved');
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
      const capturedVer = currentVersionRef.current ?? serverDraft.fallbackCurrentVersion;
      const discardStamp = nextDraftWriteStamp(capturedCid);
      const stampKey = `${discardStamp.clientId}:${discardStamp.clientSeq}`;
      // 十五审 Codex R2 + Claude R3：推进共享操作代数（废弃任何更早在途探测），并按写戳键绑定 discardInFlight
      const capturedOpGen = advanceDraftRecoveryOpGen(capturedCid);
      beginDraftDiscardInFlight(capturedCid, stampKey);
      setProbeState('discarding');
      setServerDraft(null);
      void apiDeleteDraft(capturedCid, discardStamp, { expectedRevision: capturedRev })
        .then((res) => {
          if (
            !mountedRef.current ||
            activeCanvasIdRef.current !== capturedCid ||
            getDraftRecoveryOpGen(capturedCid) !== capturedOpGen ||
            !isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
          ) {
            return;
          }
          if (res.deleted) {
            advanceDraftRecoveryOpGen(capturedCid);
            if (typeof res.revision === 'number') {
              setKnownDraftRevision(capturedCid, res.revision);
            }
            clearAdoptedDraftRevision(capturedCid);
            recordDraftRecoveryDecision(capturedCid, 'discarded');
            setServerDraft(null);
            setProbeState('confirmed_none');
          } else if (res.staleIgnored) {
            return apiGetDraft(capturedCid)
              .then((fresh) => {
                if (
                  !mountedRef.current ||
                  activeCanvasIdRef.current !== capturedCid ||
                  getDraftRecoveryOpGen(capturedCid) !== capturedOpGen ||
                  !isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
                ) {
                  return;
                }
                // 十五审 Codex R2：复查切回最新草稿时同步推进共享操作代数，废弃任何早于本次复查的迟到补探测
                advanceDraftRecoveryOpGen(capturedCid);
                const nextPending = parseServerDraftToPending(
                  capturedCid,
                  currentVersionRef.current ?? capturedVer,
                  fresh,
                );
                setServerDraft(nextPending);
                setProbeState('has_draft');
              })
              .catch((getErr) => {
                if (
                  !mountedRef.current ||
                  activeCanvasIdRef.current !== capturedCid ||
                  getDraftRecoveryOpGen(capturedCid) !== capturedOpGen ||
                  !isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
                ) {
                  return;
                }
                if (isExplicitNoDraftError(getErr)) {
                  advanceDraftRecoveryOpGen(capturedCid);
                  setKnownDraftRevision(capturedCid, getErr.revision);
                  clearAdoptedDraftRevision(capturedCid);
                  recordDraftRecoveryDecision(capturedCid, 'discarded');
                  setServerDraft(null);
                  setProbeState('confirmed_none');
                } else {
                  advanceDraftRecoveryOpGen(capturedCid);
                  setServerDraft(previousDraft);
                  setProbeState('has_draft');
                }
              });
          } else {
            advanceDraftRecoveryOpGen(capturedCid);
            setServerDraft(previousDraft);
            setProbeState('has_draft');
          }
        })
        .catch((err) => {
          console.warn('[draft recovery] DELETE draft failed', err);
          if (
            mountedRef.current &&
            activeCanvasIdRef.current === capturedCid &&
            getDraftRecoveryOpGen(capturedCid) === capturedOpGen &&
            isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
          ) {
            advanceDraftRecoveryOpGen(capturedCid);
            setServerDraft(previousDraft);
            setProbeState('has_draft');
          }
        })
        .finally(() => {
          // 十五审 Claude R3：无论早退还是正常结束，均精确清理本次请求的 discardInFlight 标记，绝不残留卡死
          endDraftDiscardInFlight(capturedCid, stampKey);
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
      if (canvasId !== null && serverDraft.canvasId === canvasId) {
        // 十五审 Codex R1：用户选择「稍后再说 / 保留服务端草稿」绝不写入 knownRevision，
        // 仅推进共享操作代数并记录 kept 决策，保持自动覆盖暂停以 100% 保护原服务端草稿（无论当前画布是否 dirty）
        advanceDraftRecoveryOpGen(serverDraft.canvasId);
        lastResolvedRevisionRef.current = serverDraft.revision;
        recordDraftRecoveryDecision(serverDraft.canvasId, 'kept');
      }
      setServerDraft(null);
      setProbeState('resolved');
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
    confirmServerNoDraft,
  };
}
