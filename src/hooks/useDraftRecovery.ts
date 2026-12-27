// useDraftRecovery（阶段 4 P4E，方案 §4.6 + 判断点 2/3 + 十二审 Codex R2/R3/R5 + Claude R1/R3/R4）
//
// 职责：
// 1. 每次进入或切换画布时开启独立会话（beginDraftCanvasSession），清除旧会话修订号与 clientId 归属，
//    并先完成服务端 GET /api/canvases/:cid/draft 探测后才放行 legacy localStorage 展示（保证严格服务端优先）；
// 2. 服务端草稿与本地旧草稿队列分槽存储，且服务端待恢复记录强绑定 canvasId 与会话编号，切画布立即清空防串号；
// 3. 服务端草稿若 JSON 解析或结构校验失败，弹出损坏提示并提供「放弃草稿」CAS 清理出口，避免自动保存永久停摆；
// 4. 服务端草稿在用户明确点击恢复/保留/放弃前不提前写入 knownRevision，防止弹窗停留期间被静默覆盖。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteDraft as apiDeleteDraft,
  getDraft as apiGetDraft,
  type ApiError,
} from '../api/canvases';
import {
  beginDraftCanvasSession,
  bumpDraftAdoptionEpoch,
  clearAdoptedDraftRevision,
  clearDraftCanvasSession,
  setAdoptedDraftRevision,
  setKnownDraftRevision,
} from '../api/draftWriteFence';
import type { DraftRecoveryInfo } from '../components/DraftRecoveryDialog';
import type { MultiCanvasProject } from '../types/flow';
import { isMultiCanvasProject } from '../types/flow';

const LEGACY_LOCAL_STORAGE_KEY = 'saved-flow-data';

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
}

