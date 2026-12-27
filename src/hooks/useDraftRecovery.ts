// useDraftRecovery（阶段 4 P4E，方案 §4.6 + 判断点 2/3 + 十四审 Codex R1–R5 + Claude R1–R3）
//
// 职责：
// 1. 每次进入或切换画布时开启独立会话（beginDraftCanvasSession），所有异步 GET/DELETE 均绑定并校验会话 clientId；
// 2. 用显式七态状态机（idle / probing / confirmed_none / has_draft / discarding / resolved / error）严格门控恢复流程：
//    - 仅当服务端明确返回 404 no_draft（含合法非负整数 revision）或条件放弃确认成功后进入 confirmed_none，
//      才允许展示/操作本地 legacyDraft；
//    - 恢复（handleRestore）或保留（handleKeep）服务端草稿进入 resolved 态，结束本次自动恢复流程，绝不弹出本地旧草稿相互覆盖；
//    - 放弃草稿期间（discarding）置 setDraftDiscardInFlight(cid, true) 阻止自动保存补探测并发重拉旧草稿；
//    - 放弃草稿或复查网络失败时恢复原 serverDraft 保留可重试弹窗出口；
// 3. 暴露 presentServerDraft 与 confirmServerNoDraft，与 useDraftAutosave 补探测共享会话与代数校验；
// 4. recoveryInfo 服务端分支使用实时 currentVersion，避免画布切换或版本推进后过期警告误报/漏报。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteDraft as apiDeleteDraft,
  getDraft as apiGetDraft,
  isExplicitNoDraftError,
  type DraftPayload,
} from '../api/canvases';
import {
  beginDraftCanvasSession,
  clearAdoptedDraftRevision,
  clearDraftCanvasSession,
  getDraftClientId,
  isDraftCanvasSessionActive,
  isDraftDiscardInFlight,
  nextDraftWriteStamp,
  recordDraftRecoveryDecision,
  setAdoptedDraftRevision,
  setDraftDiscardInFlight,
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
  /** 十四审 Codex R3 + Claude R2：自动保存补探测命中服务端已有草稿时交回恢复弹窗（带会话校验） */
  presentServerDraft: (draft: DraftPayload, expectedClientId: string) => void;
  /** 十四审 Codex R3 + Claude R3：自动保存补探测明确收到 404 no_draft 时同步恢复状态 */
  confirmServerNoDraft: (canvasId: number, revision: number, expectedClientId: string) => void;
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
  // 十四审 Codex R1–R3：显式七态状态机；仅 confirmed_none 允许展示/操作 legacyDraft
  const [probeState, setProbeState] = useState<ServerDraftProbeState>('idle');

  const activeCanvasIdRef = useRef<number | null>(canvasId);
  const currentVersionRef = useRef<number | null>(currentVersion);
  const probeStateRef = useRef<ServerDraftProbeState>(probeState);
  const mountedRef = useRef(true);
  const probeGenerationRef = useRef(0);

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

  // ---- 画布会话隔离：进入/切离画布或启用态变化时刷新 clientId 并清除旧缓存 ----
  useEffect(() => {
    setServerDraft(null);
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
    // 十四审 Codex R4：捕获本画布会话 clientId，回包必须校验会话未切换/未换账号
    const sessionClientId = getDraftClientId(targetCid);
    setProbeState('probing');

    apiGetDraft(targetCid)
      .then((draft) => {
        if (
          cancelled ||
          probeGenerationRef.current !== myGeneration ||
          !isDraftCanvasSessionActive(targetCid, sessionClientId)
        ) {
          return;
        }
        const pending = parseServerDraftToPending(targetCid, targetVer, draft);
        // 不提前调 setKnownDraftRevision，待用户明确点击恢复/保留/放弃后再授权写入
        setServerDraft(pending);
        setProbeState('has_draft');
      })
      .catch((err) => {
        if (
          cancelled ||
          probeGenerationRef.current !== myGeneration ||
          !isDraftCanvasSessionActive(targetCid, sessionClientId)
        ) {
          return;
        }
        setServerDraft(null);
        // 十四审 Codex R5：仅严格收到 404 + error==='no_draft' + 合法非负整数 revision 时才确认无草稿；
        // 404 not_found（画布不存在）及其他错误一律置 error，不建立基线也不放行 legacyDraft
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

  // ---- 自动保存补探测命中 200 时交回恢复弹窗（十四审 Codex R3 + Claude R2）----
  const presentServerDraft = useCallback((draft: DraftPayload, expectedClientId: string) => {
    const cid = activeCanvasIdRef.current;
    if (
      !mountedRef.current ||
      cid === null ||
      draft.canvasId !== cid ||
      !isDraftCanvasSessionActive(cid, expectedClientId) ||
      isDraftDiscardInFlight(cid) ||
      probeStateRef.current === 'discarding' ||
      probeStateRef.current === 'resolved'
    ) {
      return;
    }
    // 推进代数，废弃任何更早仍在途的初始 GET 回包
    probeGenerationRef.current += 1;
    const ver = currentVersionRef.current ?? draft.baseVersion;
    const pending = parseServerDraftToPending(cid, ver, draft);
    setServerDraft(pending);
    setProbeState('has_draft');
  }, []);

  // ---- 自动保存补探测明确收到 404 no_draft 时同步收敛恢复状态（十四审 Codex R3 + Claude R3）----
  const confirmServerNoDraft = useCallback(
    (targetCid: number, revision: number, expectedClientId: string) => {
      if (
        !mountedRef.current ||
        activeCanvasIdRef.current !== targetCid ||
        !isDraftCanvasSessionActive(targetCid, expectedClientId) ||
        isDraftDiscardInFlight(targetCid)
      ) {
        return;
      }
      if (probeStateRef.current === 'error' || probeStateRef.current === 'probing') {
        probeGenerationRef.current += 1;
        setKnownDraftRevision(targetCid, revision);
        setServerDraft(null);
        setProbeState('confirmed_none');
      }
    },
    [],
  );

  // 仅取与当前 canvasId 精确匹配的服务端草稿
  const activeServerDraft = useMemo(
    () => (serverDraft && canvasId !== null && serverDraft.canvasId === canvasId ? serverDraft : null),
    [serverDraft, canvasId],
  );

  // 严格服务端优先：
  // - has_draft：展示服务端草稿（使用实时 currentVersion，消除旧版本误报/漏报 —— 十四审 Claude R1）；
  // - confirmed_none（仅明确 404 no_draft 或条件放弃已确认删除）：允许展示本地旧草稿；
  // - resolved（已恢复/已保留服务端草稿）、probing、discarding、error、idle：绝不展示本地旧草稿（十四审 Codex R1/R2）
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
      probeGenerationRef.current += 1;
      setAdoptedDraftRevision(serverDraft.canvasId, serverDraft.revision);
      onRestore(serverDraft.project);
      // 十四审 Codex R1：恢复服务端草稿后进入 resolved 结束本次恢复流程，保留本地旧草稿不连续弹窗覆盖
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
      // 推进代数废弃更早的初始 GET，并标记 discardInFlight 阻止自动保存补探测并发读取旧草稿
      const capturedGen = ++probeGenerationRef.current;
      const discardStamp = nextDraftWriteStamp(capturedCid);
      setDraftDiscardInFlight(capturedCid, true);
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
            setDraftDiscardInFlight(capturedCid, false);
            if (typeof res.revision === 'number') {
              setKnownDraftRevision(capturedCid, res.revision);
            }
            clearAdoptedDraftRevision(capturedCid);
            recordDraftRecoveryDecision(capturedCid, 'discarded');
            setServerDraft(null);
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
                setDraftDiscardInFlight(capturedCid, false);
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
                  probeGenerationRef.current !== capturedGen ||
                  !isDraftCanvasSessionActive(capturedCid, discardStamp.clientId)
                ) {
                  return;
                }
                setDraftDiscardInFlight(capturedCid, false);
                if (isExplicitNoDraftError(getErr)) {
                  setKnownDraftRevision(capturedCid, getErr.revision);
                  clearAdoptedDraftRevision(capturedCid);
                  recordDraftRecoveryDecision(capturedCid, 'discarded');
                  setServerDraft(null);
                  setProbeState('confirmed_none');
                } else {
                  setServerDraft(previousDraft);
                  setProbeState('has_draft');
                }
              });
          } else {
            // 防御性兜底：未知响应形状时恢复弹窗允许重试
            setDraftDiscardInFlight(capturedCid, false);
            setServerDraft(previousDraft);
            setProbeState('has_draft');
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
            setDraftDiscardInFlight(capturedCid, false);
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
      probeGenerationRef.current += 1;
      if (canvasId !== null && serverDraft.canvasId === canvasId && !serverDraft.corrupt) {
        setKnownDraftRevision(serverDraft.canvasId, serverDraft.revision);
        recordDraftRecoveryDecision(serverDraft.canvasId, 'kept');
      }
      // 十四审 Codex R1：保留服务端草稿后进入 resolved 态，不弹出本地旧草稿相互覆盖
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
