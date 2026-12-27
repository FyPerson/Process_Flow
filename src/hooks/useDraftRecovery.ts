// useDraftRecovery（阶段 4 P4E，方案 §4.6 + 判断点 2/3 + 十一审 Codex R4/R6）
//
// 职责：
// 1. 打开服务端画布时 GET /api/canvases/:cid/draft；命中（200）→ 弹恢复弹窗；404 → 记录服务端 revision
// 2. localStorage 一次性迁移检测命中（旧 'saved-flow-data'）→ 独立队列保存，按顺序弹同款弹窗（source=legacy_local_storage）
// 3. 服务端草稿与本地旧草稿队列完全分离：恢复/放弃/保留各自仅操作当前展示的对应来源，绝不互相覆盖或误删 saved-flow-data
// 4. 服务端草稿在用户明确做出恢复/保留/放弃决策前不提前写入 knownRevision，防止弹窗未确认即被后台/离页静默覆盖

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteDraft as apiDeleteDraft,
  getDraft as apiGetDraft,
  type ApiError,
} from '../api/canvases';
import {
  bumpDraftAdoptionEpoch,
  clearAdoptedDraftRevision,
  setAdoptedDraftRevision,
  setKnownDraftRevision,
} from '../api/draftWriteFence';
import type { DraftRecoveryInfo } from '../components/DraftRecoveryDialog';
import type { MultiCanvasProject } from '../types/flow';
import { isMultiCanvasProject } from '../types/flow';

const LEGACY_LOCAL_STORAGE_KEY = 'saved-flow-data';

interface PendingServerDraft {
  project: MultiCanvasProject;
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
  // 十一审 Codex R6：服务端草稿与本地旧草稿分槽存储，按顺序展示，互不覆盖/误删
  const [serverDraft, setServerDraft] = useState<PendingServerDraft | null>(null);
  const [legacyDraft, setLegacyDraft] = useState<PendingLegacyDraft | null>(null);
  const activeCanvasIdRef = useRef<number | null>(canvasId);
  const mountedRef = useRef(true);

