import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'react-router-dom';
import { CanvasSwitcher } from '../../components/CanvasSwitcher';
import { useHeaderSlots } from '../../components/Navigation/HeaderSlotContext';
import { FlowCanvas } from '../../components/FlowCanvas';
import { OtherEditorsBadge } from '../../components/OtherEditorsBadge';
import { SaveStatus } from '../../components/SaveStatus';
import { ConflictResolutionDialog } from '../../components/ConflictResolutionDialog';
import { BaseVersionExpiredDialog } from '../../components/BaseVersionExpiredDialog';
import { PublicEditWarningDialog } from '../../components/PublicEditWarningDialog';
import { useToast } from '../../components/Toast';
import { downloadCanvasFromServer, downloadProjectAsLocal } from '../../utils/canvas-export';
import { exportCanvasAsPng } from '../../utils/export-image';
import { countStorageSystemStatus, getSystemStatusLabel } from '../../utils/systemStatus';
import { importCanvas, putDraft as apiPutDraft } from '../../api/canvases';
import { canonicalizeProject } from '../../hooks/useDraftAutosave';
import type { MergeReport, MergeWarning } from '../../api/canvases.types';
import { Node, Edge } from '@xyflow/react';
import {
  FlowDefinition,
  FlowNodeData,
  MultiCanvasProject,
  SystemStatus,
  createEmptyProject,
} from '../../types/flow';
import { useMultiCanvas } from '../../hooks/useMultiCanvas';
import { usePublicEditAck } from '../../hooks/usePublicEditAck';
import { useHeartbeat } from '../../hooks/useHeartbeat';
import { useDraftAutosave } from '../../hooks/useDraftAutosave';
import { useDraftRecovery } from '../../hooks/useDraftRecovery';
import { DraftRecoveryDialog } from '../../components/DraftRecoveryDialog';
import { useAnnotations, annotationKey } from '../../hooks/useAnnotations';
import { useAuth } from '../../auth/AuthContext';
import { canWriteCanvas } from '../../auth/canWriteCanvas';
import type { ApiError } from '../../api/canvases';
import type { AnnotationsBundle, PendingPanelTabRequest } from '../../components/NodeDetailPanel';
import { renderOrder } from '../../hooks/laneInteractions';
import { storageNodeToFlowNode } from './storageNodeToFlowNode';
import './styles.css';

/** 把导入接口的 ApiError 翻译成对用户可行动的中文文案 */
function formatImportError(err: ApiError): string {
  switch (err.error) {
    case 'invalid_input': {
      const issues = err.issues ?? [];
      if (issues.length === 0) {
        return '导入失败：文件内容格式不符合画布 schema';
      }
      // 列前 5 条 issue，避免 alert 过长
      const lines = issues.slice(0, 5).map((it) => `  · ${it.path}: ${it.message}`);
      const tail = issues.length > 5 ? `\n  ...（还有 ${issues.length - 5} 条问题）` : '';
      return `导入失败：文件内容格式问题\n${lines.join('\n')}${tail}`;
    }
    case 'unauthorized':
      return '导入失败：登录已过期，请重新登录';
    case 'forbidden':
      return '导入失败：没有创建画布的权限';
    case 'network_error':
      return '导入失败：网络连接失败，请检查网络后重试';
    case 'invalid_response':
      return '导入失败：服务器返回异常，请稍后重试';
    default:
      return `导入失败：${err.error}${err.message ? `（${err.message}）` : ''}`;
  }
}