export function useDraftRecovery(
  options: UseDraftRecoveryOptions,
): UseDraftRecoveryReturn {
  const { canvasId, currentVersion, enabled, onRestore } = options;
  // 服务端草稿与本地旧草稿分槽存储；服务端探测未完成前不提前展示本地旧草稿（十二审 Codex R3）
  const [serverDraft, setServerDraft] = useState<PendingServerDraft | null>(null);
  const [legacyDraft, setLegacyDraft] = useState<PendingLegacyDraft | null>(null);
  const [serverProbeDone, setServerProbeDone] = useState<boolean>(
    () => !enabled || canvasId === null,
  );
  const activeCanvasIdRef = useRef<number | null>(canvasId);
  const mountedRef = useRef(true);
  const probeGenerationRef = useRef(0);

  useEffect(() => {
    activeCanvasIdRef.current = canvasId;
  }, [canvasId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ---- 画布会话隔离（十二审 Codex R2 + Claude R1）：进入/切离画布或启用态变化时刷新 clientId 并清除旧缓存 ----
  useEffect(() => {
    setServerDraft(null);
    if (!enabled || canvasId === null) {
      setServerProbeDone(true);
      return;
    }
    setServerProbeDone(false);
    beginDraftCanvasSession(canvasId);
    const enteredCid = canvasId;
    return () => {
      clearDraftCanvasSession(enteredCid);
    };
  }, [enabled, canvasId]);

  // ---- 服务端草稿检测（依赖 currentVersion 就绪后发起 GET /draft）----
  useEffect(() => {
    if (!enabled || canvasId === null) {
      setServerDraft(null);
      setServerProbeDone(true);
      return;
    }
    if (currentVersion === null) {
      // 画布元数据仍在加载中：保持探测未完成态，暂缓展示本地旧草稿（十二审 Codex R3）
      setServerDraft(null);
      setServerProbeDone(false);
      return;
    }
    let cancelled = false;
    const myGeneration = ++probeGenerationRef.current;
    const targetCid = canvasId;
    const targetVer = currentVersion;
    setServerProbeDone(false);

    apiGetDraft(targetCid)
      .then((draft) => {
        if (cancelled || probeGenerationRef.current !== myGeneration) return;
        const rev = typeof draft.revision === 'number' ? draft.revision : 0;
        try {
          const parsed = JSON.parse(draft.data);
          if (!isMultiCanvasProject(parsed)) {
            console.warn('[draft recovery] draft.data 不是 MultiCanvasProject；提供损坏草稿清理出口');
            setServerDraft({
              canvasId: targetCid,
              project: null,
              corrupt: true,
              revision: rev,
              baseVersion: draft.baseVersion,
              currentVersion: targetVer,
              savedAt: draft.savedAt,
            });
            return;
          }
          // 不提前调 setKnownDraftRevision，待用户明确点击恢复/保留/放弃后再授权写入
          setServerDraft({
            canvasId: targetCid,
            project: parsed,
            corrupt: false,
            revision: rev,
            baseVersion: draft.baseVersion,
            currentVersion: targetVer,
            savedAt: draft.savedAt,
          });
        } catch (err) {
          console.warn('[draft recovery] draft.data parse 失败；提供损坏草稿清理出口', err);
          setServerDraft({
            canvasId: targetCid,
            project: null,
            corrupt: true,
            revision: rev,
            baseVersion: draft.baseVersion,
            currentVersion: targetVer,
            savedAt: draft.savedAt,
          });
        }
      })
      .catch((err) => {
        if (cancelled || probeGenerationRef.current !== myGeneration) return;
        const apiErr = err as ApiError;
        setServerDraft(null);
        // 404 / no_draft 是正常情况；立即登记服务端权威 revision，允许后续编辑携带 expectedRevision 正常保存
        if (apiErr?.status === 404) {
          setKnownDraftRevision(targetCid, typeof apiErr.revision === 'number' ? apiErr.revision : 0);
        } else {
          console.warn('[draft recovery] GET draft failed', apiErr);
        }
      })
      .finally(() => {
        if (!cancelled && probeGenerationRef.current === myGeneration) {
          setServerProbeDone(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, canvasId, currentVersion]);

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

  // 仅取与当前 canvasId 精确匹配的服务端草稿（十二审 Codex R5 + Claude R4）
  const activeServerDraft = useMemo(
    () => (serverDraft && canvasId !== null && serverDraft.canvasId === canvasId ? serverDraft : null),
    [serverDraft, canvasId],
  );

  // 严格服务端优先：仅当服务端探测已完成且无待处理服务端草稿时，才展示本地旧草稿（十二审 Codex R3）
  const recoveryInfo = useMemo<DraftRecoveryInfo | null>(() => {
    if (activeServerDraft) {
      return {
        baseVersion: activeServerDraft.baseVersion,
        currentVersion: activeServerDraft.currentVersion,
        savedAt: activeServerDraft.savedAt,
        source: 'server',
        ...(activeServerDraft.corrupt ? { corrupt: true } : {}),
      };
    }
    if (serverProbeDone && legacyDraft) {
      return {
        baseVersion: 0,
        currentVersion: currentVersion ?? 0,
        savedAt: 0,
        source: 'legacy_local_storage',
      };
    }
    return null;
  }, [activeServerDraft, serverProbeDone, legacyDraft, currentVersion]);

  const handleRestore = useCallback(() => {
    if (serverDraft) {
      // 上下文失配或损坏草稿：仅清理过期/无效服务端弹窗，绝不落入本地旧草稿分支
      if (canvasId === null || serverDraft.canvasId !== canvasId || serverDraft.corrupt || !serverDraft.project) {
        setServerDraft(null);
        return;
      }
      setAdoptedDraftRevision(serverDraft.canvasId, serverDraft.revision);
      onRestore(serverDraft.project);
      // 不删服务端草稿——保留作"恢复后未提交主版本时再次离开还能再恢复"
      setServerDraft(null);
      return;
    }
    if (serverProbeDone && legacyDraft) {
      onRestore(legacyDraft.project);
      setLegacyDraft(null);
      // legacy 一次性迁移：服务端探测已确认无冲突草稿，实际恢复本地旧草稿后再清理 localStorage
      try { localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY); } catch { /* ignore */ }
    }
  }, [onRestore, serverDraft, serverProbeDone, legacyDraft, canvasId]);

  const handleDiscard = useCallback(() => {
    if (serverDraft) {
      // 十二审 Codex R5：服务端记录存在但上下文已失效时直接终止，禁止落入 legacyDraft 分支误删本地草稿
      if (canvasId === null || serverDraft.canvasId !== canvasId) {
        setServerDraft(null);
        return;
      }
      const capturedCid = serverDraft.canvasId;
      const capturedRev = serverDraft.revision;
      const capturedVer = serverDraft.currentVersion;
      const capturedGen = probeGenerationRef.current;
      setServerDraft(null);
      // 显式放弃携带弹窗所展示草稿的 expectedRevision；
      // 若弹窗停留期间他页更新了草稿，服务端返回 staleIgnored 不误删，前端重新拉取最新草稿让用户重新确认
      void apiDeleteDraft(capturedCid, undefined, { expectedRevision: capturedRev })
        .then((res) => {
          if (!mountedRef.current || activeCanvasIdRef.current !== capturedCid || probeGenerationRef.current !== capturedGen) {
            return;
          }
          if (res.deleted) {
            if (typeof res.revision === 'number') {
              setKnownDraftRevision(capturedCid, res.revision);
            }
            clearAdoptedDraftRevision(capturedCid);
            bumpDraftAdoptionEpoch(capturedCid);
          } else if (res.staleIgnored) {
            void apiGetDraft(capturedCid)
              .then((fresh) => {
                if (!mountedRef.current || activeCanvasIdRef.current !== capturedCid || probeGenerationRef.current !== capturedGen) {
                  return;
                }
                const freshRev = typeof fresh.revision === 'number' ? fresh.revision : 0;
                try {
                  const parsed = JSON.parse(fresh.data);
                  if (!isMultiCanvasProject(parsed)) {
                    setServerDraft({
                      canvasId: capturedCid,
                      project: null,
                      corrupt: true,
                      revision: freshRev,
                      baseVersion: fresh.baseVersion,
                      currentVersion: capturedVer,
                      savedAt: fresh.savedAt,
                    });
                    return;
                  }
                  setServerDraft({
                    canvasId: capturedCid,
                    project: parsed,
                    corrupt: false,
                    revision: freshRev,
                    baseVersion: fresh.baseVersion,
                    currentVersion: capturedVer,
                    savedAt: fresh.savedAt,
                  });
                } catch {
                  setServerDraft({
                    canvasId: capturedCid,
                    project: null,
                    corrupt: true,
                    revision: freshRev,
                    baseVersion: fresh.baseVersion,
                    currentVersion: capturedVer,
                    savedAt: fresh.savedAt,
                  });
                }
              })
              .catch((getErr) => {
                if (!mountedRef.current || activeCanvasIdRef.current !== capturedCid || probeGenerationRef.current !== capturedGen) {
                  return;
                }
                const apiErr = getErr as ApiError;
                if (apiErr?.status === 404 && typeof apiErr.revision === 'number') {
                  setKnownDraftRevision(capturedCid, apiErr.revision);
                  bumpDraftAdoptionEpoch(capturedCid);
                }
              });
          }
        })
        .catch((err) => {
          console.warn('[draft recovery] DELETE draft failed', err);
        });
      return;
    }
    if (serverProbeDone && legacyDraft) {
      try { localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY); } catch { /* ignore */ }
      setLegacyDraft(null);
    }
  }, [serverDraft, serverProbeDone, legacyDraft, canvasId]);

  const handleKeep = useCallback(() => {
    if (serverDraft) {
      if (canvasId !== null && serverDraft.canvasId === canvasId && !serverDraft.corrupt) {
        // 用户已查看服务端草稿并主动选择"稍后再说"：确认已知修订号以允许后续新编辑正常保存，不删除服务端草稿
        setKnownDraftRevision(serverDraft.canvasId, serverDraft.revision);
        bumpDraftAdoptionEpoch(serverDraft.canvasId);
      }
      setServerDraft(null);
      return;
    }
    if (serverProbeDone && legacyDraft) {
      // legacy 留着 → 不清 localStorage，下次重开还会弹
      setLegacyDraft(null);
    }
  }, [serverDraft, serverProbeDone, legacyDraft, canvasId]);

  return { recoveryInfo, handleRestore, handleDiscard, handleKeep, markLegacyDraft };
}