  useEffect(() => {
    activeCanvasIdRef.current = canvasId;
  }, [canvasId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ---- 服务端草稿检测 ----
  useEffect(() => {
    if (!enabled || canvasId === null || currentVersion === null) {
      // 切走或禁用时不主动清弹窗——让用户先处理；caller 切 canvas 触发 unmount 自然清
      return;
    }
    let cancelled = false;
    apiGetDraft(canvasId)
      .then((draft) => {
        if (cancelled) return;
        const rev = typeof draft.revision === 'number' ? draft.revision : 0;
        try {
          const parsed = JSON.parse(draft.data);
          if (!isMultiCanvasProject(parsed)) {
            console.warn('[draft recovery] draft.data 不是 MultiCanvasProject；跳过');
            return;
          }
          // 注意：此处不提前调 setKnownDraftRevision，待用户明确点击恢复/保留/放弃后再更新，
          // 防止弹窗停留期间尚未确认就被离页/后台自动保存静默覆盖（十一审 Codex R4）
          setServerDraft({
            project: parsed,
            revision: rev,
            baseVersion: draft.baseVersion,
            currentVersion,
            savedAt: draft.savedAt,
          });
        } catch (err) {
          console.warn('[draft recovery] draft.data parse 失败', err);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const apiErr = err as ApiError;
        // 404 / no_draft 是正常情况；立即登记服务端权威 revision，允许后续编辑携带 expectedRevision 正常保存
        if (apiErr?.status === 404) {
          setKnownDraftRevision(canvasId, typeof apiErr.revision === 'number' ? apiErr.revision : 0);
        } else {
          console.warn('[draft recovery] GET draft failed', apiErr);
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

  // 优先展示服务端草稿；服务端处理完毕后如仍有本地旧草稿则顺序接续展示
  const recoveryInfo = useMemo<DraftRecoveryInfo | null>(() => {
    if (serverDraft) {
      return {
        baseVersion: serverDraft.baseVersion,
        currentVersion: serverDraft.currentVersion,
        savedAt: serverDraft.savedAt,
        source: 'server',
      };
    }
    if (legacyDraft) {
      return {
        baseVersion: 0,
        currentVersion: currentVersion ?? 0,
        savedAt: 0,
        source: 'legacy_local_storage',
      };
    }
    return null;
  }, [serverDraft, legacyDraft, currentVersion]);

  const handleRestore = useCallback(() => {
    if (serverDraft) {
      // 用户确认恢复服务端草稿：登记已接管修订号（并解除 autosave 冲突阻塞），绝不触碰 legacyDraft / localStorage
      if (canvasId !== null) {
        setAdoptedDraftRevision(canvasId, serverDraft.revision);
      }
      onRestore(serverDraft.project);
      // 不删服务端草稿——保留作"恢复后未提交主版本时再次离开还能再恢复"
      // 主版本保存成功后由 useMultiCanvas.save() 自动 DELETE draft
      setServerDraft(null);
      return;
    }
    if (legacyDraft) {
      onRestore(legacyDraft.project);
      setLegacyDraft(null);
      // legacy 一次性迁移：仅在实际恢复该本地旧草稿时清理 localStorage
      try { localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY); } catch { /* ignore */ }
    }
  }, [onRestore, serverDraft, legacyDraft, canvasId]);

  const handleDiscard = useCallback(() => {
    if (serverDraft && canvasId !== null) {
      const capturedCid = canvasId;
      const capturedRev = serverDraft.revision;
      const capturedVer = serverDraft.currentVersion;
      setServerDraft(null);
      // 显式放弃携带弹窗所展示草稿的 expectedRevision；
      // 若弹窗停留期间他页更新了草稿，服务端返回 staleIgnored 不误删，前端重新拉取最新草稿让用户重新确认
      void apiDeleteDraft(capturedCid, undefined, { expectedRevision: capturedRev })
        .then((res) => {
          if (res.deleted) {
            if (typeof res.revision === 'number') {
              setKnownDraftRevision(capturedCid, res.revision);
            }
            clearAdoptedDraftRevision(capturedCid);
            bumpDraftAdoptionEpoch(capturedCid);
          } else if (res.staleIgnored) {
            void apiGetDraft(capturedCid)
              .then((fresh) => {
                const freshRev = typeof fresh.revision === 'number' ? fresh.revision : 0;
                if (!mountedRef.current || activeCanvasIdRef.current !== capturedCid) return;
                try {
                  const parsed = JSON.parse(fresh.data);
                  if (!isMultiCanvasProject(parsed)) return;
                  setServerDraft({
                    project: parsed,
                    revision: freshRev,
                    baseVersion: fresh.baseVersion,
                    currentVersion: capturedVer,
                    savedAt: fresh.savedAt,
                  });
                } catch {
                  // ignore corrupt draft
                }
              })
              .catch((getErr) => {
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
    if (legacyDraft) {
      try { localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY); } catch { /* ignore */ }
      setLegacyDraft(null);
    }
  }, [serverDraft, legacyDraft, canvasId]);

  const handleKeep = useCallback(() => {
    if (serverDraft) {
      // 用户已查看服务端草稿并主动选择"先留着"：确认已知修订号以允许后续有新编辑时正常保存，不删除服务端草稿也不影响 legacyDraft
      if (canvasId !== null) {
        setKnownDraftRevision(canvasId, serverDraft.revision);
        bumpDraftAdoptionEpoch(canvasId);
      }
      setServerDraft(null);
      return;
    }
    if (legacyDraft) {
      // legacy 留着 → 不清 localStorage，下次重开还会弹
      setLegacyDraft(null);
    }
  }, [serverDraft, legacyDraft, canvasId]);

  return { recoveryInfo, handleRestore, handleDiscard, handleKeep, markLegacyDraft };
}