export function BusinessFlowVisualization() {
  const [loading, setLoading] = useState(true);
  const { centerEl, rightEl } = useHeaderSlots();

  // URL ?canvasId=12 → 挂接服务端画布；缺省时回退本地 localStorage（阶段 1 老数据）
  const [searchParams, setSearchParams] = useSearchParams();
  const canvasIdRaw = searchParams.get('canvasId');
  const canvasIdFromUrl = useMemo(() => {
    if (!canvasIdRaw) return null;
    const n = Number(canvasIdRaw);
    return Number.isInteger(n) && n > 0 ? n : null;
  }, [canvasIdRaw]);

  const { user } = useAuth();

  // 公共画布编辑警告 ack 状态 ↔ useMultiCanvas autosave 锁的循环耦合：
  // - useMultiCanvas 需要 autosaveLocked 入参（codex 取舍审 H1：未 ack 公共画布禁 autosave）
  // - usePublicEditAck 需要 useMultiCanvas 返回的 canvasMetaState/project/isProjectLoading
  // 用一个 BFV 局部 state 反向回灌：usePublicEditAck → useEffect → setPublicEditAutosaveLocked
  //   → useMultiCanvas 下一次渲染读到新值 → autosave effect 重跑（锁/解锁生效）
  const [publicEditAutosaveLocked, setPublicEditAutosaveLocked] = useState(false);

  // 使用多画布 Hook
  const {
    project,
    activeSheet,
    activeSheetId,
    setActiveSheet,
    addSheet,
    appendSheet,
    deleteSheet,
    renameSheet,
    duplicateSheet,
    updateSheetData,
    loadProject,
    getProjectData,
    isLoading: isProjectLoading,
    loadRevision,
    missingLaneOwners,
    canvasId,
    serverVersion,
    dirty,
    saving,
    autoSaveDisabled,
    conflict,
    serverError,
    lastSavedAt,
    canvasMetaState,
    save,
    createOnServer,
    discardAndReload,
    clearConflictAndResumeAutosave,
  } = useMultiCanvas({
    canvasId: canvasIdFromUrl,
    storageKey: 'saved-flow-data',
    autosaveLocked: publicEditAutosaveLocked,
  });

  const toast = useToast();

  // Day 4 D-14 + X2：取消按钮关弹窗后用顶栏可重开入口
  // null = 不显示弹窗；true = 显示（基于 conflict state.reason 决定哪个弹窗）
  const [conflictDialogOpen, setConflictDialogOpen] = useState(false);

  // Day 4 D-8 + A2：deferred merge toast session-once 业务级去重
  // 一次 dirty/editing session 只提示一次"延后合并"toast
  // 重置时机：正常 saved/applied/reload/切画布
  const deferredMergeToastShownRef = useRef(false);

  // 阶段 4 P4C：心跳——只在登录 + 服务端画布场景上报
  // 游客 / 本地草稿（canvasIdFromUrl=null）模式不上报，因为没有"在编辑哪张画布"的语义
  const { otherEditors } = useHeartbeat({
    canvasId: canvasIdFromUrl,
    enabled: user !== null && canvasIdFromUrl !== null,
  });

  // 阶段 4 P4E：草稿恢复弹窗（服务端 GET draft + legacy localStorage）
  // 必须先于 useDraftAutosave 声明，因为 onLegacyLocalStorageDetected 需要 markLegacyDraft
  const handleRestoreDraft = useCallback(
    (restored: MultiCanvasProject) => {
      // 直接 loadProject 替换当前内存 project（与"导入"语义一致）
      loadProject(restored);
    },
    [loadProject],
  );
  const {
    recoveryInfo,
    handleRestore,
    handleDiscard,
    handleKeep,
    markLegacyDraft,
    presentServerDraft,
    confirmServerNoDraft,
  } = useDraftRecovery({
    canvasId: canvasIdFromUrl,
    currentVersion: serverVersion,
    enabled: user !== null,
    onRestore: handleRestoreDraft,
  });

  // P3D-2 step 2：单一口径的"画布可写"判定
  // 替代之前散乱的 useAuth().readOnly = (status==='guest')。
  // canWriteCanvas 矩阵覆盖 user + canvasMeta 全部分支（详见 src/auth/canWriteCanvas.ts）：
  // - 游客 → 不可写
  // - 登录 + 本地草稿（canvasMeta=null）→ 可写（保持当前行为兼容）
  // - admin → 全可写（含归档）
  // - 普通用户 + 归档 → 不可写（修正 bug：之前能改但保存 403）
  // - 普通用户 + 公共未归档 → 可写
  // - 普通用户 + 私有未归档 + 是 owner → 可写
  // - 普通用户 + 私有未归档 + 非 owner → 不可写（route canRead 已兜底，前端 fail-closed）
  const baseCanvasWritable = useMemo(
    () => canWriteCanvas(canvasMetaState, user),
    [canvasMetaState, user],
  );

  // 公共画布编辑警告 ack 决议（仅普通用户 + 公共画布触发）
  // codex 取舍审 H1/H2/M1/M3/M5：详见 src/hooks/usePublicEditAck.ts 注释
  const {
    shouldShowDialog: showPublicEditWarning,
    isPublicAndUnacked,
    ackAndContinueEdit,
    setViewOnly: setPublicViewOnly,
    ackedKey: publicEditAckedKey,
  } = usePublicEditAck({
    user,
    canvasMetaState,
    canvasId,
    project,
    isProjectLoading,
  });

  // 把 isPublicAndUnacked 反向回灌到 useMultiCanvas（autosave 锁，H1）
  useEffect(() => {
    setPublicEditAutosaveLocked(isPublicAndUnacked);
  }, [isPublicAndUnacked]);

  // 真正喂给下游的"可写"派生：未 ack 公共画布 → 强制 false，覆盖 canWriteCanvas 结果
  const canvasWritable = baseCanvasWritable && !isPublicAndUnacked;
  // readOnly 保留作为派生量供下游使用，与 P3D-2 之前的 prop 形态兼容
  const readOnly = !canvasWritable;

  // 阶段 4 P4D + 债务 #44 修复：草稿 30s auto-save（仅在画布加载完毕且可写、canvasId 已对齐时启用）
  const { status: draftStatus, lastSavedAt: draftSavedAt } = useDraftAutosave({
    canvasId,
    baseVersion: serverVersion,
    project: project ?? null,
    dirty,
    enabled:
      user !== null &&
      canvasId !== null &&
      canvasId === canvasIdFromUrl &&
      !isProjectLoading &&
      canvasWritable,
    onLegacyLocalStorageDetected: markLegacyDraft,
    onServerDraftDiscovered: presentServerDraft,
    onServerNoDraftConfirmed: confirmServerNoDraft,
  });

  // P3E-2/3：批注数据层（hook 内部按 canvasId/userId/readReady 派生 stable key）
  // readReady 必填（codex 04-二审 medium 3）：caller 在 canvasMetaState.kind === 'server' 时才传 true
  // canvasMetaState.kind === 'loading' 时传 false → enabled=false → hook 不发请求 + 显示禁用文案
  // canvasMetaState.kind === 'local' 时传 false（本地草稿无服务端 canvasId 也走 disabled 路径）
  const annotationsReadReady = canvasMetaState.kind === 'server';
  const annotations = useAnnotations({
    canvasId,
    user,
    readReady: annotationsReadReady,
  });

  // P3E-3 pendingPanelTab：徽章点击 / 其他外部触发 → 选中节点 + 切到批注 tab
  // codex 06-取舍审 high 2：必须含 nodeId 防时序错位（NodeDetailPanel 消费时校验 selectedElement.data.id 匹配）
  // 07-代码审 high 1：徽章点击的"显式选中节点 + 打开面板"由 FlowCanvas 内部实现
  //   （需要 reactFlowInstance + setNodes/setSelectedElement/setShowPanel 闭包，BFV 拿不到）
  //   BFV 只负责 pendingPanelTab state；FlowCanvas 通过 bundle.requestPanelTab(nodeId, tab) 请求切 tab
  const [pendingPanelTab, setPendingPanelTab] = useState<PendingPanelTabRequest | null>(null);

  const requestPanelTab = useCallback((nodeId: string, tab: 'details' | 'annotations') => {
    setPendingPanelTab({ nodeId, tab });
  }, []);

  const onPendingPanelTabConsumed = useCallback(() => {
    setPendingPanelTab(null);
  }, []);

  // 批注 bundle（透传给 FlowCanvas → NodeDetailPanel）
  const annotationsBundle: AnnotationsBundle = useMemo(
    () => ({
      sheetId: activeSheetId ?? null,
      getAnnotationsForNode: (sheetId: string, nodeId: string) =>
        annotations.annotationsByNodeKey.get(annotationKey(sheetId, nodeId)) ?? [],
      // P3E-3 节点 creator id 来源：activeSheet 当前节点的 creator_id（与 useAnnotations.getNodeCreatorId 同款语义）
      // 这里复用前端已 hydrate 的 creator_id，无需额外 API
      getNodeCreatorId: (sheetId: string, nodeId: string) => {
        if (sheetId !== activeSheetId) return undefined;
        const n = activeSheet?.nodes.find((nn) => nn.id === nodeId);
        return n?.creator_id;
      },
      loading: annotations.loading,
      fetchError: annotations.error,
      enabled: annotationsReadReady && canvasId !== null && user !== null,
      isAnnotationPending: annotations.isAnnotationPending,
      onCreateAnnotation: annotations.createAnnotation,
      onResolveAnnotation: annotations.resolveAnnotation,
      onReopenAnnotation: annotations.reopenAnnotation,
      pendingPanelTab,
      onPendingPanelTabConsumed,
      requestPanelTab,
    }),
    [
      activeSheetId,
      activeSheet,
      annotations.annotationsByNodeKey,
      annotations.loading,
      annotations.error,
      annotations.isAnnotationPending,
      annotations.createAnnotation,
      annotations.resolveAnnotation,
      annotations.reopenAnnotation,
      annotationsReadReady,
      canvasId,
      user,
      pendingPanelTab,
      onPendingPanelTabConsumed,
      requestPanelTab,
    ],
  );

  // beforeunload：dirty / saving / conflict 时拦截关闭
  // Day 4 H5 + L2：conflict 期间也必须拦（用户离开页面会丢失草稿/冲突状态）
  useEffect(() => {
    if (!dirty && !saving && !conflict) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // 现代浏览器忽略自定义文本，但 returnValue 仍是触发提示的"开关"
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty, saving, conflict]);

  // Day 4 F-11：合并报告 toast 文案构造（D-7 + D-pre-2）
  // applied 路径："已与 alice 的改动合并：节点 +2 / 边 +1（详情可展开）"
  // deferred 路径（B 方案）："已与对方改动合并，但你的最新编辑会在下次保存合并"
  const buildMergeToastDetail = useCallback((report: MergeReport): string | undefined => {
    const parts: string[] = [];
    const nodeOps = report.nodesAddedCount + report.nodesModifiedCount + report.nodesDeprecatedCount + report.nodesRemovedCount;
    const edgeOps = report.edgesAddedCount + report.edgesModifiedCount + report.edgesRemovedCount;
    if (nodeOps > 0) {
      parts.push(`节点：新增 ${report.nodesAddedCount} / 修改 ${report.nodesModifiedCount} / 废弃 ${report.nodesDeprecatedCount} / 删除 ${report.nodesRemovedCount}`);
    }
    if (edgeOps > 0) {
      parts.push(`连线：新增 ${report.edgesAddedCount} / 修改 ${report.edgesModifiedCount} / 删除 ${report.edgesRemovedCount}`);
    }
    if (report.warnings.length > 0) {
      parts.push(`\n⚠️ 自动丢弃了 ${report.warnings.length} 条悬空边（端点已被对方删除）：`);
      // 列前 5 条 warning（避免 toast 过长）
      const previews = report.warnings.slice(0, 5).map((w: MergeWarning) =>
        `  · ${w.sheetId} / ${w.edgeId}（缺失端点 ${w.missingEndpoint}）`
      );
      parts.push(...previews);
      if (report.warnings.length > 5) {
        parts.push(`  …（还有 ${report.warnings.length - 5} 条）`);
      }
    }
    return parts.length > 0 ? parts.join('\n') : undefined;
  }, []);

  // 保存按钮：已挂接服务端画布
  const handleSave = useCallback(async () => {
    try {
      const result = await save();
      switch (result.status) {
        case 'saved':
          // 顶栏徽标会显示"已保存（刚刚）"
          // 重置 deferred toast 去重 ref（D-8）：成功 saved 后下个 dirty session 重新允许提示
          deferredMergeToastShownRef.current = false;
          break;
        case 'merged': {
          // Day 4 D-pre-2 + D-7 + D-8 + X1：根据 appliedToLocal 区分 toast 文案
          if (result.appliedToLocal) {
            // applied 路径：projectRef 已替换 + serverVersionRef 已推进 + 草稿已删
            const who = result.report.mergedFromUsername ?? '对方';
            toast.show({
              key: 'merge-applied',
              severity: 'success',
              title: `已与 ${who} 的改动合并`,
              detail: buildMergeToastDetail(result.report),
              durationMs: 6000,
            });
            deferredMergeToastShownRef.current = false; // 重置去重
          } else if (!deferredMergeToastShownRef.current) {
            // deferred 路径（B 方案）：server-side state 全不动；session 内只提示一次（D-8 + M3）
            const who = result.report.mergedFromUsername ?? '对方';
            toast.show({
              key: 'merge-deferred',
              severity: 'info',
              title: `已与 ${who} 的改动合并，你的最新编辑会在下次保存合并`,
              detail: buildMergeToastDetail(result.report),
              durationMs: 8000,
            });
            deferredMergeToastShownRef.current = true;
          }
          break;
        }
        case 'conflict': {
          // Day 4 F-11：替换旧 confirm 兜底为 ConflictResolutionDialog（4B 流程）
          // useMultiCanvas 已在 setConflict 把 conflicts 数组写进 hook state；这里只需开弹窗
          setConflictDialogOpen(true);
          break;
        }
        case 'base_version_expired': {
          // Day 4 F-11 + M4：替换旧 alert 为 BaseVersionExpiredDialog
          // useMultiCanvas 已 setConflict reason='base_version_expired'；开弹窗（与 conflict 共用 conflictDialogOpen state）
          setConflictDialogOpen(true);
          break;
        }
        case 'forbidden_remove': {
          // v1.16.2：服务端拒删（公共画布上普通用户的物理删 / 普通用户软删整画布）
          // 弹 Toast 提示 + 重新加载主版本撤销前端"幽灵删除"
          toast.show({
            key: 'forbidden-remove',
            severity: 'warning',
            title: '无法删除',
            detail: result.message,
            durationMs: 8000,
          });
          // 重载主版本，让被"幽灵删除"的节点在前端显示出来
          await discardAndReload();
          break;
        }
        case 'skipped':
          // 已有保存在飞行中（自动保存 timer 撞手动点击）；顶栏正在显示"保存中…"
          break;
        case 'discarded':
          // 用户已切到别的 canvas，旧请求结果丢弃；UI 已经在新 canvas 上
          break;
        default: {
          // exhaustive check：SaveResult 加新分支时 TS 会在这里编译报错，强制 caller 处理
          const _exhaustive: never = result;
          throw new Error(`unhandled save result: ${JSON.stringify(_exhaustive)}`);
        }
      }
    } catch (err) {
      const apiErr = err as ApiError;
      toast.show({
        key: 'save-error',
        severity: 'warning',
        title: `保存失败：${apiErr?.error || apiErr?.message || '未知错误'}`,
        durationMs: 8000,
      });
    }
  }, [save, toast, buildMergeToastDetail, discardAndReload]);

  // Day 4 F-11 + D-1 + H1：「保存草稿并查看最新版本」按钮
  // 主动 PUT draft 成功后再 discardAndReload；PUT 失败不 reload，保留弹窗 + dirty
  const handleSaveDraftAndReload = useCallback(async () => {
    if (canvasId == null || serverVersion == null) {
      throw new Error('no canvas / serverVersion to save draft');
    }
    const current = getProjectData();
    const snapshot = canonicalizeProject(current);
    // PUT draft 用 hook 内当前 serverVersion 作为 baseVersion（与 useDraftAutosave 同口径）
    await apiPutDraft(canvasId, snapshot, serverVersion);
    // PUT 成功 → 关弹窗 + 重载（discardAndReload 不删草稿，让用户重载后从草稿恢复继续）
    setConflictDialogOpen(false);
    await discardAndReload();
    // reload 后重置 deferred toast 去重（D-8 重置时机之一）
    deferredMergeToastShownRef.current = false;
  }, [canvasId, serverVersion, getProjectData, discardAndReload]);

  // Day 4 F-11 + D-2 + H2：「继续编辑草稿」按钮
  // 调 hook 命令式封装清 conflict + 恢复 autosave；不动 server-side state（B 方案不变量）
  const handleContinueEdit = useCallback(() => {
    setConflictDialogOpen(false);
    clearConflictAndResumeAutosave();
  }, [clearConflictAndResumeAutosave]);

  // Day 4 F-11 + D-14 + X2：「取消」按钮
  // 关弹窗保留 conflict state；BFV 顶栏 pendingConflict UI 显示可重开入口
  const handleCancelConflictDialog = useCallback(() => {
    setConflictDialogOpen(false);
    // 不清 conflict / 不恢复 autosave；用户在顶栏点「冲突待处理」可重开
  }, []);

  // Day 4 F-11 + M4 + A1：BaseVersionExpiredDialog「留在草稿」按钮
  // 关弹窗但不恢复 autosave（base_version_expired 无法走合并，必须重载）
  const handleStayInDraft = useCallback(() => {
    setConflictDialogOpen(false);
    // 不清 conflict / 不恢复 autosave（A1：onStayInDraft 不调用 hook 恢复）
    // 用户在顶栏点「冲突待处理」可重开弹窗
  }, []);

  // v1.16.3：节点删除被前端拦下时弹 Toast 解释
  // 触发：公共画布上普通用户尝试删已保存节点（自己加的也算）
  // useFlowHandlers 检测到 wrappedOnNodesChange 过滤掉 remove change 时调此回调
  const handleForbiddenRemove = useCallback(() => {
    toast.show({
      key: 'forbidden-remove-frontend',
      severity: 'warning',
      title: '无法删除',
      detail: '公共画布上的节点只允许管理员物理删除。如不再需要，请在右侧详情面板使用"标记为已废弃"。',
      durationMs: 6000,
    });
  }, [toast]);

  // 另存到服务器（首次创建）—— 成功后用返回的 id 显式写 URL（单向同步）
  const handleSaveAsNew = useCallback(async () => {
    const defaultName = project?.name || '未命名画布';
    const name = window.prompt('给这个画布起个名字：', defaultName);
    if (!name || !name.trim()) return;
    if (!user) {
      window.alert('请先登录后再另存到服务器');
      return;
    }
    // [DEBUG #15] handleSaveAsNew enter
    console.log('[DEBUG#15 handleSaveAsNew] enter', { name: name.trim(), userId: user.id });
    try {
      const result = await createOnServer({
        name: name.trim(),
        visibility: 'private',
        currentUserId: user.id,
      });
      // [DEBUG #15] createOnServer 返回成功
      console.log('[DEBUG#15 handleSaveAsNew] createOnServer returned', { result });
      // discarded=true 说明创建成功但用户已切到别的 canvas（极端竞态）
      // 不要让 URL 飞到这个新建 id，否则会把用户从他正在看的 canvas 拽走
      if (result.discarded) {
        console.warn(`[saveAsNew] created canvas ${result.id} but user has navigated away; skip URL update`);
        return;
      }
      // URL 写在创建回调里，避免之前"hook canvasId 变 → URL 变 → fetch effect 重跑覆盖内存"的循环
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('canvasId', String(result.id));
          return next;
        },
        { replace: true }
      );
    } catch (err) {
      // [DEBUG #15] handleSaveAsNew catch（alert 来源）
      console.error('[DEBUG#15 handleSaveAsNew] catch (alert source)', {
        err,
        errStringified: JSON.stringify(err),
        errType: typeof err,
        errIsError: err instanceof Error,
      });
      const apiErr = err as ApiError;
      window.alert(
        `创建失败：${apiErr?.error || apiErr?.message || '未知错误'}`
      );
    }
  }, [project?.name, createOnServer, setSearchParams, user]);

  // 复制为我的私人画布（公共画布逃生口）—— 与 handleSaveAsNew 的差别：
  // - 当前已挂接服务端公共画布（canvasId != null）
  // - prompt 默认名 = `${当前画布名} - 副本`
  // - codex 取舍审 M4：文案明确告知"未保存改动会一起复制，公共画布不会因此保存"
  // - codex 取舍审 H1：依赖外层 publicEditAutosaveLocked / saveInFlightRef 防 autosave 竞态
  //   （未 ack 公共画布时 autosave 已被锁；已 ack 但用户主动点复制时，createOnServer
  //   的 saveInFlightRef 同步拦截会防止双发）
  const handleSaveAsCopy = useCallback(async () => {
    if (!user) {
      window.alert('请先登录后再复制画布');
      return;
    }
    const defaultName = `${project?.name || '未命名画布'} - 副本`;
    const promptMessage = dirty
      ? '复制为我的私人画布（当前未保存改动会一起复制到副本，公共画布不会因此保存）：'
      : '复制为我的私人画布：';
    const name = window.prompt(promptMessage, defaultName);
    if (!name || !name.trim()) return;
    try {
      const result = await createOnServer({
        name: name.trim(),
        visibility: 'private',
        currentUserId: user.id,
      });
      if (result.discarded) {
        console.warn(`[saveAsCopy] created canvas ${result.id} but user has navigated away; skip URL update`);
        return;
      }
      // 跳到新画布；canvasIdProp 切换会让 useMultiCanvas 重置 dirty/conflict 等旧画布状态
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('canvasId', String(result.id));
          return next;
        },
        { replace: false },
      );
      toast.show({
        key: 'public-edit-copied',
        severity: 'success',
        title: '已复制为私人画布',
        detail: `「${name.trim()}」是你的私人副本，可以放心修改`,
        durationMs: 4000,
      });
    } catch (err) {
      const apiErr = err as ApiError;
      window.alert(
        `复制失败：${apiErr?.error || apiErr?.message || '未知错误'}`
      );
    }
  }, [project?.name, dirty, createOnServer, setSearchParams, user, toast]);

  const handleDiscardAndReload = useCallback(async () => {
    try {
      await discardAndReload();
    } catch (err) {
      const apiErr = err as ApiError;
      window.alert(
        `重载失败：${apiErr?.error || apiErr?.message || '未知错误'}`
      );
    }
  }, [discardAndReload]);

  // 导出服务端版本（GET /api/canvases/:id/export，带 Authorization）
  const handleExportServer = useCallback(async () => {
    if (canvasId == null) return;
    try {
      await downloadCanvasFromServer(canvasId);
    } catch (err) {
      const apiErr = err as ApiError;
      window.alert(
        `导出失败：${apiErr?.error || apiErr?.message || '未知错误'}`
      );
    }
  }, [canvasId]);

  // 导出本地副本（用当前内存 project，不经过服务端）
  // 用途：冲突逃生口（服务端比本地新，要保的就是本地未保存的改动）+ canvasId=null 时的初始数据备份
  const handleExportLocal = useCallback(() => {
    const current = getProjectData();
    if (!current) return;
    downloadProjectAsLocal(current, {
      canvasId,
      // 冲突时打 conflict 标，已挂接服务端但未保存时打 local 标，未挂接画布时打 local
      suffix: conflict ? 'conflict' : 'local',
    });
  }, [getProjectData, canvasId, conflict]);

  // v1.22.0 3C：当前页系统现状统计（无标注时为 null，不展示"导出 PNG（含图例）"项）
  const activeStatusCounts = useMemo(
    () => (activeSheet ? countStorageSystemStatus(activeSheet.nodes) : null),
    [activeSheet],
  );

  // v1.18.5 #38 + v1.22.0 3C：导出当前 React Flow 视图为 PNG（可选右下角叠加系统现状图例）
  // FlowCanvas 通过 onFitViewReady 把 fitView 函数提到这里（仅 mount 时 emit 一次）
  // 截图前先 fitView 让全部节点入框，等 1 帧让 viewport transform 落地后再截
  const fitViewRef = useRef<(() => void) | null>(null);
  const handleFitViewReady = useCallback((fitView: () => void) => {
    fitViewRef.current = fitView;
  }, []);
  const [exportingImage, setExportingImage] = useState(false);
  const runExportImage = useCallback(
    async (withLegend: boolean) => {
      if (exportingImage) return; // 防重复点击
      const canvasName = project?.name || '画布';
      const legendCounts = withLegend ? activeStatusCounts : null;
      setExportingImage(true);
      try {
        await exportCanvasAsPng(canvasName, {
          legendCounts,
          beforeCapture: async () => {
            if (fitViewRef.current) fitViewRef.current();
            // 等 1 帧让 fitView 的 viewport transform 在 DOM 落地
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          },
        });
      } catch (err) {
        window.alert(`导出图片失败：${err instanceof Error ? err.message : '未知错误'}`);
      } finally {
        setExportingImage(false);
      }
    },
    [project?.name, exportingImage, activeStatusCounts],
  );
  const handleExportImage = useCallback(() => runExportImage(false), [runExportImage]);
  const handleExportImageWithLegend = useCallback(() => runExportImage(true), [runExportImage]);

  // S2 R1/R7：结构化生成追加页签（提交点复核最新 canvasWritable）
  const canvasWritableRef = useRef(false);
  canvasWritableRef.current = !readOnly;

  const handleAppendGeneratedSheet = useCallback(
    (sheet: import('../../types/flow').CanvasSheet) => {
      if (!canvasWritableRef.current) {
        return { ok: false, error: '当前画布为只读或尚未确认公共画布编辑，无法追加新页签' };
      }
      const res = appendSheet(sheet);
      if (res.ok) {
        toast.show({
          key: 'structured-flow-append',
          severity: 'info',
          title: `已生成并切换到新页签「${sheet.name}」`,
          durationMs: 3000,
        });
      }
      return res;
    },
    [appendSheet, toast],
  );

  // v1.22.0 3A：批量系统现状标注轻反馈
  const handleBatchSystemStatusFeedback = useCallback(
    (info: {
      status: SystemStatus | undefined;
      updatedCount: number;
      skippedCount: number;
      eligibleCount: number;
    }) => {
      const label = getSystemStatusLabel(info.status);
      if (info.updatedCount === 0) {
        toast.show({
          key: 'batch-system-status',
          severity: 'info',
          title: info.status === undefined ? '所选节点均未标注系统现状' : `所选节点已是「${label}」`,
          durationMs: 2600,
        });
        return;
      }
      const baseTitle =
        info.status === undefined
          ? `已清除 ${info.updatedCount} 个节点的系统现状标注`
          : `已将 ${info.updatedCount} 个节点标注为「${label}」`;
      const title =
        info.skippedCount > 0
          ? `${baseTitle}（跳过 ${info.skippedCount} 个不可标注节点）`
          : baseTitle;
      const detail =
        info.skippedCount > 0
          ? '非业务节点、已废弃节点或他人创建的节点不会被批量修改'
          : undefined;
      toast.show({
        key: 'batch-system-status',
        severity: 'success',
        title,
        detail,
        durationMs: 3200,
      });
    },
    [toast],
  );

  // 导入：用户选 JSON 文件 → 上传到 /api/canvases/import → URL 跳到新 canvasId
  //
  // 关键边界（codex 八审 P2I 必修）：
  // 1) setSearchParams 是 SPA 内部路由变化，**不触发 beforeunload**；
  //    所以 dirty/saving/conflict 时必须**显式 confirm**，否则用户的未保存改动会静默丢
  // 2) 重复点击保护：用 ref 同步拦，避免文件选择器/上传过程中再次进入
  const importInFlightRef = useRef(false);
  const handleImport = useCallback(() => {
    if (importInFlightRef.current) return;

    // 1) 未保存/保存中/冲突保护：跳走前显式 confirm
    if (dirty || saving || conflict) {
      const reason = conflict
        ? '当前画布存在版本冲突未处理'
        : saving
          ? '当前画布正在保存'
          : '当前画布有未保存的改动';
      const ok = window.confirm(
        `${reason}。\n\n导入会跳到新画布，这些改动将丢失（不可撤销）。\n确定继续导入吗？`
      );
      if (!ok) return;
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.style.display = 'none';

    importInFlightRef.current = true;
    const release = () => { importInFlightRef.current = false; };
    // 用户取消文件选择（可能不触发 onchange）也释放锁
    input.oncancel = release;

    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        release();
        return;
      }

      // 客户端先拦文件大小，避免等服务端 413
      const MAX_BYTES = 2 * 1024 * 1024;
      if (file.size > MAX_BYTES) {
        window.alert(
          `文件超过 2MB（实际 ${(file.size / 1024 / 1024).toFixed(2)}MB），无法导入。\n` +
            `如有大画布需求请联系管理员调整服务端 body limit。`
        );
        release();
        return;
      }

      // 读文件 + JSON.parse
      let text: string;
      try {
        text = await file.text();
      } catch {
        window.alert('读取文件失败，请重试');
        release();
        return;
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        window.alert('文件格式错误：不是合法的 JSON');
        release();
        return;
      }

      // 调 API（后端 Zod 会做完整校验，前端不重复跑）
      try {
        const result = await importCanvas({
          name: file.name.replace(/\.json$/i, '').slice(0, 200) || '导入的画布',
          data: data as MultiCanvasProject,
        });
        // 跳到新 canvasId（hook 会自动 reset dirty/conflict 等状态）
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.set('canvasId', String(result.id));
            return next;
          },
          { replace: true }
        );
      } catch (err) {
        const apiErr = err as ApiError;
        window.alert(formatImportError(apiErr));
      } finally {
        release();
      }
    };

    document.body.appendChild(input);
    input.click();
    // 异步移除（让 onchange 有机会触发）
    setTimeout(() => document.body.removeChild(input), 0);
  }, [setSearchParams, dirty, saving, conflict]);

  // 使用 useMemo 直接从 activeSheet 计算节点和边，避免状态更新延迟问题
  const { processedNodes, processedEdges } = useMemo(() => {
    if (!activeSheet) {
      return { processedNodes: [], processedEdges: [] };
    }

    // P3E-3 修法（部署后发现 useNodesState 锁状态问题）：
    // 不再把 unresolved 计数注入 data.__annotationUnresolvedCount —— FlowCanvas 内部
    // useNodesState(initialNodes) 会把首次值锁住，外部 props 重算不响应。
    // 改为 CustomNode/GroupNode 通过 AnnotationBadgeContext 直接读 hook 派生（响应式）。

    // 转换节点
    // S0：逐节点映射抽到 storageNodeToFlowNode.ts（lane / group / text / custom 四路分派，
    // 文本框三字段在所有分支透传；方案 §4.7 / §4.5 第 5 项）
    const flowNodes: Node<FlowNodeData>[] = activeSheet.nodes.map((node) =>
      storageNodeToFlowNode(node, {
        user, canvasWritable, readOnly,
        serverOwnerMissing: canvasId !== null && missingLaneOwners.has(activeSheet.id + '/' + node.id),
      }),
    );

    flowNodes.sort((a, b) => renderOrder(a) - renderOrder(b));

    // P3C 取舍 4 codex 必修 1+2：边的废弃视觉**不在这里构造**。
    // 原因：
    // - FlowCanvas 用 useEdgesState(initialEdges) 仅初始化，之后内部 state 不响应
    //   父组件 props 变化 → 标废弃后 processedEdges 重算无效
    // - 若把 hasDeprecatedEndpoint 写入 edge.data，会被 convertEdgesToStorage 持久化
    // 改为 DraggableEdge 内用 useStore 订阅 nodeLookup 派生（响应式订阅，
    // 节点 data.is_deprecated 变化会触发 selector 重跑 + edge re-render）。
    // 同理 animated 也不能在这里固定（也会被 useEdgesState 锁住），DraggableEdge 内部处理。
    const flowEdges: Edge[] = activeSheet.connectors
      .filter((conn) => {
        const sourceNode = flowNodes.find((n) => n.id === conn.sourceID);
        const targetNode = flowNodes.find((n) => n.id === conn.targetID);
        return sourceNode && targetNode;
      })
      .map((conn) => {
        let markerEnd = undefined;
        let markerStart = undefined;

        if (conn.markerEnd !== undefined && conn.markerEnd !== null) {
          markerEnd = conn.markerEnd;
        }
        if (conn.markerStart !== undefined && conn.markerStart !== null) {
          markerStart = conn.markerStart;
        }

        if (markerEnd === undefined && markerStart === undefined) {
          markerEnd = {
            type: 'arrowclosed' as const,
            color: conn.style?.stroke || '#64748b',
            width: 16,
            height: 16,
          };
        }

        let sourceHandle = conn.sourceHandle;
        if (sourceHandle === 'top') {
          sourceHandle = 'top-source';
        }

        let targetHandle = conn.targetHandle;
        if (targetHandle === 'top') {
          targetHandle = 'top-target';
        }

        return {
          id: conn.id,
          source: conn.sourceID,
          target: conn.targetID,
          sourceHandle: sourceHandle,
          targetHandle: targetHandle,
          label: conn.label,
          type: 'draggable',
          animated: true,
          style: {
            stroke: conn.style?.stroke || '#64748b',
            strokeWidth: conn.style?.strokeWidth || 1,
            strokeDasharray: conn.style?.strokeDasharray,
          },
          labelStyle: conn.labelStyle || {
            fill: '#000000',
            fontSize: 9,
            fontWeight: 300,
            fontFamily: '微软雅黑',
            background: '#E0E0E0',
            padding: '6px 12px',
            borderRadius: '6px',
          },
          labelBgStyle: conn.labelBgStyle || {
            fill: '#E0E0E0',
            fillOpacity: 1,
          },
          labelBgPadding: [8, 12] as [number, number],
          labelBgBorderRadius: 8,
          markerEnd: markerEnd,
          markerStart: markerStart,
          data: {
            ...conn.data,
            notImplemented: conn.notImplemented || false,
            // 注入 readOnly 让 DraggableEdge 自己感知（拖动 offset 时拦截）
            readOnly,
          },
        } as Edge;
      });

    // 四种业务节点均需可标注。传给编辑器的集合也用于保存，不能在这里丢弃子流程和连线。
    return { processedNodes: flowNodes, processedEdges: flowEdges };
  }, [activeSheet, readOnly, user, canvasWritable, missingLaneOwners, canvasId]);

  // 初始加载
  // 默认数据只用于"无 URL canvasId 且 hook 也没拉到本地数据"的场景；
  // 如果 URL 指定了 canvasId（哪怕拉失败），不要静默回退到默认流程把错误掩盖掉
  useEffect(() => {
    const initializeProject = async () => {
      if (isProjectLoading) return;

      if (project) {
        setLoading(false);
        return;
      }

      // canvasId 存在 → fetch 失败也应该让用户看到错误，不能用默认数据糊弄
      if (canvasIdFromUrl != null || serverError) {
        setLoading(false);
        return;
      }

      // P3F-3 偿还债务 #17：登录用户全新空场景 → 加载空草稿 + 空状态引导
      // 仅游客 / 未登录态保留默认 demo 数据加载（首次访问展示用）
      //
      // 鉴权竞态：codex 03 一审 high 1 关注"user === null 是否覆盖鉴权未完成态"。
      // 已确认无竞态：[App.tsx](../../App.tsx) AppShell 在 status === 'loading' 时显示 splash，
      // 仅在 'authenticated' / 'guest' 时才挂载 BFV。所以本 useEffect 跑时 user 已确定：
      //   - status='authenticated' → user 是 UserPublic（非 null）
      //   - status='guest' → user === null
      //   - status='unauthenticated' → 走 LoginPage 路径，BFV 不渲染
      // 因此 user !== null 等价于"已登录用户"，无误判风险。
      if (user !== null) {
        // 系统自动建的空草稿不该标 dirty（codex 03 一审 medium 1）
        loadProject(createEmptyProject(), { markDirty: false });
        setLoading(false);
        return;
      }

      // 游客 / 未登录态：加载默认 demo 流程（演示价值；登录用户看到 demo 会困惑）
      // demo 数据是系统展示，也不该标 dirty
      try {
        const response = await fetch('/data/complete-business-flow.json');
        const flowDef: FlowDefinition = await response.json();
        loadProject(flowDef, { markDirty: false });
      } catch (error) {
        console.error('加载默认数据失败:', error);
        loadProject(createEmptyProject(), { markDirty: false });
      }
      setLoading(false);
    };

    initializeProject();
  }, [isProjectLoading, project, canvasIdFromUrl, serverError, loadProject, user]);

  // 处理画布数据变更（从 FlowCanvas 回调）
  // sheetId 由 FlowCanvas 组件传入，确保数据保存到正确的画布
  // readOnly（游客）下吞掉所有 mutation —— 避免 dirty/autosave/beforeunload 被误触发
  const handleDataChange = useCallback(
    (sheetId: string, nodes: Node<FlowNodeData>[], edges: Edge[]) => {
      if (readOnly) return;
      updateSheetData(sheetId, nodes, edges);
    },
    [readOnly, updateSheetData]
  );

  if (loading || isProjectLoading) {
    return (
      <div className="flow-visualization-loading">
        <div className="loading-spinner">加载中...</div>
      </div>
    );
  }

  // canvasId 指定但拉失败 / 拉到 null：显式错误页，不静默回退到默认流程
  if (canvasIdFromUrl != null && (serverError || !project)) {
    return (
      <div className="flow-visualization-loading">
        {centerEl &&
          createPortal(
            <CanvasSwitcher
              currentCanvasId={canvasIdFromUrl}
              dirty={dirty}
              saving={saving}
            />,
            centerEl,
          )}
        <div className="bfv-error-card">
          <div className="bfv-error-title">画布加载失败</div>
          <div className="bfv-error-desc">
            {serverError?.error === 'not_found'
              ? `画布 #${canvasIdFromUrl} 不存在或已删除`
              : serverError?.error === 'forbidden'
                ? '没有权限查看此画布'
                : `${serverError?.error || '未知错误'}${serverError?.message ? `：${serverError.message}` : ''}`}
          </div>
          <button
            type="button"
            className="bfv-error-btn"
            onClick={() => {
              setSearchParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  next.delete('canvasId');
                  return next;
                },
                { replace: true }
              );
            }}
          >
            返回首页
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="business-flow-visualization">
      {/* P1 + S0 R8：中段与右段画布控件通过 createPortal 投射至单层 52px Navigation 槽位，
          与 BFV 同次 render 同步更新 saveDisabled / dirty / conflict，零滞后 */}
      {centerEl &&
        createPortal(
          <CanvasSwitcher
            currentCanvasId={canvasIdFromUrl}
            dirty={dirty}
            saving={saving}
          />,
          centerEl,
        )}
      {rightEl &&
        createPortal(
          <>
            <OtherEditorsBadge editors={otherEditors} />
            <SaveStatus
              canvasId={canvasId}
              hasProject={!!project}
              dirty={dirty}
              saving={saving}
              autoSaveDisabled={autoSaveDisabled}
              conflict={conflict}
              serverError={serverError}
              lastSavedAt={lastSavedAt}
              readOnly={readOnly}
              draftStatus={draftStatus}
              draftSavedAt={draftSavedAt}
              onSave={handleSave}
              onSaveAsNew={handleSaveAsNew}
              onDiscardAndReload={handleDiscardAndReload}
              onExportServer={handleExportServer}
              onExportLocal={handleExportLocal}
              onExportImage={handleExportImage}
              onExportImageWithLegend={activeStatusCounts ? handleExportImageWithLegend : undefined}
              exportingImage={exportingImage}
              // 主动复制入口（codex 取舍审 L2 候选 A'）：仅普通用户 + 公共画布 + 已挂接服务端时显示
              // 末尾审 L1：archived public 画布也允许复制——归档画布是只读历史，
              // 复制为私人副本作为参考资料是合理逃生口（不补 !archived 条件）
              canSaveAsPrivateCopy={
                user !== null &&
                user.role !== 'admin' &&
                canvasMetaState.kind === 'server' &&
                canvasMetaState.meta.visibility === 'public' &&
                canvasId !== null
              }
              onSaveAsPrivateCopy={handleSaveAsCopy}
              // codex 取舍审 H1 + 末尾审 M2：未 ack 公共画布期间手动 save 按钮也要 disable，
              // 防 autosave 已锁但用户手动点 save 仍写公共画布
              // 末尾审 M2：直接用 isPublicAndUnacked（hook 派生的同步值），不用 useMultiCanvas 返回的
              // autosaveLocked 回显——后者经 BFV state 反向回灌有一帧滞后，可能被极快手动点击命中
              saveDisabled={isPublicAndUnacked}
            />
            {/* Day 4 D-14 + X2 + H3：用户取消冲突弹窗后，顶栏显示重开入口 */}
            {conflict !== null && !conflictDialogOpen && (
              <button
                type="button"
                className="bfv-pending-conflict-btn"
                onClick={() => setConflictDialogOpen(true)}
                title="打开冲突处理弹窗"
              >
                ⚠️ 冲突待处理
              </button>
            )}
          </>,
          rightEl,
        )}
      {recoveryInfo && (
        <DraftRecoveryDialog
          info={recoveryInfo}
          onRestore={handleRestore}
          onDiscard={handleDiscard}
          onKeep={handleKeep}
        />
      )}
      {/* 公共画布编辑警告（普通用户载入未 ack 公共画布时） */}
      {showPublicEditWarning && (
        <PublicEditWarningDialog
          canvasName={project?.name || '未命名公共画布'}
          onCopyToPrivate={handleSaveAsCopy}
          onAckAndContinueEdit={ackAndContinueEdit}
          onViewOnly={setPublicViewOnly}
        />
      )}
      {/* Day 4 F-11：真冲突弹窗（4B 流程） / base_version_expired 独立弹窗
          用 conflict.reason 区分两种语义：'conflict' / 'base_version_expired' */}
      {conflictDialogOpen && conflict !== null && (
        conflict.reason === 'base_version_expired' ? (
          <BaseVersionExpiredDialog
            currentVersion={conflict.currentVersion}
            onSaveDraftAndReload={handleSaveDraftAndReload}
            onStayInDraft={handleStayInDraft}
          />
        ) : (
          <ConflictResolutionDialog
            conflicts={conflict.conflicts}
            currentVersion={conflict.currentVersion}
            onSaveDraftAndReload={handleSaveDraftAndReload}
            onContinueEdit={handleContinueEdit}
            onCancel={handleCancelConflictDialog}
          />
        )
      )}
      <div className="flow-content">
        {/* 空状态引导卡片（P3F-3 偿还债务 #17）—— 仅登录用户在本地草稿且无节点时显示 */}
        {canvasMetaState.kind === 'local' &&
          user !== null &&
          (activeSheet?.nodes.length ?? 0) === 0 && (
            <div className="bfv-empty-guide">
              <div className="bfv-empty-guide-card">
                <h3>👋 你正在本地草稿模式</h3>
                <p>
                  你的修改只保存在本机浏览器，不会被其他人看到。要协作编辑或加批注，请：
                </p>
                <ul>
                  <li>从顶栏 <strong>📁 切换画布</strong> 选择一个已有画布，或</li>
                  <li>
                    在右上角点击 <strong>另存到服务器</strong> 把当前草稿保存到服务端
                  </li>
                </ul>
              </div>
            </div>
          )}
        {activeSheet && activeSheetId && (
          <FlowCanvas
            // 关键：切换画布或 hook 整体替换 project（fetch / discardAndReload / loadProject）
            // 时强制重新挂载，避免 React Flow 内部 useNodesState 缓存旧节点
            // codex 取舍审 M5：拼上 publicEditAckedKey，让 ack 决议变化时 remount FlowCanvas，
            // 避免 useNodesState 内部锁住旧 readOnly 值（acked false→true 后节点仍只读）
            key={`${canvasId ?? 'local'}:${activeSheetId}:${loadRevision}:${publicEditAckedKey}`}
            sheetId={activeSheetId}
            nodes={processedNodes}
            edges={processedEdges}
            onDataChange={handleDataChange}
            getProjectData={getProjectData}
            readOnly={readOnly}
            user={user}
            canvasVisibility={
              canvasMetaState.kind === 'server' ? canvasMetaState.meta.visibility : 'private'
            }
            onForbiddenRemove={handleForbiddenRemove}
            onImport={readOnly ? undefined : handleImport}
            // 多画布标签栏 —— readOnly 时所有 mutation 走 no-op，避免游客误以为能改
            sheets={project?.sheets || []}
            activeSheetId={activeSheetId}
            onSheetChange={setActiveSheet}
            onAddSheet={readOnly ? () => undefined : addSheet}
            onAppendGeneratedSheet={readOnly ? undefined : handleAppendGeneratedSheet}
            onDeleteSheet={readOnly ? () => undefined : deleteSheet}
            onRenameSheet={readOnly ? () => undefined : renameSheet}
            onDuplicateSheet={readOnly ? undefined : duplicateSheet}
            annotationsBundle={annotationsBundle}
            onFitViewReady={handleFitViewReady}
            onBatchSystemStatusFeedback={handleBatchSystemStatusFeedback}
          />
        )}
      </div>
    </div>
  );
}
