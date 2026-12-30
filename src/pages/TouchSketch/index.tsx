// 会议室大屏触控手绘白板页面（/sketch MVP）
// 严格对齐 docs/规划/触控手绘白板/方案_20261229_v0.6.md §3.2–§3.5 & §6 P2

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useBlocker, useNavigate } from 'react-router-dom';
import {
  getCanvas,
  importCanvas,
  listCanvases,
  type CanvasListItem,
} from '../../api/canvases.ts';
import type { MultiCanvasProject } from '../../types/flow.ts';
import { useAuth } from '../../auth/AuthContext.tsx';
import {
  DEFAULT_STROKE_COLOR,
  DEFAULT_STROKE_WIDTH,
  SKETCH_LIMITS,
  SKETCH_ZOOM_MAX,
  SKETCH_ZOOM_MIN,
  SLASH_TIMER_DELAY_MS,
  type PendingSlash,
  type SketchDocument,
  type SketchEdge,
  type SketchNode,
  type SketchNodeType,
  type SketchPoint,
  type SketchStroke,
  type SketchTerminatorSubType,
  type SketchToolMode,
  type SketchViewport,
} from '../../types/sketch.ts';
import { newEdgeId, newNodeId, newStrokeId } from '../../utils/ids.ts';
import {
  clampZoom,
  computeContentBounds,
  computeEdgeGeometry,
  getNodeDiamondPoints,
  roundCoord,
  screenToWorld,
  zoomViewportAroundPoint,
} from '../../utils/sketchGeometry.ts';
import {
  createInitialGestureState,
  reducePointerDown,
  reducePointerEnd,
  reducePointerMove,
  type GestureEffect,
  type SketchGestureState,
} from '../../utils/sketchGestureState.ts';
import {
  applyEraseTargets,
  claimPendingSlashOnDown,
  computeEraseTargets,
  discardPendingSlash,
  flushPendingSlash,
  handlePendingSlashTimeout,
  recognizeMultiStrokeShape,
  recognizeStroke,
} from '../../utils/sketchRecognizer.ts';
import { sketchDocToImportPayload } from '../../utils/sketchToProject.ts';
import { exportSketchToPng } from './exportPng.ts';
import {
  computeDiscussionChangeSummary,
  extractReferenceBackdrop,
  listSheetLanes,
  parseReferenceProjectJson,
  resolveReferenceNodeStyle,
  wrapReferenceLabel,
  type ReferenceFlowBackdrop,
  type ReferenceLane,
} from './referenceFlow.ts';
import {
  countTotalStrokes,
  getBrowserLocalStorage,
  getBrowserSessionStorage,
  isDocumentEmpty,
  readSketchStorage,
  removeSketchOwned,
  SKETCH_STORAGE_KEY,
  SKETCH_TAB_SESSION_KEY,
  writeSketchOwned,
} from './persistence.ts';
import {
  evaluateLeaveAttempt,
  initSketchSession,
  isIdleTimeoutDue,
  reduceSessionEvent,
  resolveTabSessionIdentity,
  shouldRegisterBeforeUnload,
  type LeaveFlushOutcome,
  type SessionEvent,
  type SketchSessionState,
} from './sketchSession.ts';
import './styles.css';

// 同 JS 运行时内内存级标签页标识：复制标签页或 window.open 新窗口恒为 null
let inMemoryTabId: string | null = null;

const MAX_UNDO_HISTORY = 50;
const FEEDBACK_DURATION_MS = 4000;
const AUTOSAVE_DEBOUNCE_MS = 500;
const IDLE_POLL_INTERVAL_MS = 30_000;
const MULTI_STROKE_WINDOW_MS = 6_000;

const PEN_COLORS = [
  { hex: '#1f2937', label: '深墨' },
  { hex: '#0f766e', label: '青绿' },
  { hex: '#2563eb', label: '钴蓝' },
  { hex: '#dc2626', label: '朱红' },
] as const;

const ERASER_PRESETS = [
  { radius: 8, label: '小', dot: 10 },
  { radius: 14, label: '中', dot: 16 },
  { radius: 28, label: '大', dot: 22 },
] as const;
const DEFAULT_ERASER_RADIUS = 14;

const TOOL_MODES: ReadonlyArray<{ id: SketchToolMode; label: string; title: string }> = [
  { id: 'recognize', label: '识别', title: '智能识别（画框、连线、框内手写与画叉删除）' },
  { id: 'freehand', label: '涂鸦', title: '自由涂鸦（保留原始笔迹不识别）' },
  { id: 'erase', label: '橡皮', title: '橡皮擦（局部擦除长线条、错字或节点）' },
  { id: 'select', label: '移动', title: '拖拽移动节点或平移画布' },
];

const BUBBLE_NODE_TYPES: ReadonlyArray<{
  type: SketchNodeType;
  subType?: SketchTerminatorSubType;
  label: string;
}> = [
  { type: 'process', label: '步骤' },
  { type: 'decision', label: '判断' },
  { type: 'terminator', subType: 'start', label: '开始' },
  { type: 'terminator', subType: 'end', label: '结束' },
];

/** 仅包含可撤销图形内容，与 title 及 sessionId / sessionOwnerId / convertedCanvasId 严格分离（R2 + 二审 R7） */
interface SketchCanvasSnapshot {
  nodes: SketchNode[];
  edges: SketchEdge[];
  freeStrokes: SketchStroke[];
}

function captureCanvasSnapshot(doc: SketchDocument): SketchCanvasSnapshot {
  return {
    nodes: doc.nodes,
    edges: doc.edges,
    freeStrokes: doc.freeStrokes,
  };
}

function applyCanvasSnapshot(
  current: SketchDocument,
  snap: SketchCanvasSnapshot,
  nowWall: number,
): SketchDocument {
  return {
    ...current,
    nodes: snap.nodes,
    edges: snap.edges,
    freeStrokes: snap.freeStrokes,
    updatedAt: nowWall,
  };
}

function canAddFreeStroke(doc: Pick<SketchDocument, 'nodes' | 'freeStrokes'>): boolean {
  return (
    doc.freeStrokes.length < SKETCH_LIMITS.maxFreeStrokes &&
    countTotalStrokes(doc) < SKETCH_LIMITS.maxTotalStrokes
  );
}

interface FeedbackBubble {
  opId: number;
  kind: 'recognized_node' | 'deleted';
  nodeId?: string;
  nodeType?: SketchNodeType;
  subType?: SketchTerminatorSubType;
  rawStroke?: SketchStroke;
  rawStrokes?: SketchStroke[];
  originNodeId?: string | null;
  summary: string;
}

function createBlankDocument(sessionId: string, ownerId: number | null): SketchDocument {
  return {
    version: 1,
    sessionId,
    title: '',
    nodes: [],
    edges: [],
    freeStrokes: [],
    sessionOwnerId: ownerId,
    convertedCanvasId: null,
    updatedAt: Date.now(),
  };
}

function defaultNodeLabel(
  nodeType: SketchNodeType,
  subType: SketchTerminatorSubType | undefined,
  existingNodes: readonly SketchNode[],
): string {
  if (nodeType === 'terminator') {
    return subType === 'end' ? '结束' : '开始';
  }
  const sameCount = existingNodes.filter((n) => n.type === nodeType).length + 1;
  return nodeType === 'decision' ? `判断 ${sameCount}` : `步骤 ${sameCount}`;
}

function formatPolylinePoints(points: readonly SketchPoint[]): string {
  return points.map((p) => `${roundCoord(p.x)},${roundCoord(p.y)}`).join(' ');
}

function findTopNodeAtWorld(pt: SketchPoint, nodes: readonly SketchNode[]): SketchNode | null {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (pt.x >= n.x && pt.x <= n.x + n.width && pt.y >= n.y && pt.y <= n.y + n.height) {
      return n;
    }
  }
  return null;
}

function readNavigationMeta(): { navType: string; navEntryName: string | null } {
  try {
    const entries = performance.getEntriesByType?.('navigation');
    const first = entries && entries.length > 0 ? (entries[0] as PerformanceNavigationTiming) : null;
    if (!first) return { navType: 'unknown', navEntryName: null };
    return {
      navType: typeof first.type === 'string' ? first.type : 'unknown',
      navEntryName: typeof first.name === 'string' ? first.name : null,
    };
  } catch {
    return { navType: 'unknown', navEntryName: null };
  }
}

export function TouchSketchPage() {
  const { status: authStatus, user, login, logout } = useAuth();
  const navigate = useNavigate();

  // ---- 启动一次性初始化（严格先读后写；render 期保持纯只读，兼容 React.StrictMode 双渲染） ----
  const bootRef = useRef<{
    session: SketchSessionState;
    doc: SketchDocument;
    nextInMemoryTabId: string;
    shouldPersistTabId: boolean;
  } | null>(null);

  if (!bootRef.current) {
    const sessionStorageObj = getBrowserSessionStorage();
    const localStorageObj = getBrowserLocalStorage();
    const storedTabId = sessionStorageObj?.getItem(SKETCH_TAB_SESSION_KEY) ?? null;
    const { navType, navEntryName } = readNavigationMeta();
    const identity = resolveTabSessionIdentity({
      navType,
      navEntryName,
      storedTabId,
      inMemoryTabId,
    });
    const savedResult = readSketchStorage(localStorageObj);
    const nowWallMs = Date.now();
    const initResult = initSketchSession({
      identity,
      savedResult,
      authStatus,
      authUserId: user?.id ?? null,
      nowWallMs,
    });
    let initialDoc = createBlankDocument(
      initResult.state.tabSessionId,
      authStatus === 'authenticated' && user ? user.id : null,
    );
    for (const ef of initResult.effects) {
      if (ef.type === 'replace_doc') {
        initialDoc = ef.doc;
      }
    }
    bootRef.current = {
      session: initResult.state,
      doc: initialDoc,
      nextInMemoryTabId: identity.nextInMemoryTabId,
      shouldPersistTabId: identity.shouldPersistTabId,
    };
  }

  // 在挂载副作用阶段提交模块级标识与 sessionStorage（杜绝 StrictMode render 双执行污染）
  useEffect(() => {
    const boot = bootRef.current;
    if (!boot) return;
    inMemoryTabId = boot.nextInMemoryTabId;
    if (boot.shouldPersistTabId) {
      try {
        getBrowserSessionStorage()?.setItem(SKETCH_TAB_SESSION_KEY, boot.nextInMemoryTabId);
      } catch {
        // 忽略受限环境 sessionStorage 写入异常
      }
    }
  }, []);

  const [session, setSession] = useState<SketchSessionState>(() => bootRef.current!.session);
  const [doc, setDoc] = useState<SketchDocument>(() => bootRef.current!.doc);
  const [viewport, setViewport] = useState<SketchViewport>({ x: 0, y: 0, zoom: 1 });
  const [toolMode, setToolMode] = useState<SketchToolMode>('recognize');
  const [penColor, setPenColor] = useState<string>(DEFAULT_STROKE_COLOR);
  const [eraserRadius, setEraserRadius] = useState<number>(DEFAULT_ERASER_RADIUS);
  const [eraserSliderOpen, setEraserSliderOpen] = useState<boolean>(false);
  const [toolbarCollapsed, setToolbarCollapsed] = useState<boolean>(false);
  const [spacePanning, setSpacePanning] = useState<boolean>(false);
  const spacePanningRef = useRef<boolean>(false);

  // 讨论底图（只读锁定原流程图 + 泳道吸顶/快跳 + 描红淡化 + 改动位置清单，纯内存不占 localStorage 配额）
  const [referenceBackdrop, setReferenceBackdrop] = useState<ReferenceFlowBackdrop | null>(null);
  const [backdropOpacity, setBackdropOpacity] = useState<number>(1);
  const [loaderModalOpen, setLoaderModalOpen] = useState<boolean>(false);
  const [canvasList, setCanvasList] = useState<CanvasListItem[]>([]);
  const [canvasListLoading, setCanvasListLoading] = useState<boolean>(false);
  const [canvasListError, setCanvasListError] = useState<string | null>(null);
  const [loaderPending, setLoaderPending] = useState<{
    sourceKind: 'server' | 'json';
    canvasId: number | null;
    canvasName: string;
    project: MultiCanvasProject;
  } | null>(null);
  const [loaderSheetId, setLoaderSheetId] = useState<string>('');
  const [loaderLaneIds, setLoaderLaneIds] = useState<string[]>([]);
  const [loaderFetchingId, setLoaderFetchingId] = useState<number | null>(null);
  const [summaryModalOpen, setSummaryModalOpen] = useState<boolean>(false);
  const [draftPoints, setDraftPoints] = useState<readonly SketchPoint[]>([]);
  const [pendingPreview, setPendingPreview] = useState<SketchStroke | null>(null);
  const [feedback, setFeedback] = useState<FeedbackBubble | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // 撤销 / 重做栈（仅存画布内容快照，不存会话元数据，避免撤销回退 sessionId / sessionOwnerId）
  const [undoStack, setUndoStack] = useState<SketchCanvasSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<SketchCanvasSnapshot[]>([]);
  // 拖拽实时预览状态与已提交文档分离（R11：防止 500ms 自动保存落盘未提交的中间坐标）
  const [dragPreview, setDragPreview] = useState<{ nodeId: string; x: number; y: number } | null>(
    null,
  );

  // 弹窗状态
  const [loginModalOpen, setLoginModalOpen] = useState(false);
  const [loginPurpose, setLoginPurpose] = useState<'switch' | 'convert' | 'load_backdrop'>('switch');
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginSubmitting, setLoginSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [convertModalOpen, setConvertModalOpen] = useState(false);
  const [convertTitle, setConvertTitle] = useState('');
  const [convertDownloadPng, setConvertDownloadPng] = useState(true);
  const [convertError, setConvertError] = useState<string | null>(null);
  const [convertPngFailed, setConvertPngFailed] = useState(false);

  const [clearAlsoLogout, setClearAlsoLogout] = useState(false);
  const [leaveBlockReason, setLeaveBlockReason] = useState<
    'save_failed' | 'conflict_takeover' | 'uncommitted_edits' | 'converting' | null
  >(null);

  // Refs 同步最新状态，彻底避免手势/定时器/事件回调闭包陈旧
  const stageRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef<boolean>(true);
  const convertRunSeqRef = useRef<number>(0);
  const clearModalAccountIdRef = useRef<number | null | 'loading'>('loading');
  const docRef = useRef<SketchDocument>(doc);
  docRef.current = doc;
  const undoStackRef = useRef<SketchCanvasSnapshot[]>(undoStack);
  undoStackRef.current = undoStack;
  const redoStackRef = useRef<SketchCanvasSnapshot[]>(redoStack);
  redoStackRef.current = redoStack;
  const sessionRef = useRef<SketchSessionState>(session);
  sessionRef.current = session;
  const viewportRef = useRef<SketchViewport>(viewport);
  viewportRef.current = viewport;
  const authRef = useRef({ authStatus, user });
  authRef.current = { authStatus, user };

  const gestureRef = useRef<SketchGestureState>(createInitialGestureState());
  const pendingSlashRef = useRef<PendingSlash | null>(null);
  const slashTimerRef = useRef<number | null>(null);
  const strokeDownMonoRef = useRef<number>(0);
  // 记录近期智能识别模式下落盘的自由墨迹单调时间戳（仅内存态，用于 2–4 笔近邻拼环识别）
  const freeStrokeTimesRef = useRef<Map<string, number>>(new Map());
  const opIdRef = useRef<number>(1);
  const feedbackTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const autosaveTimerRef = useRef<number | null>(null);
  const bypassBlockerRef = useRef<boolean>(false);
  const pendingLeaveSyncRef = useRef<{
    nextState: SketchSessionState;
    blockReason: 'save_failed' | 'conflict_takeover' | 'uncommitted_edits' | 'converting';
    flushedDoc?: SketchDocument;
    clearPendingPreview?: boolean;
  } | null>(null);

  // R5 闭环：集中清理登录/转正表单状态，杜绝共享设备跨场残留账号密码
  const clearSensitiveForms = useCallback((clearUsername: boolean) => {
    setLoginPassword('');
    setLoginError(null);
    if (clearUsername) {
      setLoginUsername('');
      setLoginModalOpen(false);
      setConvertModalOpen(false);
      setConvertTitle('');
      setConvertError(null);
      setConvertPngFailed(false);
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastMsg(null);
    }, 3200);
  }, []);

  const clearFeedback = useCallback(() => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setFeedback(null);
  }, []);

  const showFeedback = useCallback(
    (bubble: FeedbackBubble) => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      setFeedback(bubble);
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = null;
        setFeedback((cur) => (cur && cur.opId === bubble.opId ? null : cur));
      }, FEEDBACK_DURATION_MS);
    },
    [],
  );

  const clearSlashTimer = useCallback(() => {
    if (slashTimerRef.current !== null) {
      window.clearTimeout(slashTimerRef.current);
      slashTimerRef.current = null;
    }
  }, []);

  // 执行落盘或删除并同步回传给会话状态机（二审 R1：显式清场 forceExecuteRemoval 绝不被 !hadOwned 短路）
  const performStorageSync = useCallback(
    (
      explicitForce: boolean,
      targetDoc?: SketchDocument,
      overrideExpectedSessionId?: string,
      overrideHadOwned?: boolean,
      forceExecuteRemoval = false,
    ): LeaveFlushOutcome => {
      const storage = getBrowserLocalStorage();
      const curSession = sessionRef.current;
      const curDoc = targetDoc ?? docRef.current;
      const expectedId = overrideExpectedSessionId ?? curSession.tabSessionId;
      const hadOwned = overrideHadOwned ?? curSession.hasOwnedLocalRecord;

      if (isDocumentEmpty(curDoc)) {
        if (!hadOwned && !explicitForce && !forceExecuteRemoval) {
          // R8 闭环：普通空画布无需写盘时将 dirty/failed 收敛回 clean（若尚有未完清场任务则不覆盖 failed）
          if (curSession.saveState !== 'clean' && !curSession.pendingClearRemoval) {
            const tr = reduceSessionEvent(sessionRef.current, {
              type: 'STORAGE_WRITE_RESULT',
              ok: true,
              wasRemoval: true,
            });
            sessionRef.current = tr.state;
            setSession(tr.state);
          }
          return 'not_needed';
        }
        const rm = removeSketchOwned(storage, expectedId, hadOwned, explicitForce);
        const tr = reduceSessionEvent(sessionRef.current, {
          type: 'STORAGE_WRITE_RESULT',
          ok: rm.ok,
          wasRemoval: true,
          reason: rm.ok ? undefined : rm.reason,
          remoteDoc: rm.ok ? undefined : rm.remoteDoc,
        });
        sessionRef.current = tr.state;
        setSession(tr.state);
        if (!rm.ok && rm.message) {
          showToast(rm.message);
        }
        if (rm.ok) return 'ok';
        return rm.reason === 'conflict_takeover' || rm.reason === 'conflict_deleted_remotely'
          ? rm.reason
          : 'failed';
      }

      const wr = writeSketchOwned(
        storage,
        curDoc,
        expectedId,
        hadOwned,
        explicitForce,
        viewportRef.current.zoom,
      );
      const tr = reduceSessionEvent(sessionRef.current, {
        type: 'STORAGE_WRITE_RESULT',
        ok: wr.ok,
        wasRemoval: false,
        reason: wr.ok ? undefined : wr.reason,
        remoteDoc: wr.ok ? undefined : wr.remoteDoc,
      });
      sessionRef.current = tr.state;
      setSession(tr.state);
      if (!wr.ok && wr.message) {
        showToast(wr.message);
      }
      if (wr.ok) return 'ok';
      return wr.reason === 'conflict_takeover' || wr.reason === 'conflict_deleted_remotely'
        ? wr.reason
        : 'failed';
    },
    [showToast],
  );

  // 触发单次文档变更（二审 R5：空闲提示打开期间绝对冻结；R13 操作前先核对 30 分钟空闲）
  const commitDocMutation = useCallback(
    (updater: (prev: SketchDocument) => SketchDocument, pushUndo = true) => {
      const prevDoc = docRef.current;
      if (sessionRef.current.idlePromptOpen) {
        return { prevDoc, nextDoc: prevDoc, opId: opIdRef.current, blockedByIdle: true };
      }
      const nowWall = Date.now();
      const visibleNow =
        !isDocumentEmpty(prevDoc) || authRef.current.authStatus === 'authenticated';
      if (isIdleTimeoutDue(sessionRef.current, nowWall, visibleNow)) {
        const idleTr = reduceSessionEvent(sessionRef.current, {
          type: 'CHECK_IDLE',
          nowWallMs: nowWall,
          isVisibleNonEmptyOrLoggedIn: visibleNow,
        });
        sessionRef.current = idleTr.state;
        setSession(idleTr.state);
        return { prevDoc, nextDoc: prevDoc, opId: opIdRef.current, blockedByIdle: true };
      }

      const nextDoc: SketchDocument = {
        ...updater(prevDoc),
        updatedAt: nowWall,
      };
      opIdRef.current += 1;
      if (pushUndo) {
        const nextUndo = [
          ...undoStackRef.current.slice(-(MAX_UNDO_HISTORY - 1)),
          captureCanvasSnapshot(prevDoc),
        ];
        undoStackRef.current = nextUndo;
        redoStackRef.current = [];
        setUndoStack(nextUndo);
        setRedoStack([]);
      }
      docRef.current = nextDoc;
      setDoc(nextDoc);

      const tr = reduceSessionEvent(sessionRef.current, {
        type: 'USER_EDIT',
        nowWallMs: nowWall,
        isVisibleNonEmptyOrLoggedIn: false, // 上方已先校验旧时间，此处确认记录本次有效编辑
      });
      sessionRef.current = tr.state;
      setSession(tr.state);
      return { prevDoc, nextDoc, opId: opIdRef.current, blockedByIdle: false };
    },
    [],
  );

  // 挂起首笔冲刷为 free_stroke（R10：容量不足时明确提示且不推进空撤销记录）
  const flushPendingSlashNow = useCallback(() => {
    clearSlashTimer();
    const { flushedStroke } = flushPendingSlash(pendingSlashRef.current);
    pendingSlashRef.current = null;
    setPendingPreview(null);
    if (flushedStroke) {
      if (!canAddFreeStroke(docRef.current)) {
        showToast('墨迹数量已达上限，无法追加该自由笔迹');
        return;
      }
      commitDocMutation(
        (prev) => ({
          ...prev,
          freeStrokes: [...prev.freeStrokes, flushedStroke],
        }),
        true,
      );
    }
  }, [clearSlashTimer, commitDocMutation, showToast]);

  // 原子丢弃挂起首笔并复位手势机与气泡（替换/清空文档事件）
  const discardPendingSlashNow = useCallback(() => {
    clearSlashTimer();
    discardPendingSlash();
    pendingSlashRef.current = null;
    setPendingPreview(null);
    gestureRef.current = createInitialGestureState();
    setDraftPoints([]);
    setDragPreview(null);
    clearFeedback();
  }, [clearFeedback, clearSlashTimer]);

  const schedulePendingSlashTimer = useCallback(
    (slashId: number, delayMs: number) => {
      clearSlashTimer();
      slashTimerRef.current = window.setTimeout(() => {
        slashTimerRef.current = null;
        const outcome = handlePendingSlashTimeout(
          pendingSlashRef.current,
          slashId,
          performance.now(),
        );
        if (outcome.action === 'ignore') return;
        if (outcome.action === 'reschedule') {
          schedulePendingSlashTimer(slashId, outcome.delayMs);
          return;
        }
        pendingSlashRef.current = null;
        setPendingPreview(null);
        if (outcome.flushedStroke) {
          if (!canAddFreeStroke(docRef.current)) {
            showToast('墨迹数量已达上限，无法追加该自由笔迹');
            return;
          }
          commitDocMutation(
            (prev) => ({
              ...prev,
              freeStrokes: [...prev.freeStrokes, outcome.flushedStroke],
            }),
            true,
          );
        }
      }, delayMs);
    },
    [clearSlashTimer, commitDocMutation, showToast],
  );

  // 执行会话 Reducer 产出的显式副作用指令
  const dispatchSession = useCallback(
    (event: SessionEvent) => {
      const tr = reduceSessionEvent(sessionRef.current, event);
      sessionRef.current = tr.state;
      setSession(tr.state);

      for (const ef of tr.effects) {
        switch (ef.type) {
          case 'persist_tab_session_id': {
            inMemoryTabId = ef.sessionId;
            try {
              getBrowserSessionStorage()?.setItem(SKETCH_TAB_SESSION_KEY, ef.sessionId);
            } catch {
              // 忽略受限环境
            }
            break;
          }
          case 'discard_pending_slash': {
            discardPendingSlashNow();
            break;
          }
          case 'flush_pending_slash': {
            flushPendingSlashNow();
            break;
          }
          case 'replace_doc': {
            discardPendingSlashNow();
            docRef.current = ef.doc;
            undoStackRef.current = [];
            redoStackRef.current = [];
            setDoc(ef.doc);
            setUndoStack([]);
            setRedoStack([]);
            opIdRef.current += 1;
            break;
          }
          case 'reset_blank_doc': {
            discardPendingSlashNow();
            const blank = createBlankDocument(ef.sessionId, ef.ownerId);
            docRef.current = blank;
            undoStackRef.current = [];
            redoStackRef.current = [];
            setDoc(blank);
            setUndoStack([]);
            setRedoStack([]);
            setReferenceBackdrop(null);
            setBackdropOpacity(1);
            setSummaryModalOpen(false);
            opIdRef.current += 1;
            break;
          }
          case 'update_doc_owner': {
            const updated: SketchDocument = {
              ...docRef.current,
              sessionOwnerId: ef.ownerId,
              updatedAt: ef.markDirty ? Date.now() : docRef.current.updatedAt,
            };
            docRef.current = updated;
            setDoc(updated);
            break;
          }
          case 'update_doc_session_id': {
            const updated: SketchDocument = {
              ...docRef.current,
              sessionId: ef.sessionId,
              updatedAt: Date.now(),
            };
            docRef.current = updated;
            setDoc(updated);
            break;
          }
          case 'write_storage': {
            performStorageSync(ef.explicitForce, docRef.current);
            break;
          }
          case 'remove_storage': {
            const blank = createBlankDocument(
              ef.expectedSessionId ?? sessionRef.current.tabSessionId,
              docRef.current.sessionOwnerId,
            );
            performStorageSync(
              ef.explicitForce,
              blank,
              ef.expectedSessionId,
              ef.hadOwnedRecord,
              Boolean(ef.forceExecuteRemoval),
            );
            break;
          }
          case 'clear_forms': {
            convertRunSeqRef.current += 1;
            clearSensitiveForms(true);
            break;
          }
          case 'logout': {
            logout();
            break;
          }
          case 'allow_leave': {
            bypassBlockerRef.current = true;
            if (autosaveTimerRef.current !== null) {
              window.clearTimeout(autosaveTimerRef.current);
              autosaveTimerRef.current = null;
            }
            clearSlashTimer();
            if (ef.target) {
              navigate(ef.target);
            }
            break;
          }
          case 'block_leave': {
            setLeaveBlockReason(ef.reason);
            break;
          }
        }
      }
      return tr.state;
    },
    [
      clearSensitiveForms,
      clearSlashTimer,
      discardPendingSlashNow,
      flushPendingSlashNow,
      logout,
      navigate,
      performStorageSync,
    ],
  );

  // ---- R12 闭环：清场确认弹窗打开期间跟踪鉴权解析与账号切换，自动同步默认登出勾选 ----
  useEffect(() => {
    if (session.clearConfirmMode === 'none' || authStatus === 'loading') return;
    const curAcctId = authStatus === 'authenticated' && user ? user.id : null;
    if (clearModalAccountIdRef.current !== curAcctId) {
      clearModalAccountIdRef.current = curAcctId;
      setClearAlsoLogout(curAcctId !== null);
    }
  }, [authStatus, session.clearConfirmMode, user]);

  const openClearConfirmModal = useCallback(() => {
    clearModalAccountIdRef.current =
      authStatus === 'loading' ? 'loading' : authStatus === 'authenticated' && user ? user.id : null;
    setClearAlsoLogout(authStatus === 'authenticated' && user !== null);
    dispatchSession({
      type: 'REQUEST_CLEAR_SCREEN',
      latestSaved: readSketchStorage(getBrowserLocalStorage()),
    });
  }, [authStatus, dispatchSession, user]);

  const openConvertModalWithDefaults = useCallback(() => {
    const today = new Date().toISOString().slice(0, 10);
    setConvertTitle(docRef.current.title.trim() || `手绘白板草稿 ${today}`);
    const hasAnyInk =
      docRef.current.freeStrokes.length > 0 ||
      docRef.current.nodes.some((n) => n.inkStrokes.length > 0);
    setConvertDownloadPng(hasAnyInk);
    setConvertError(null);
    setConvertPngFailed(false);
    setConvertModalOpen(true);
  }, []);

  // ---- 监听 Auth 变化：结束 checking_auth & 执行 sessionOwnerId 迁移表 ----
  useEffect(() => {
    if (authStatus === 'loading') return;
    const curSession = sessionRef.current;
    if (curSession.phase.kind === 'checking_auth') {
      const latestSaved = readSketchStorage(getBrowserLocalStorage());
      dispatchSession({
        type: 'AUTH_RESOLVED',
        expectedEpoch: curSession.phase.epoch,
        authStatus,
        authUserId: user?.id ?? null,
        latestSaved,
        nowWallMs: Date.now(),
        hasPendingInput:
          pendingSlashRef.current !== null || gestureRef.current.phase !== 'idle',
      });
      return;
    }
    dispatchSession({
      type: 'ACCOUNT_CHANGED',
      prevOwnerId: docRef.current.sessionOwnerId,
      nextAuthStatus: authStatus,
      nextUserId: user?.id ?? null,
      isDocEmpty: isDocumentEmpty(docRef.current),
    });
  }, [authStatus, user, dispatchSession]);

  // ---- 500ms 防抖自动保存（仅 ready 态且 dirty 时执行） ----
  useEffect(() => {
    if (session.phase.kind !== 'ready' || session.saveState !== 'dirty') return;
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
    }
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null;
      if (sessionRef.current.phase.kind === 'ready' && sessionRef.current.saveState === 'dirty') {
        performStorageSync(false);
      }
    }, AUTOSAVE_DEBOUNCE_MS);
    return () => {
      if (autosaveTimerRef.current !== null) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
    };
  }, [session.phase.kind, session.saveState, doc.updatedAt, performStorageSync]);

  // ---- 跨窗口 storage 事件监听 ----
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== SKETCH_STORAGE_KEY) return;
      const latestSaved = readSketchStorage(getBrowserLocalStorage());
      dispatchSession({ type: 'EXTERNAL_STORAGE_EVENT', latestSaved });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [dispatchSession]);

  // ---- 全恢复态墙钟 30 分钟空闲确认 + pagehide / visibilitychange 冲刷保存 ----
  useEffect(() => {
    const checkIdleNow = () => {
      const visibleContent =
        !isDocumentEmpty(docRef.current) || authRef.current.authStatus === 'authenticated';
      dispatchSession({
        type: 'CHECK_IDLE',
        nowWallMs: Date.now(),
        isVisibleNonEmptyOrLoggedIn: visibleContent,
      });
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (sessionRef.current.phase.kind === 'ready') {
          flushPendingSlashNow();
          if (sessionRef.current.saveState === 'dirty') {
            performStorageSync(false);
          }
        }
      } else {
        checkIdleNow();
      }
    };

    const onPageHide = () => {
      if (sessionRef.current.phase.kind === 'ready') {
        flushPendingSlashNow();
        if (sessionRef.current.saveState === 'dirty') {
          performStorageSync(false);
        }
      }
    };

    const onFocus = () => checkIdleNow();
    const timer = window.setInterval(checkIdleNow, IDLE_POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('focus', onFocus);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('focus', onFocus);
    };
  }, [dispatchSession, flushPendingSlashNow, performStorageSync]);

  // ---- 仅存在无法落盘内容时注册原生 beforeunload ----
  const registerBeforeUnload = shouldRegisterBeforeUnload(session, pendingPreview !== null);
  useEffect(() => {
    if (!registerBeforeUnload) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [registerBeforeUnload]);

  // ---- 组件卸载彻底清理全部定时器并使在途异步转正失效（R4） ----
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      convertRunSeqRef.current += 1;
      clearSlashTimer();
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (autosaveTimerRef.current !== null) window.clearTimeout(autosaveTimerRef.current);
    };
  }, [clearSlashTimer]);

  // ---- 统一 SPA 离页拦截器（finalizeBeforeLeave('leave' | 'convert')，R4 + R8 闭环） ----
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (bypassBlockerRef.current) return false;
    if (currentLocation.pathname === nextLocation.pathname) return false;

    const curSession = sessionRef.current;
    // R4：正在转正导入期间拦截意外离页，防旧异步任务跨页跳转
    if (curSession.converting) {
      pendingLeaveSyncRef.current = {
        nextState: curSession,
        blockReason: 'converting',
      };
      return true;
    }

    const hadPendingSlash = pendingSlashRef.current !== null;
    let flushOutcome: LeaveFlushOutcome = 'not_needed';
    let remoteDoc: SketchDocument | undefined;
    let flushedDocForUi: SketchDocument | undefined;
    let clearedPendingInBlocker = false;

    if (curSession.phase.kind === 'ready') {
      const storage = getBrowserLocalStorage();
      // 二审 R2 闭环：若上次清场删旧档失败，离页必须按保留的原 sessionId 重试，绝不按空文档判 ok
      if (curSession.pendingClearRemoval) {
        const pr = curSession.pendingClearRemoval;
        const rm = removeSketchOwned(
          storage,
          pr.expectedSessionId,
          pr.hadOwnedRecord,
          pr.scope === 'all_storage',
        );
        flushOutcome = rm.ok
          ? 'ok'
          : rm.reason === 'conflict_takeover' || rm.reason === 'conflict_deleted_remotely'
            ? rm.reason
            : 'failed';
        remoteDoc = rm.ok ? undefined : rm.remoteDoc;
      } else {
        let latestDoc = docRef.current;
        let flushedStroke: SketchStroke | null = null;
        // 二审 R6 闭环：离页冲刷前先预检容量，满额时保留挂起首笔并拦截离页提示，绝不静默丢笔
        if (pendingSlashRef.current !== null) {
          if (!canAddFreeStroke(latestDoc)) {
            flushOutcome = 'failed';
          } else {
            clearSlashTimer();
            flushedStroke = flushPendingSlash(pendingSlashRef.current).flushedStroke;
            pendingSlashRef.current = null;
            clearedPendingInBlocker = true;
            if (flushedStroke) {
              latestDoc = {
                ...latestDoc,
                freeStrokes: [...latestDoc.freeStrokes, flushedStroke],
                updatedAt: Date.now(),
              };
              docRef.current = latestDoc;
              flushedDocForUi = latestDoc;
            }
          }
        }
        const needsWrite =
          flushOutcome !== 'failed' &&
          (flushedStroke !== null ||
            curSession.saveState === 'dirty' ||
            curSession.saveState === 'failed');
        if (needsWrite) {
          if (isDocumentEmpty(latestDoc)) {
            if (curSession.hasOwnedLocalRecord) {
              const rm = removeSketchOwned(
                storage,
                curSession.tabSessionId,
                curSession.hasOwnedLocalRecord,
                false,
              );
              flushOutcome = rm.ok
                ? 'ok'
                : rm.reason === 'conflict_takeover' || rm.reason === 'conflict_deleted_remotely'
                  ? rm.reason
                  : 'failed';
              remoteDoc = rm.ok ? undefined : rm.remoteDoc;
            } else {
              flushOutcome = 'ok';
            }
          } else {
            const wr = writeSketchOwned(
              storage,
              latestDoc,
              curSession.tabSessionId,
              curSession.hasOwnedLocalRecord,
              false,
              viewportRef.current.zoom,
            );
            flushOutcome = wr.ok
              ? 'ok'
              : wr.reason === 'conflict_takeover' || wr.reason === 'conflict_deleted_remotely'
                ? wr.reason
                : 'failed';
            remoteDoc = wr.ok ? undefined : wr.remoteDoc;
          }
        }
      }
    }

    const decision = evaluateLeaveAttempt(
      curSession,
      'leave',
      flushOutcome,
      remoteDoc,
      hadPendingSlash,
    );
    if (!decision.allow && decision.blockReason) {
      pendingLeaveSyncRef.current = {
        nextState: decision.nextState,
        blockReason: decision.blockReason,
        flushedDoc: flushedDocForUi,
        clearPendingPreview: clearedPendingInBlocker,
      };
      return true;
    }

    // 允许离开：清理异步保存与挂起定时器（非 ready 态丢弃挂起首笔防泄漏）
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    if (curSession.phase.kind !== 'ready') {
      clearSlashTimer();
      pendingSlashRef.current = null;
    }
    return false;
  });

  useEffect(() => {
    if (blocker.state === 'blocked' && pendingLeaveSyncRef.current) {
      const pending = pendingLeaveSyncRef.current;
      pendingLeaveSyncRef.current = null;
      if (pending.flushedDoc) {
        docRef.current = pending.flushedDoc;
        setDoc(pending.flushedDoc);
      }
      if (pending.clearPendingPreview) {
        setPendingPreview(null);
      }
      sessionRef.current = pending.nextState;
      setSession(pending.nextState);
      setLeaveBlockReason(pending.blockReason);
    }
  }, [blocker.state]);

  // ---- 提交识别完成的单笔 ----
  const handleCommittedStroke = useCallback(
    (screenPoints: readonly SketchPoint[]) => {
      const vp = viewportRef.current;
      const worldPoints = screenPoints.map((p) => screenToWorld(p, vp));
      const strokeUpAtMs = performance.now();
      const strokeDownAtMs = strokeDownMonoRef.current || strokeUpAtMs;

      if (toolMode === 'erase') {
        flushPendingSlashNow();
        const targets = computeEraseTargets(docRef.current, worldPoints, vp.zoom, eraserRadius);
        if (targets.totalCount === 0) return;
        const { opId, blockedByIdle } = commitDocMutation((prev) =>
          applyEraseTargets(prev, targets),
        );
        if (!blockedByIdle) {
          const parts: string[] = [];
          if (targets.nodeIds.size > 0) parts.push(`${targets.nodeIds.size} 个节点`);
          if (targets.edgeIds.size > 0) parts.push(`${targets.edgeIds.size} 条连线`);
          if (targets.erasedStrokeCount > 0) parts.push(`${targets.erasedStrokeCount} 笔墨迹`);
          if (targets.trimmedStrokeCount > 0) {
            parts.push(`局部擦除 ${targets.trimmedStrokeCount} 笔`);
          }
          showFeedback({
            opId,
            kind: 'deleted',
            summary:
              parts.length === 1 && targets.trimmedStrokeCount > 0
                ? `已${parts[0]}`
                : `已擦除 ${parts.join('、')}`,
          });
        }
        return;
      }

      if (toolMode === 'freehand') {
        flushPendingSlashNow();
        const stroke: SketchStroke = {
          id: newStrokeId(),
          points: worldPoints.map((p) => ({ x: roundCoord(p.x), y: roundCoord(p.y) })),
          color: penColor,
          width: DEFAULT_STROKE_WIDTH,
        };
        if (
          docRef.current.freeStrokes.length >= SKETCH_LIMITS.maxFreeStrokes ||
          countTotalStrokes(docRef.current) >= SKETCH_LIMITS.maxTotalStrokes
        ) {
          showToast('当前白板自由墨迹已达上限（200 笔），请清理或转正后再画');
          return;
        }
        commitDocMutation((prev) => ({
          ...prev,
          freeStrokes: [...prev.freeStrokes, stroke],
        }));
        return;
      }

      const curDoc = docRef.current;
      const res = recognizeStroke({
        rawPoints: worldPoints,
        nodes: curDoc.nodes,
        edges: curDoc.edges,
        zoom: vp.zoom,
        pendingSlash: pendingSlashRef.current,
        strokeDownAtMs,
        strokeUpAtMs,
        color: penColor,
        width: DEFAULT_STROKE_WIDTH,
      });

      clearSlashTimer();
      pendingSlashRef.current = null;
      setPendingPreview(null);

      // R9 闭环：先按冲刷首笔后的中间文档校验单类与总量双上限，绝不越限生成 201/1001 笔
      const applyFlushed = (prev: SketchDocument): { doc: SketchDocument; flushedDropped: boolean } => {
        if (!res.flushedStroke) return { doc: prev, flushedDropped: false };
        if (!canAddFreeStroke(prev)) {
          return { doc: prev, flushedDropped: true };
        }
        return {
          doc: { ...prev, freeStrokes: [...prev.freeStrokes, res.flushedStroke] },
          flushedDropped: false,
        };
      };

      const preCheck = applyFlushed(curDoc);
      const baseAfterFlush = preCheck.doc;

      switch (res.kind) {
        case 'pending_slash': {
          if (res.flushedStroke && !preCheck.flushedDropped) {
            commitDocMutation((prev) => applyFlushed(prev).doc, true);
          } else if (preCheck.flushedDropped) {
            showToast('墨迹数量已达上限，已跳过过期挂起首笔');
          }
          pendingSlashRef.current = res.pending;
          setPendingPreview(res.pending.stroke);
          schedulePendingSlashTimer(res.pending.slashId, SLASH_TIMER_DELAY_MS);
          return;
        }
        case 'node_ink': {
          const target = baseAfterFlush.nodes.find((n) => n.id === res.nodeId);
          if (!target) return;
          const canAddInk =
            target.inkStrokes.length < SKETCH_LIMITS.maxNodeInkStrokes &&
            countTotalStrokes(baseAfterFlush) < SKETCH_LIMITS.maxTotalStrokes;
          if (!canAddInk) {
            showToast('框内手写笔迹或总墨迹数已达上限，未能追加该笔');
            if (res.flushedStroke && !preCheck.flushedDropped) {
              commitDocMutation((prev) => applyFlushed(prev).doc, true);
            }
            return;
          }
          commitDocMutation((prev) => {
            const base = applyFlushed(prev).doc;
            return {
              ...base,
              nodes: base.nodes.map((n) =>
                n.id === res.nodeId
                  ? { ...n, inkStrokes: [...n.inkStrokes, res.localStroke] }
                  : n,
              ),
            };
          });
          return;
        }
        case 'add_node': {
          if (baseAfterFlush.nodes.length >= SKETCH_LIMITS.maxNodes) {
            const canFallbackStroke = canAddFreeStroke(baseAfterFlush);
            showToast(
              canFallbackStroke
                ? `节点数量已达上限（${SKETCH_LIMITS.maxNodes}），该笔已保留为自由墨迹`
                : `节点与墨迹均已达上限，请先清理或转正后再画`,
            );
            if (canFallbackStroke || (res.flushedStroke && !preCheck.flushedDropped)) {
              commitDocMutation((prev) => {
                const base = applyFlushed(prev).doc;
                if (!canAddFreeStroke(base)) return base;
                return { ...base, freeStrokes: [...base.freeStrokes, res.rawStroke] };
              });
            }
            return;
          }
          const createdId = newNodeId();
          const label = defaultNodeLabel(res.nodeType, res.subType, baseAfterFlush.nodes);
          const newNode: SketchNode = {
            id: createdId,
            type: res.nodeType,
            subType: res.subType,
            x: res.bounds.x,
            y: res.bounds.y,
            width: res.bounds.width,
            height: res.bounds.height,
            label,
            inkStrokes: [],
          };
          const { opId, blockedByIdle } = commitDocMutation((prev) => {
            const base = applyFlushed(prev).doc;
            return { ...base, nodes: [...base.nodes, newNode] };
          });
          if (!blockedByIdle) {
            showFeedback({
              opId,
              kind: 'recognized_node',
              nodeId: createdId,
              nodeType: res.nodeType,
              subType: res.subType,
              rawStroke: res.rawStroke,
              originNodeId: res.originNodeId,
              summary: `已识别为「${label}」`,
            });
          }
          return;
        }
        case 'add_edge': {
          if (baseAfterFlush.edges.length >= SKETCH_LIMITS.maxEdges) {
            showToast(`连线数量已达上限（${SKETCH_LIMITS.maxEdges}）`);
            if (res.flushedStroke && !preCheck.flushedDropped) {
              commitDocMutation((prev) => applyFlushed(prev).doc, true);
            }
            return;
          }
          commitDocMutation((prev) => {
            const base = applyFlushed(prev).doc;
            return {
              ...base,
              edges: [
                ...base.edges,
                {
                  id: newEdgeId(),
                  sourceId: res.sourceId,
                  targetId: res.targetId,
                  sourceSide: res.sourceSide,
                  targetSide: res.targetSide,
                },
              ],
            };
          });
          return;
        }
        case 'noop_duplicate_edge': {
          if (res.flushedStroke && !preCheck.flushedDropped) {
            commitDocMutation((prev) => applyFlushed(prev).doc, true);
          }
          showToast('两个节点间已存在该方向连线');
          return;
        }
        case 'delete_node': {
          const target = baseAfterFlush.nodes.find((n) => n.id === res.targetId);
          if (!target) return;
          const { opId, blockedByIdle } = commitDocMutation((prev) => {
            const base = applyFlushed(prev).doc;
            return {
              ...base,
              nodes: base.nodes.filter((n) => n.id !== res.targetId),
              edges: base.edges.filter(
                (e) => e.sourceId !== res.targetId && e.targetId !== res.targetId,
              ),
            };
          });
          if (!blockedByIdle) {
            showFeedback({
              opId,
              kind: 'deleted',
              summary: `已删除节点「${target.label}」及关联连线`,
            });
          }
          return;
        }
        case 'delete_edge': {
          const exists = baseAfterFlush.edges.some((e) => e.id === res.targetId);
          if (!exists) return;
          const { opId, blockedByIdle } = commitDocMutation((prev) => {
            const base = applyFlushed(prev).doc;
            return {
              ...base,
              edges: base.edges.filter((e) => e.id !== res.targetId),
            };
          });
          if (!blockedByIdle) {
            showFeedback({
              opId,
              kind: 'deleted',
              summary: '已删除连线',
            });
          }
          return;
        }
        case 'free_stroke': {
          // 优先尝试与最近 6 秒内紧邻的 1–3 笔自由墨迹端点吸合拼环（支持 2–4 笔带空隙矩形/菱形/椭圆）
          const recentFree = baseAfterFlush.freeStrokes.filter((s) => {
            const ts = freeStrokeTimesRef.current.get(s.id);
            return ts !== undefined && strokeUpAtMs - ts <= MULTI_STROKE_WINDOW_MS;
          });
          const multiMatch =
            baseAfterFlush.nodes.length < SKETCH_LIMITS.maxNodes && recentFree.length > 0
              ? recognizeMultiStrokeShape(res.stroke, recentFree, baseAfterFlush.nodes, vp.zoom)
              : null;

          if (multiMatch) {
            const consumedSet = new Set(multiMatch.consumedFreeStrokeIds);
            const createdId = newNodeId();
            const label = defaultNodeLabel(
              multiMatch.nodeType,
              multiMatch.subType,
              baseAfterFlush.nodes,
            );
            const newNode: SketchNode = {
              id: createdId,
              type: multiMatch.nodeType,
              subType: multiMatch.subType,
              x: multiMatch.bounds.x,
              y: multiMatch.bounds.y,
              width: multiMatch.bounds.width,
              height: multiMatch.bounds.height,
              label,
              inkStrokes: [],
            };
            const { opId, blockedByIdle } = commitDocMutation((prev) => {
              const base = applyFlushed(prev).doc;
              return {
                ...base,
                nodes: [...base.nodes, newNode],
                freeStrokes: base.freeStrokes.filter((s) => !consumedSet.has(s.id)),
              };
            });
            if (!blockedByIdle) {
              for (const id of consumedSet) {
                freeStrokeTimesRef.current.delete(id);
              }
              showFeedback({
                opId,
                kind: 'recognized_node',
                nodeId: createdId,
                nodeType: multiMatch.nodeType,
                subType: multiMatch.subType,
                rawStrokes: multiMatch.rawStrokes,
                originNodeId: null,
                summary: `已合并 ${multiMatch.rawStrokes.length} 笔为「${label}」`,
              });
            }
            return;
          }

          const canAddCurrent = canAddFreeStroke(baseAfterFlush);
          if (!canAddCurrent) {
            showToast('自由墨迹或总墨迹数已达上限，未能追加当前笔迹');
            if (res.flushedStroke && !preCheck.flushedDropped) {
              commitDocMutation((prev) => applyFlushed(prev).doc, true);
            }
            return;
          }
          freeStrokeTimesRef.current.set(res.stroke.id, strokeUpAtMs);
          // 清理过期时间戳防 Map 增长
          if (freeStrokeTimesRef.current.size > 40) {
            for (const [id, ts] of freeStrokeTimesRef.current.entries()) {
              if (strokeUpAtMs - ts > MULTI_STROKE_WINDOW_MS * 2) {
                freeStrokeTimesRef.current.delete(id);
              }
            }
          }
          commitDocMutation((prev) => {
            const base = applyFlushed(prev).doc;
            return { ...base, freeStrokes: [...base.freeStrokes, res.stroke] };
          });
          return;
        }
      }
    },
    [
      clearSlashTimer,
      commitDocMutation,
      eraserRadius,
      flushPendingSlashNow,
      penColor,
      schedulePendingSlashTimer,
      showFeedback,
      showToast,
      toolMode,
    ],
  );

  // 处理手势状态机副作用
  const applyGestureEffects = useCallback(
    (effects: readonly GestureEffect[]) => {
      for (const ef of effects) {
        switch (ef.type) {
          case 'capture_pointer': {
            try {
              stageRef.current?.setPointerCapture(ef.pointerId);
            } catch {
              // 忽略不支持或已释放指针的捕获异常
            }
            break;
          }
          case 'commit_stroke': {
            setDraftPoints([]);
            handleCommittedStroke(ef.screenPoints);
            break;
          }
          case 'discard_stroke': {
            setDraftPoints([]);
            break;
          }
          case 'flush_pending_slash': {
            flushPendingSlashNow();
            break;
          }
          case 'update_drag': {
            // R11 闭环：拖拽预览独立存放，绝不污染 docRef.current 或触发未提交坐标落盘
            setDragPreview({
              nodeId: ef.nodeId,
              x: roundCoord(ef.x),
              y: roundCoord(ef.y),
            });
            break;
          }
          case 'commit_drag': {
            setDragPreview(null);
            const movedDist = Math.hypot(ef.x - ef.origin.x, ef.y - ef.origin.y);
            if (movedDist < 1) break;
            commitDocMutation(
              (prev) => ({
                ...prev,
                nodes: prev.nodes.map((n) =>
                  n.id === ef.nodeId
                    ? { ...n, x: roundCoord(ef.x), y: roundCoord(ef.y) }
                    : n,
                ),
              }),
              true,
            );
            break;
          }
          case 'rollback_drag': {
            setDragPreview(null);
            break;
          }
          case 'update_viewport': {
            viewportRef.current = ef.viewport;
            setViewport(ef.viewport);
            break;
          }
        }
      }
    },
    [commitDocMutation, flushPendingSlashNow, handleCommittedStroke],
  );

  // ---- 原生 Pointer Events 接入（全链路无触控 isPrimary 过滤） ----
  const getStageLocalCoords = useCallback((e: ReactPointerEvent<HTMLDivElement>): SketchPoint => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: e.clientX, y: e.clientY };
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }, []);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (sessionRef.current.converting || sessionRef.current.idlePromptOpen) return;
      // R13 闭环：接受首次指针按下前先核对 30 分钟空闲/时钟回拨，超限立即弹确认且阻止本次落笔
      const nowWall = Date.now();
      const visibleNow =
        !isDocumentEmpty(docRef.current) || authRef.current.authStatus === 'authenticated';
      if (isIdleTimeoutDue(sessionRef.current, nowWall, visibleNow)) {
        dispatchSession({
          type: 'CHECK_IDLE',
          nowWallMs: nowWall,
          isVisibleNonEmptyOrLoggedIn: visibleNow,
        });
        return;
      }

      const pt = getStageLocalCoords(e);
      const worldPt = screenToWorld(pt, viewportRef.current);
      const isMiddlePan = e.pointerType === 'mouse' && e.button === 1;
      const isSpacePan = e.pointerType === 'mouse' && e.button === 0 && spacePanningRef.current;
      if (isMiddlePan) {
        e.preventDefault();
      }
      const effectiveToolMode: SketchToolMode =
        isMiddlePan || isSpacePan ? 'select' : toolMode;
      const hitNode =
        !isMiddlePan && !isSpacePan && effectiveToolMode === 'select'
          ? findTopNodeAtWorld(worldPt, docRef.current.nodes)
          : null;

      const prevGesture = gestureRef.current;
      const prevPhase = prevGesture.phase;
      const tr = reducePointerDown(
        prevGesture,
        {
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          isPrimary: e.isPrimary,
          button: isMiddlePan ? 0 : e.button,
          x: pt.x,
          y: pt.y,
          width: e.width,
          height: e.height,
        },
        {
          toolMode: effectiveToolMode,
          viewport: viewportRef.current,
          hitNode: hitNode ? { id: hitNode.id, x: hitNode.x, y: hitNode.y } : null,
        },
      );
      gestureRef.current = tr.state;

      // 只要发生真实指针接入（未被手掌过滤忽略），立即关闭旧纠错气泡/橡皮微调浮条并记录活动时间
      if (tr.state !== prevGesture || tr.effects.length > 0 || tr.state.phase !== prevPhase) {
        clearFeedback();
        setEraserSliderOpen(false);
        dispatchSession({
          type: 'USER_ACTIVITY',
          nowWallMs: nowWall,
          isVisibleNonEmptyOrLoggedIn: false,
        });
      }

      if (tr.state.phase === 'drawing' && prevPhase === 'idle') {
        const downMono = performance.now();
        strokeDownMonoRef.current = downMono;
        clearFeedback();
        if (pendingSlashRef.current) {
          const claim = claimPendingSlashOnDown(pendingSlashRef.current, downMono);
          if (claim.pending) {
            clearSlashTimer();
            pendingSlashRef.current = claim.pending;
          } else {
            clearSlashTimer();
            pendingSlashRef.current = null;
            setPendingPreview(null);
            if (claim.flushedStroke) {
              if (canAddFreeStroke(docRef.current)) {
                commitDocMutation((prev) => ({
                  ...prev,
                  freeStrokes: [...prev.freeStrokes, claim.flushedStroke!],
                }));
              } else {
                showToast('墨迹数量已达上限，已跳过过期挂起首笔');
              }
            }
          }
        }
        setDraftPoints(tr.state.draftScreenPoints);
      } else if (tr.state.phase === 'dragging' && prevPhase === 'idle') {
        flushPendingSlashNow();
      }

      applyGestureEffects(tr.effects);
    },
    [
      applyGestureEffects,
      clearFeedback,
      clearSlashTimer,
      commitDocMutation,
      dispatchSession,
      flushPendingSlashNow,
      getStageLocalCoords,
      showToast,
      toolMode,
    ],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (gestureRef.current.activePointers.size === 0) return;
      const pt = getStageLocalCoords(e);
      const tr = reducePointerMove(
        gestureRef.current,
        {
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          isPrimary: e.isPrimary,
          button: e.button,
          x: pt.x,
          y: pt.y,
          width: e.width,
          height: e.height,
        },
        { viewport: viewportRef.current },
      );
      gestureRef.current = tr.state;
      if (tr.state.phase === 'drawing') {
        setDraftPoints(tr.state.draftScreenPoints);
      }
      applyGestureEffects(tr.effects);
    },
    [applyGestureEffects, getStageLocalCoords],
  );

  const finishPointer = useCallback(
    (
      e: ReactPointerEvent<HTMLDivElement>,
      kind: 'pointerup' | 'pointercancel' | 'lostpointercapture',
    ) => {
      const pt = getStageLocalCoords(e);
      // 二审 R5 闭环：空闲遮罩已打开时强制按 cancel 终止在途手势，绝不提交笔迹/拖拽或刷新活动时间
      const effectiveKind = sessionRef.current.idlePromptOpen ? 'pointercancel' : kind;
      const tr = reducePointerEnd(
        gestureRef.current,
        { pointerId: e.pointerId, x: pt.x, y: pt.y },
        effectiveKind,
        { viewport: viewportRef.current },
      );
      gestureRef.current = tr.state;
      applyGestureEffects(tr.effects);
    },
    [applyGestureEffects, getStageLocalCoords],
  );

  // ---- 撤销 / 重做（R2 + 二审 R5/R7：仅回退图形内容，空闲遮罩打开时严格冻结） ----
  const applyHistoryStep = useCallback(
    (dir: 'undo' | 'redo') => {
      if (sessionRef.current.converting || sessionRef.current.idlePromptOpen) return;
      const nowWall = Date.now();
      const visibleNow =
        !isDocumentEmpty(docRef.current) || authRef.current.authStatus === 'authenticated';
      if (isIdleTimeoutDue(sessionRef.current, nowWall, visibleNow)) {
        dispatchSession({
          type: 'CHECK_IDLE',
          nowWallMs: nowWall,
          isVisibleNonEmptyOrLoggedIn: visibleNow,
        });
        return;
      }
      flushPendingSlashNow();
      clearFeedback();
      const srcRef = dir === 'undo' ? undoStackRef : redoStackRef;
      const dstRef = dir === 'undo' ? redoStackRef : undoStackRef;
      if (srcRef.current.length === 0) return;
      const targetSnap = srcRef.current[srcRef.current.length - 1];
      const nextSrc = srcRef.current.slice(0, -1);
      const nextDst = [
        ...dstRef.current.slice(-(MAX_UNDO_HISTORY - 1)),
        captureCanvasSnapshot(docRef.current),
      ];
      const restored = applyCanvasSnapshot(docRef.current, targetSnap, nowWall);
      srcRef.current = nextSrc;
      dstRef.current = nextDst;
      docRef.current = restored;
      opIdRef.current += 1;
      setUndoStack(undoStackRef.current);
      setRedoStack(redoStackRef.current);
      setDoc(restored);
      dispatchSession({
        type: 'USER_EDIT',
        nowWallMs: nowWall,
        isVisibleNonEmptyOrLoggedIn: false,
      });
    },
    [clearFeedback, dispatchSession, flushPendingSlashNow],
  );
  const handleUndo = useCallback(() => applyHistoryStep('undo'), [applyHistoryStep]);
  const handleRedo = useCallback(() => applyHistoryStep('redo'), [applyHistoryStep]);

  // ---- 4 秒纠错气泡操作（严格校验 opId === lastFeedback.opId） ----
  const handleBubbleChangeNodeType = useCallback(
    (nextType: SketchNodeType, nextSubType?: SketchTerminatorSubType) => {
      if (!feedback || feedback.kind !== 'recognized_node' || !feedback.nodeId) return;
      if (opIdRef.current !== feedback.opId) {
        clearFeedback();
        return;
      }
      flushPendingSlashNow();
      const targetId = feedback.nodeId;
      const { opId } = commitDocMutation((prev) => {
        const others = prev.nodes.filter((n) => n.id !== targetId);
        const nextLabel = defaultNodeLabel(nextType, nextSubType, others);
        return {
          ...prev,
          nodes: prev.nodes.map((n) =>
            n.id === targetId
              ? { ...n, type: nextType, subType: nextType === 'terminator' ? nextSubType : undefined, label: nextLabel }
              : n,
          ),
        };
      }, false);
      showFeedback({
        ...feedback,
        opId,
        nodeType: nextType,
        subType: nextSubType,
        summary: `已切换为「${nextType === 'decision' ? '判断' : nextType === 'terminator' ? (nextSubType === 'end' ? '结束' : '开始') : '步骤'}」`,
      });
    },
    [clearFeedback, commitDocMutation, feedback, flushPendingSlashNow, showFeedback],
  );

  const handleBubbleConvertToStroke = useCallback(
    (asNodeInk: boolean) => {
      const rawList = feedback?.rawStrokes ?? (feedback?.rawStroke ? [feedback.rawStroke] : []);
      if (!feedback || feedback.kind !== 'recognized_node' || !feedback.nodeId || rawList.length === 0) {
        return;
      }
      if (opIdRef.current !== feedback.opId) {
        clearFeedback();
        return;
      }
      flushPendingSlashNow();
      const targetNodeId = feedback.nodeId;
      const originNodeId = feedback.originNodeId ?? null;
      const restoreCount = rawList.length;

      // R10 闭环：先预检目标墨迹是否能完整写入，容量不足时保留原节点并明确提示，绝不同时丢失节点与墨迹
      const curDoc = docRef.current;
      const withoutNodePreview = curDoc.nodes.filter((n) => n.id !== targetNodeId);
      const totalAfterRemove = countTotalStrokes({
        nodes: withoutNodePreview,
        freeStrokes: curDoc.freeStrokes,
      });
      const hostPreview =
        asNodeInk && originNodeId && restoreCount === 1
          ? withoutNodePreview.find((n) => n.id === originNodeId) ?? null
          : null;
      const canPlaceInNode =
        hostPreview !== null &&
        hostPreview.inkStrokes.length + restoreCount <= SKETCH_LIMITS.maxNodeInkStrokes &&
        totalAfterRemove + restoreCount <= SKETCH_LIMITS.maxTotalStrokes;
      const canPlaceFree =
        curDoc.freeStrokes.length + restoreCount <= SKETCH_LIMITS.maxFreeStrokes &&
        totalAfterRemove + restoreCount <= SKETCH_LIMITS.maxTotalStrokes;

      if ((asNodeInk && !canPlaceInNode && !canPlaceFree) || (!asNodeInk && !canPlaceFree)) {
        showToast('墨迹数量已达上限，已保留原识别节点防止内容丢失');
        clearFeedback();
        return;
      }

      clearFeedback();
      commitDocMutation((prev) => {
        const withoutNode = prev.nodes.filter((n) => n.id !== targetNodeId);
        const withoutEdges = prev.edges.filter(
          (e) => e.sourceId !== targetNodeId && e.targetId !== targetNodeId,
        );
        if (asNodeInk && originNodeId && canPlaceInNode && rawList.length === 1) {
          const singleStroke = rawList[0];
          const host = withoutNode.find((n) => n.id === originNodeId);
          if (host) {
            const localStroke: SketchStroke = {
              ...singleStroke,
              points: singleStroke.points.map((p) => ({
                x: roundCoord(p.x - host.x),
                y: roundCoord(p.y - host.y),
              })),
            };
            return {
              ...prev,
              nodes: withoutNode.map((n) =>
                n.id === originNodeId
                  ? { ...n, inkStrokes: [...n.inkStrokes, localStroke] }
                  : n,
              ),
              edges: withoutEdges,
            };
          }
        }
        return {
          ...prev,
          nodes: withoutNode,
          edges: withoutEdges,
          freeStrokes: [...prev.freeStrokes, ...rawList],
        };
      }, false);
    },
    [clearFeedback, commitDocMutation, feedback, flushPendingSlashNow, showToast],
  );

  const handleBubbleUndo = useCallback(() => {
    if (!feedback) return;
    if (opIdRef.current !== feedback.opId) {
      clearFeedback();
      return;
    }
    clearFeedback();
    handleUndo();
  }, [clearFeedback, feedback, handleUndo]);

  // ---- 视图居中 / 聚焦指定区域 ----
  const fitViewportToBounds = useCallback(
    (
      bounds: { minX: number; minY: number; maxX: number; maxY: number },
      maxZoom = 1.2,
    ) => {
      const stage = stageRef.current;
      const sw = stage?.clientWidth || 1280;
      const sh = stage?.clientHeight || 720;
      // 为左侧竖条（~74px）与顶部浮岛（~62px）预留安全边距
      const safeLeft = 78;
      const safeTop = 68;
      const safeRight = 24;
      const safeBottom = 64;
      const availW = Math.max(200, sw - safeLeft - safeRight);
      const availH = Math.max(200, sh - safeTop - safeBottom);
      const bw = Math.max(1, bounds.maxX - bounds.minX);
      const bh = Math.max(1, bounds.maxY - bounds.minY);
      const fitZoom = clampZoom(Math.min(maxZoom, Math.min(availW / bw, availH / bh) * 0.92));
      const cx = (bounds.minX + bounds.maxX) / 2;
      const cy = (bounds.minY + bounds.maxY) / 2;
      const nextVp = {
        x: roundCoord(safeLeft + availW / 2 - cx * fitZoom),
        y: roundCoord(safeTop + availH / 2 - cy * fitZoom),
        zoom: roundCoord(fitZoom * 100) / 100 || fitZoom,
      };
      viewportRef.current = nextVp;
      setViewport(nextVp);
    },
    [],
  );

  const handleResetView = useCallback(() => {
    const sketchBounds = computeContentBounds(docRef.current, 60);
    let minX = sketchBounds ? sketchBounds.minX : Number.POSITIVE_INFINITY;
    let minY = sketchBounds ? sketchBounds.minY : Number.POSITIVE_INFINITY;
    let maxX = sketchBounds ? sketchBounds.maxX : Number.NEGATIVE_INFINITY;
    let maxY = sketchBounds ? sketchBounds.maxY : Number.NEGATIVE_INFINITY;
    if (referenceBackdrop) {
      minX = Math.min(minX, referenceBackdrop.bounds.minX - 40);
      minY = Math.min(minY, referenceBackdrop.bounds.minY - 40);
      maxX = Math.max(maxX, referenceBackdrop.bounds.maxX + 40);
      maxY = Math.max(maxY, referenceBackdrop.bounds.maxY + 40);
    }
    if (!Number.isFinite(minX)) {
      const resetVp = { x: 0, y: 0, zoom: 1 };
      viewportRef.current = resetVp;
      setViewport(resetVp);
      return;
    }
    fitViewportToBounds({ minX, minY, maxX, maxY }, 1.2);
  }, [fitViewportToBounds, referenceBackdrop]);

  const handleFocusLane = useCallback(
    (lane: ReferenceLane) => {
      fitViewportToBounds(
        {
          minX: lane.x - 24,
          minY: lane.y - 24,
          maxX: lane.x + lane.width + 24,
          maxY: lane.y + lane.height + 24,
        },
        1.1,
      );
    },
    [fitViewportToBounds],
  );

  // ---- 鼠标滚轮以指针为中心缩放 + 按钮步进缩放 + 空格键临时拖动画布 ----
  const handleZoomStep = useCallback((factor: number) => {
    if (sessionRef.current.converting || sessionRef.current.idlePromptOpen) return;
    const stage = stageRef.current;
    const center = {
      x: (stage?.clientWidth || 1280) / 2,
      y: (stage?.clientHeight || 720) / 2,
    };
    const nextVp = zoomViewportAroundPoint(
      viewportRef.current,
      center,
      viewportRef.current.zoom * factor,
    );
    viewportRef.current = nextVp;
    setViewport(nextVp);
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (sessionRef.current.converting || sessionRef.current.idlePromptOpen) return;
      if (gestureRef.current.phase !== 'idle') return;
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const anchor: SketchPoint = {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      };
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 20;
      else if (e.deltaMode === 2) dy *= 400;
      if (!Number.isFinite(dy) || dy === 0) return;
      const clampedDy = Math.max(-240, Math.min(240, dy));
      const sensitivity = e.ctrlKey ? 0.01 : 0.0016;
      const factor = Math.exp(-clampedDy * sensitivity);
      const nextVp = zoomViewportAroundPoint(
        viewportRef.current,
        anchor,
        viewportRef.current.zoom * factor,
      );
      viewportRef.current = nextVp;
      setViewport(nextVp);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    const isTypingTarget = (el: EventTarget | null): boolean => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (e.key === 'Escape') {
        setEraserSliderOpen(false);
        return;
      }
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        spacePanningRef.current = true;
        setSpacePanning(true);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault();
          handleZoomStep(1.2);
        } else if (e.key === '-') {
          e.preventDefault();
          handleZoomStep(1 / 1.2);
        } else if (e.key === '0') {
          e.preventDefault();
          handleResetView();
        }
      }
    };
    const releaseSpace = () => {
      if (spacePanningRef.current) {
        spacePanningRef.current = false;
        setSpacePanning(false);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') releaseSpace();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseSpace);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', releaseSpace);
    };
  }, [handleResetView, handleZoomStep]);

  // ---- 载入已有流程图作为讨论底图 ----
  const refreshCanvasList = useCallback(async () => {
    setCanvasListLoading(true);
    setCanvasListError(null);
    try {
      const items = await listCanvases();
      setCanvasList(items.filter((c) => !c.archived));
    } catch (err) {
      const msg =
        err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
          ? err.message
          : '无法加载系统画布列表，可直接导入本地 JSON 文件';
      setCanvasListError(msg);
      setCanvasList([]);
    } finally {
      setCanvasListLoading(false);
    }
  }, []);

  const handleOpenLoaderModal = useCallback(() => {
    if (sessionRef.current.converting) return;
    flushPendingSlashNow();
    setLoaderPending(null);
    setLoaderModalOpen(true);
    void refreshCanvasList();
  }, [flushPendingSlashNow, refreshCanvasList]);

  const prepareLoadedProject = useCallback(
    (
      sourceKind: 'server' | 'json',
      canvasId: number | null,
      canvasName: string,
      project: MultiCanvasProject,
    ) => {
      const activeSheet =
        project.sheets.find((s) => s.id === project.activeSheetId) ?? project.sheets[0];
      if (!activeSheet) {
        showToast('该流程图不包含有效页签');
        return;
      }
      setLoaderPending({ sourceKind, canvasId, canvasName, project });
      setLoaderSheetId(activeSheet.id);
      setLoaderLaneIds(listSheetLanes(activeSheet).map((l) => l.id));
    },
    [showToast],
  );

  const handlePickServerCanvas = useCallback(
    async (item: CanvasListItem) => {
      setLoaderFetchingId(item.id);
      setCanvasListError(null);
      try {
        const full = await getCanvas(item.id);
        prepareLoadedProject('server', full.id, full.name, full.data);
      } catch (err) {
        const msg =
          err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : '读取画布详情失败，请检查登录状态或权限';
        setCanvasListError(msg);
      } finally {
        setLoaderFetchingId(null);
      }
    },
    [prepareLoadedProject],
  );

  const handleImportReferenceJsonFile = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = parseReferenceProjectJson(text);
        if (!parsed.ok) {
          setCanvasListError(parsed.message);
          return;
        }
        setCanvasListError(null);
        const name = parsed.project.name || file.name.replace(/\.json$/i, '');
        prepareLoadedProject('json', null, name, parsed.project);
      } catch {
        setCanvasListError('读取本地 JSON 文件失败');
      }
    },
    [prepareLoadedProject],
  );

  const handleConfirmLoadBackdrop = useCallback(() => {
    if (!loaderPending) return;
    const sheet =
      loaderPending.project.sheets.find((s) => s.id === loaderSheetId) ??
      loaderPending.project.sheets[0];
    const sheetLanes = sheet ? listSheetLanes(sheet) : [];
    const selectedSet =
      sheetLanes.length > 0 && loaderLaneIds.length > 0 && loaderLaneIds.length < sheetLanes.length
        ? new Set(loaderLaneIds)
        : null;
    const extracted = extractReferenceBackdrop(loaderPending.project, {
      sourceKind: loaderPending.sourceKind,
      canvasId: loaderPending.canvasId,
      canvasName: loaderPending.canvasName,
      sheetId: loaderSheetId,
      selectedLaneIds: selectedSet,
    });
    if (!extracted) {
      setCanvasListError('当前页签或所选泳道下无可见内容');
      return;
    }
    setReferenceBackdrop(extracted);
    setBackdropOpacity(1);
    setLoaderModalOpen(false);
    setLoaderPending(null);
    // 默认把画笔切到醒目朱红，方便在原流程图上做圈改批注
    setPenColor('#dc2626');
    fitViewportToBounds(
      {
        minX: extracted.bounds.minX - 36,
        minY: extracted.bounds.minY - 36,
        maxX: extracted.bounds.maxX + 36,
        maxY: extracted.bounds.maxY + 36,
      },
      1.1,
    );
    showToast(
      `已载入底图「${extracted.canvasName} · ${extracted.sheetName}」（${extracted.lanes.length} 泳道 / ${extracted.nodes.length} 节点），原图已锁定防误擦`,
    );
  }, [fitViewportToBounds, loaderLaneIds, loaderPending, loaderSheetId, showToast]);

  const handleCycleBackdropOpacity = useCallback(() => {
    setBackdropOpacity((prev) => {
      if (prev > 0.7) return 0.45;
      if (prev > 0.1) return 0;
      return 1;
    });
  }, []);

  // ---- 导出高清 PNG（存在底图时自动将原流程图+泳道与手绘圈改合成一张高清图） ----
  const handleExportPng = useCallback(async () => {
    flushPendingSlashNow();
    const res = await exportSketchToPng(docRef.current, {
      backdrop: referenceBackdrop,
      backdropOpacity,
    });
    if (res.ok) {
      showToast(
        res.retried
          ? `已降分辨率导出高清 PNG（${res.width}×${res.height}）`
          : referenceBackdrop && backdropOpacity > 0
            ? `已导出含原流程底图的合成 PNG（${res.width}×${res.height}）`
            : `已导出高清 PNG（${res.width}×${res.height}）`,
      );
    } else {
      showToast(res.message);
    }
    return res;
  }, [backdropOpacity, flushPendingSlashNow, referenceBackdrop, showToast]);

  // ---- 打开转正式画布确认窗 ----
  const handleOpenConvert = useCallback(() => {
    if (sessionRef.current.converting || authStatus === 'loading') return;
    flushPendingSlashNow();
    if (docRef.current.nodes.length === 0) {
      showToast('当前仅有自由涂鸦，无标准节点；请先画出流程节点，或直接导出 PNG 备查');
      return;
    }
    if (authStatus !== 'authenticated' || !user) {
      setLoginPurpose('convert');
      setLoginError(null);
      setLoginModalOpen(true);
      return;
    }
    openConvertModalWithDefaults();
  }, [authStatus, flushPendingSlashNow, openConvertModalWithDefaults, showToast, user]);

  // ---- 执行转正式画布（R4 闭环：记录 seq/epoch/sessionId/userId，在每个 await 边界复核有效性） ----
  const handleConfirmConvert = useCallback(
    async (skipPngBackup = false) => {
      if (sessionRef.current.converting) return;
      if (authRef.current.authStatus !== 'authenticated' || !authRef.current.user) {
        setConvertModalOpen(false);
        setLoginPurpose('convert');
        setLoginModalOpen(true);
        return;
      }

      const startSeq = ++convertRunSeqRef.current;
      const startEpoch = sessionRef.current.phase.epoch;
      const startSessionId = sessionRef.current.tabSessionId;
      const startUserId = authRef.current.user.id;

      const isSameSessionStillActive = () =>
        mountedRef.current &&
        convertRunSeqRef.current === startSeq &&
        sessionRef.current.phase.epoch === startEpoch &&
        sessionRef.current.tabSessionId === startSessionId;

      const isConvertContextStillValid = () =>
        isSameSessionStillActive() &&
        authRef.current.authStatus === 'authenticated' &&
        authRef.current.user?.id === startUserId;

      dispatchSession({ type: 'CONVERT_START' });
      setConvertError(null);
      setConvertPngFailed(false);

      const finalDoc: SketchDocument = {
        ...docRef.current,
        title: convertTitle.trim() || docRef.current.title,
      };
      docRef.current = finalDoc;
      setDoc(finalDoc);

      try {
        if (convertDownloadPng && !skipPngBackup) {
          const pngRes = await exportSketchToPng(finalDoc, {
            backdrop: referenceBackdrop,
            backdropOpacity,
          });
          if (!isConvertContextStillValid()) {
            // 二审 R4 + Claude R4 闭环：仅原会话仍有效（仅账号变化）时携带 epoch 复位 converting
            if (isSameSessionStillActive()) {
              dispatchSession({ type: 'CONVERT_FAIL', expectedEpoch: startEpoch });
            }
            return;
          }
          if (!pngRes.ok) {
            dispatchSession({ type: 'CONVERT_FAIL', expectedEpoch: startEpoch });
            setConvertPngFailed(true);
            setConvertError(`${pngRes.message}。已中止转正并保留原草稿，可重试或跳过备份直接转正。`);
            return;
          }
        }

        const payload = sketchDocToImportPayload(finalDoc);
        const imported = await importCanvas({
          name: payload.name,
          data: payload.data as unknown as Parameters<typeof importCanvas>[0]['data'],
        });
        if (!isConvertContextStillValid()) {
          if (isSameSessionStillActive()) {
            dispatchSession({ type: 'CONVERT_FAIL', expectedEpoch: startEpoch });
          }
          return;
        }
        const markedDoc: SketchDocument = {
          ...docRef.current,
          convertedCanvasId: imported.id,
          updatedAt: Date.now(),
        };
        docRef.current = markedDoc;
        setDoc(markedDoc);

        setConvertModalOpen(false);
        dispatchSession({
          type: 'CONVERT_SUCCESS',
          canvasId: imported.id,
          expectedEpoch: startEpoch,
        });
      } catch (err) {
        if (!isSameSessionStillActive()) return;
        dispatchSession({ type: 'CONVERT_FAIL', expectedEpoch: startEpoch });
        const msg =
          err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : '转为正式画布失败，请检查登录状态或网络后重试';
        setConvertError(msg);
      }
    },
    [backdropOpacity, convertDownloadPng, convertTitle, dispatchSession, referenceBackdrop],
  );

  // ---- 页内轻量登录提交 ----
  const handleLoginSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (loginSubmitting) return;
      setLoginSubmitting(true);
      setLoginError(null);
      try {
        await login(loginUsername.trim(), loginPassword);
        setLoginUsername('');
        setLoginPassword('');
        setLoginModalOpen(false);
        if (loginPurpose === 'convert') {
          openConvertModalWithDefaults();
        } else if (loginPurpose === 'load_backdrop') {
          setLoaderModalOpen(true);
          void refreshCanvasList();
        } else {
          showToast('已切换登录账号');
        }
      } catch (err) {
        const msg =
          err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : '账号或密码不正确，请重试';
        setLoginError(msg);
      } finally {
        setLoginPassword('');
        setLoginSubmitting(false);
      }
    },
    [
      login,
      loginPassword,
      loginPurpose,
      loginSubmitting,
      loginUsername,
      openConvertModalWithDefaults,
      refreshCanvasList,
      showToast,
    ],
  );

  // ---- 派生渲染几何（R11：仅渲染层叠加拖拽预览坐标，保持 docRef 已提交态纯净） ----
  const displayNodes = useMemo(() => {
    if (!dragPreview) return doc.nodes;
    return doc.nodes.map((n) =>
      n.id === dragPreview.nodeId ? { ...n, x: dragPreview.x, y: dragPreview.y } : n,
    );
  }, [doc.nodes, dragPreview]);

  const renderedEdges = useMemo(() => {
    const nodeMap = new Map<string, SketchNode>();
    for (const n of displayNodes) nodeMap.set(n.id, n);
    return doc.edges
      .map((edge) => {
        const src = nodeMap.get(edge.sourceId);
        const tgt = nodeMap.get(edge.targetId);
        if (!src || !tgt) return null;
        return {
          edge,
          geom: computeEdgeGeometry(src, tgt, edge.sourceSide, edge.targetSide),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [displayNodes, doc.edges]);

  const draftWorldPoints = useMemo(
    () => draftPoints.map((p) => screenToWorld(p, viewport)),
    [draftPoints, viewport],
  );

  const erasePreview = useMemo(() => {
    if (toolMode !== 'erase' || draftWorldPoints.length === 0) return null;
    return computeEraseTargets(doc, draftWorldPoints, viewport.zoom, eraserRadius);
  }, [doc, draftWorldPoints, eraserRadius, toolMode, viewport.zoom]);

  const discussionSummary = useMemo(() => {
    if (!referenceBackdrop) return null;
    return computeDiscussionChangeSummary(referenceBackdrop, doc);
  }, [doc, referenceBackdrop]);

  // 泳道吸顶表头：纵向滚动使原泳道顶部移出视口上方时，在顶部边缘常驻显示对应泳道名
  const stickyLanes = useMemo(() => {
    if (!referenceBackdrop || backdropOpacity <= 0 || referenceBackdrop.lanes.length === 0) {
      return [];
    }
    const items: Array<{ id: string; name: string; left: number; width: number; bgColor: string }> =
      [];
    for (const lane of referenceBackdrop.lanes) {
      const topScreen = lane.y * viewport.zoom + viewport.y;
      const bottomScreen = (lane.y + lane.height) * viewport.zoom + viewport.y;
      if (topScreen < 56 && bottomScreen > 120) {
        items.push({
          id: lane.id,
          name: lane.name,
          left: roundCoord(lane.x * viewport.zoom + viewport.x),
          width: roundCoord(lane.width * viewport.zoom),
          bgColor: lane.bgColor,
        });
      }
    }
    return items;
  }, [backdropOpacity, referenceBackdrop, viewport.x, viewport.y, viewport.zoom]);

  const loaderActiveSheet = useMemo(() => {
    if (!loaderPending) return null;
    return (
      loaderPending.project.sheets.find((s) => s.id === loaderSheetId) ??
      loaderPending.project.sheets[0] ??
      null
    );
  }, [loaderPending, loaderSheetId]);

  const loaderAvailableLanes = useMemo(
    () => (loaderActiveSheet ? listSheetLanes(loaderActiveSheet) : []),
    [loaderActiveSheet],
  );

  const accountShort =
    authStatus === 'authenticated' && user
      ? user.nickname?.trim() || user.username
      : '未登录';
  const accountDisplay =
    authStatus === 'authenticated' && user
      ? user.nickname?.trim() || user.username
      : '未登录（匿名白板）';

  const saveBadge = useMemo(() => {
    if (session.converting) return { cls: 'warn', text: '转正中…' };
    if (session.phase.kind === 'checking_auth') return { cls: 'warn', text: '校验中…' };
    if (session.phase.kind === 'awaiting_choice') {
      return {
        cls: 'warn',
        text: session.phase.reason === 'takeover' ? '冲突暂停' : '待选择',
      };
    }
    if (session.saveState === 'failed') return { cls: 'err', text: '暂存失败' };
    if (session.saveState === 'dirty') return { cls: 'warn', text: '待保存…' };
    if (session.saveState === 'saved') return { cls: 'ok', text: '已暂存' };
    return { cls: '', text: '空白' };
  }, [session.converting, session.phase, session.saveState]);

  const isEmpty = isDocumentEmpty(doc);
  const hasAnyBanner =
    session.convertedBannerCanvasId !== null ||
    (session.pendingClearRemoval !== null && session.saveState === 'failed') ||
    Boolean(session.corruptNotice) ||
    session.phase.kind === 'awaiting_choice';

  return (
    <div className="touch-sketch-root">
      {/* 100% 满屏画布外层容器（R6 闭环：所有悬浮岛、横幅、气泡与工具栏均位于 ts-stage 之外，物理杜绝指针冒泡） */}
      <div className="ts-canvas-shell">
        <div
          ref={stageRef}
          className={`ts-stage mode-${toolMode}${spacePanning ? ' space-panning' : ''}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => finishPointer(e, 'pointerup')}
          onPointerCancel={(e) => finishPointer(e, 'pointercancel')}
          onLostPointerCapture={(e) => finishPointer(e, 'lostpointercapture')}
        >
          {isEmpty && !referenceBackdrop && draftPoints.length === 0 && !pendingPreview && (
            <div className="ts-empty-hint">
              <h2>直接在大屏上手绘流程草稿</h2>
              <p>画方框 → 步骤 · 画菱形 → 判断 · 画圆/椭圆 → 开始/结束 · 框间划线 → 箭头连线</p>
              <p>也可点击右上角「载入流程图」直接把已有泳道图垫作只读底图进行圈改讨论</p>
            </div>
          )}

          <svg className="ts-svg" aria-label="会议室触控手绘白板">
            <g transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.zoom})`}>
              {/* 底层：锁定只读的原流程图讨论底图（含完整泳道、节点现状与连线，橡皮擦绝不误删） */}
              {referenceBackdrop && backdropOpacity > 0 && (
                <g
                  id="reference-flow-backdrop"
                  opacity={backdropOpacity}
                  pointerEvents="none"
                >
                  {/* 泳道层 */}
                  {referenceBackdrop.lanes.map((lane) => {
                    const headerH = Math.min(40, Math.max(28, Math.round(lane.height * 0.08)));
                    return (
                      <g key={lane.id}>
                        <rect
                          x={lane.x}
                          y={lane.y}
                          width={lane.width}
                          height={lane.height}
                          fill={lane.bgColor}
                          stroke="#cbd5e1"
                          strokeWidth={1.5}
                        />
                        <rect
                          x={lane.x}
                          y={lane.y}
                          width={lane.width}
                          height={headerH}
                          fill="rgba(15, 23, 42, 0.04)"
                          stroke="#cbd5e1"
                          strokeWidth={1}
                        />
                        <text
                          x={roundCoord(lane.x + lane.width / 2)}
                          y={roundCoord(lane.y + headerH / 2 + 5)}
                          textAnchor="middle"
                          fontSize={14}
                          fontWeight={700}
                          fill="#334155"
                        >
                          {lane.name}
                        </text>
                      </g>
                    );
                  })}

                  {/* 分组层 */}
                  {referenceBackdrop.groups.map((grp) => (
                    <g key={grp.id}>
                      <rect
                        x={grp.x}
                        y={grp.y}
                        width={grp.width}
                        height={grp.height}
                        rx={10}
                        ry={10}
                        fill="rgba(241, 245, 249, 0.45)"
                        stroke="#94a3b8"
                        strokeWidth={1.5}
                        strokeDasharray="6 4"
                      />
                      <text
                        x={roundCoord(grp.x + 12)}
                        y={roundCoord(grp.y + 20)}
                        fontSize={12}
                        fontWeight={600}
                        fill="#475569"
                      >
                        {grp.name}
                      </text>
                    </g>
                  ))}

                  {/* 原图连线层 */}
                  {referenceBackdrop.edges.map((edge) => {
                    const pillW = edge.label
                      ? Math.max(28, Math.min(140, edge.label.length * 12 + 12))
                      : 0;
                    return (
                      <g key={edge.id}>
                        <path
                          d={edge.pathD}
                          fill="none"
                          stroke={edge.strokeColor}
                          strokeWidth={1.8}
                          strokeDasharray={edge.dashed ? '6 4' : undefined}
                          strokeLinecap="round"
                        />
                        <polygon
                          points={formatPolylinePoints(edge.arrowPolygon)}
                          fill={edge.strokeColor}
                        />
                        {edge.label && edge.labelPos && (
                          <>
                            <rect
                              x={roundCoord(edge.labelPos.x - pillW / 2)}
                              y={roundCoord(edge.labelPos.y - 10)}
                              width={pillW}
                              height={20}
                              rx={4}
                              fill="#ffffff"
                              stroke="#e2e8f0"
                              strokeWidth={1}
                            />
                            <text
                              x={edge.labelPos.x}
                              y={roundCoord(edge.labelPos.y + 4)}
                              textAnchor="middle"
                              fontSize={11.5}
                              fill="#475569"
                            >
                              {edge.label}
                            </text>
                          </>
                        )}
                      </g>
                    );
                  })}

                  {/* 原图节点层 */}
                  {referenceBackdrop.nodes.map((node) => {
                    const st = resolveReferenceNodeStyle(node);
                    const lines = wrapReferenceLabel(node.name, node.width);
                    const cx = roundCoord(node.x + node.width / 2);
                    const cy = roundCoord(node.y + node.height / 2);
                    return (
                      <g key={node.id} opacity={node.isDeprecated ? 0.5 : 1}>
                        {node.type === 'decision' ? (
                          <polygon
                            points={formatPolylinePoints(getNodeDiamondPoints(node))}
                            fill={st.fill}
                            stroke={st.stroke}
                            strokeWidth={2}
                            strokeDasharray={st.strokeDasharray}
                            strokeLinejoin="round"
                          />
                        ) : node.type === 'terminator' ? (
                          <rect
                            x={node.x}
                            y={node.y}
                            width={node.width}
                            height={node.height}
                            rx={roundCoord(Math.min(node.width, node.height) / 2)}
                            ry={roundCoord(Math.min(node.width, node.height) / 2)}
                            fill={st.fill}
                            stroke={st.stroke}
                            strokeWidth={2}
                            strokeDasharray={st.strokeDasharray}
                          />
                        ) : node.type !== 'text' ? (
                          <rect
                            x={node.x}
                            y={node.y}
                            width={node.width}
                            height={node.height}
                            rx={8}
                            ry={8}
                            fill={st.fill}
                            stroke={st.stroke}
                            strokeWidth={2}
                            strokeDasharray={st.strokeDasharray}
                          />
                        ) : null}
                        {lines.map((line, idx) => (
                          <text
                            key={idx}
                            x={cx}
                            y={
                              lines.length === 1
                                ? roundCoord(cy + 4.5)
                                : roundCoord(cy - 3 + idx * 15)
                            }
                            textAnchor="middle"
                            fontSize={12.5}
                            fontWeight={600}
                            fill={st.textColor}
                            textDecoration={node.isDeprecated ? 'line-through' : undefined}
                          >
                            {line}
                          </text>
                        ))}
                      </g>
                    );
                  })}
                </g>
              )}

              {/* 连线层 */}
              <g>
                {renderedEdges.map(({ edge, geom }) => {
                  const erasingEdge = erasePreview?.edgeIds.has(edge.id) ?? false;
                  return (
                    <g key={edge.id} opacity={erasingEdge ? 0.22 : 1}>
                      <path
                        d={geom.pathD}
                        fill="none"
                        stroke={erasingEdge ? '#dc2626' : '#475569'}
                        strokeWidth={2.5}
                        strokeLinecap="round"
                      />
                      <polygon
                        points={formatPolylinePoints(geom.arrowPolygon)}
                        fill={erasingEdge ? '#dc2626' : '#475569'}
                      />
                    </g>
                  );
                })}
              </g>

              {/* 节点层 + 框内手写局部墨迹 */}
              <g>
                {displayNodes.map((node) => {
                const hasInk = node.inkStrokes.length > 0;
                const cx = node.x + node.width / 2;
                const cy = node.y + node.height / 2;
                const labelY = hasInk ? node.y + 18 : cy + 5;
                const erasingNode = erasePreview?.nodeIds.has(node.id) ?? false;
                return (
                  <g key={node.id} opacity={erasingNode ? 0.22 : 1}>
                    {node.type === 'decision' ? (
                      <polygon
                        points={formatPolylinePoints(getNodeDiamondPoints(node))}
                        fill="#fffbeb"
                        stroke={erasingNode ? '#dc2626' : '#d97706'}
                        strokeWidth={2.5}
                        strokeLinejoin="round"
                      />
                    ) : node.type === 'terminator' ? (
                      <rect
                        x={node.x}
                        y={node.y}
                        width={node.width}
                        height={node.height}
                        rx={Math.min(node.width, node.height) / 2}
                        ry={Math.min(node.width, node.height) / 2}
                        fill={node.subType === 'end' ? '#fef2f2' : '#f0fdf4'}
                        stroke={erasingNode ? '#dc2626' : node.subType === 'end' ? '#dc2626' : '#16a34a'}
                        strokeWidth={2.5}
                      />
                    ) : (
                      <rect
                        x={node.x}
                        y={node.y}
                        width={node.width}
                        height={node.height}
                        rx={10}
                        ry={10}
                        fill="#ffffff"
                        stroke={erasingNode ? '#dc2626' : '#0f766e'}
                        strokeWidth={2.5}
                      />
                    )}

                    <text
                      x={cx}
                      y={labelY}
                      textAnchor="middle"
                      fontSize={hasInk ? 12 : 15}
                      fontWeight={600}
                      fill={
                        node.type === 'decision'
                          ? '#92400e'
                          : node.type === 'terminator'
                            ? node.subType === 'end'
                              ? '#991b1b'
                              : '#166534'
                            : '#1f2937'
                      }
                      opacity={hasInk ? 0.55 : 0.92}
                    >
                      {node.label}
                    </text>

                    <g transform={`translate(${node.x} ${node.y})`}>
                      {node.inkStrokes.map((s) => {
                        const split = erasePreview?.nodeInkSplits.get(s.id);
                        if (split) {
                          return (
                            <g key={s.id}>
                              {split.keptSegments.map((seg, idx) => (
                                <polyline
                                  key={`k-${idx}`}
                                  points={formatPolylinePoints(seg)}
                                  fill="none"
                                  stroke={s.color}
                                  strokeWidth={s.width}
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              ))}
                              {split.erasedSegments.map((seg, idx) => (
                                <polyline
                                  key={`e-${idx}`}
                                  points={formatPolylinePoints(seg)}
                                  fill="none"
                                  stroke="#dc2626"
                                  strokeWidth={s.width}
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  opacity={0.22}
                                />
                              ))}
                            </g>
                          );
                        }
                        return (
                          <polyline
                            key={s.id}
                            points={formatPolylinePoints(s.points)}
                            fill="none"
                            stroke={s.color}
                            strokeWidth={s.width}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        );
                      })}
                    </g>
                  </g>
                );
              })}
            </g>

            {/* 自由墨迹层 */}
            <g>
              {doc.freeStrokes.map((s) => {
                const split = erasePreview?.freeStrokeSplits.get(s.id);
                if (split) {
                  return (
                    <g key={s.id}>
                      {split.keptSegments.map((seg, idx) => (
                        <polyline
                          key={`k-${idx}`}
                          points={formatPolylinePoints(seg)}
                          fill="none"
                          stroke={s.color}
                          strokeWidth={s.width}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      ))}
                      {split.erasedSegments.map((seg, idx) => (
                        <polyline
                          key={`e-${idx}`}
                          points={formatPolylinePoints(seg)}
                          fill="none"
                          stroke="#dc2626"
                          strokeWidth={s.width}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          opacity={0.22}
                        />
                      ))}
                    </g>
                  );
                }
                return (
                  <polyline
                    key={s.id}
                    points={formatPolylinePoints(s.points)}
                    fill="none"
                    stroke={s.color}
                    strokeWidth={s.width}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                );
              })}
            </g>

            {/* 500ms 挂起斜杠首笔预览 */}
            {pendingPreview && (
              <polyline
                points={formatPolylinePoints(pendingPreview.points)}
                fill="none"
                stroke="#dc2626"
                strokeWidth={pendingPreview.width}
                strokeDasharray="6 4"
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={0.75}
              />
            )}

            {/* 当前正在书写或擦除的实时轨迹 */}
            {draftWorldPoints.length > 0 &&
              (toolMode === 'erase' ? (
                <g pointerEvents="none">
                  <polyline
                    points={formatPolylinePoints(draftWorldPoints)}
                    fill="none"
                    stroke="rgba(220, 38, 38, 0.30)"
                    strokeWidth={(eraserRadius * 2) / viewport.zoom}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <circle
                    cx={draftWorldPoints[draftWorldPoints.length - 1].x}
                    cy={draftWorldPoints[draftWorldPoints.length - 1].y}
                    r={eraserRadius / viewport.zoom}
                    fill="rgba(220, 38, 38, 0.14)"
                    stroke="#dc2626"
                    strokeWidth={1.5 / viewport.zoom}
                  />
                </g>
              ) : (
                <polyline
                  points={formatPolylinePoints(draftWorldPoints)}
                  fill="none"
                  stroke={penColor}
                  strokeWidth={DEFAULT_STROKE_WIDTH}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ))}
          </g>
        </svg>
        </div>

        {/* 顶部左右双轻量悬浮岛（中间留白透出 100% 画布） */}
        <header className="ts-hud-top" aria-label="白板顶部控制区">
          <div className="ts-island ts-hud-left">
            <button
              type="button"
              className="ts-icon-btn"
              title="返回主画布"
              aria-label="返回主画布"
              disabled={session.converting}
              onClick={() => navigate('/')}
            >
              ←
            </button>
            <input
              type="text"
              className="ts-title-input"
              value={doc.title}
              disabled={session.converting || session.idlePromptOpen}
              placeholder="手绘草稿标题…"
              maxLength={200}
              onChange={(e) => {
                const nextTitle = e.target.value;
                commitDocMutation((prev) => ({ ...prev, title: nextTitle }), false);
              }}
            />
            <span className={`ts-save-pill ${saveBadge.cls}`} title={`保存状态：${saveBadge.text}`}>
              <span className="ts-save-dot" aria-hidden="true" />
              <span>{saveBadge.text}</span>
            </span>
          </div>

          <div className="ts-island ts-hud-right">
            <button
              type="button"
              className={`ts-btn ${referenceBackdrop ? 'ts-btn-active-soft' : ''}`}
              disabled={session.converting}
              title="将已有正式流程图或本地 JSON 载入为锁定讨论底图"
              onClick={handleOpenLoaderModal}
            >
              {referenceBackdrop ? '切换底图' : '载入流程图'}
            </button>
            <button
              type="button"
              className="ts-btn"
              disabled={(isEmpty && !referenceBackdrop) || session.converting}
              onClick={() => void handleExportPng()}
            >
              导出 PNG
            </button>
            <button
              type="button"
              className="ts-btn primary"
              disabled={doc.nodes.length === 0 || session.converting || authStatus === 'loading'}
              title={
                authStatus === 'loading'
                  ? '正在核验当前登录状态…'
                  : doc.nodes.length === 0
                    ? '请先绘制至少一个流程节点'
                    : '转为正式私有画布'
              }
              onClick={handleOpenConvert}
            >
              {session.converting
                ? '转正中…'
                : authStatus === 'loading'
                  ? '核验中…'
                  : '转为正式画布'}
            </button>

            <span className="ts-hud-sep" aria-hidden="true" />

            <button
              type="button"
              className="ts-btn ts-account-btn"
              disabled={session.converting}
              title={`当前账号：${accountDisplay}（点击${authStatus === 'authenticated' ? '切换' : '登录'}）`}
              onClick={() => {
                setLoginPurpose('switch');
                setLoginError(null);
                setLoginModalOpen(true);
              }}
            >
              <span className="ts-account-name">{accountShort}</span>
              <span className="ts-account-act">
                {authStatus === 'authenticated' ? '切换' : '登录'}
              </span>
            </button>
            <button
              type="button"
              className="ts-btn danger"
              disabled={session.converting}
              title="结束会议 / 清空大屏"
              aria-label="结束会议 / 清空大屏"
              onClick={openClearConfirmModal}
            >
              清空大屏
            </button>
          </div>
        </header>

        {/* 按需轻浮横幅栈（无横幅时不占任何空间） */}
        {hasAnyBanner && (
          <div className="ts-banner-stack">
            {session.convertedBannerCanvasId !== null && (
              <div className="ts-banner info">
                <span>
                  此草稿已转为正式私有画布（#{session.convertedBannerCanvasId}），可继续修改，或点击右上角「清空大屏」新建。
                </span>
                <div className="ts-banner-actions">
                  <button
                    type="button"
                    className="ts-btn primary"
                    onClick={() => navigate(`/?canvasId=${session.convertedBannerCanvasId}`)}
                  >
                    前往正式画布
                  </button>
                </div>
              </div>
            )}

            {session.pendingClearRemoval && session.saveState === 'failed' && (
              <div className="ts-banner err">
                <span>上次清空本机旧白板存档未能完成，为防跨场残留请重试清空：</span>
                <div className="ts-banner-actions">
                  <button
                    type="button"
                    className="ts-btn danger"
                    onClick={() => {
                      const pr = sessionRef.current.pendingClearRemoval;
                      if (!pr) return;
                      const blank = createBlankDocument(
                        pr.expectedSessionId,
                        docRef.current.sessionOwnerId,
                      );
                      performStorageSync(
                        pr.scope === 'all_storage',
                        blank,
                        pr.expectedSessionId,
                        pr.hadOwnedRecord,
                        true,
                      );
                    }}
                  >
                    重试清空本机旧档
                  </button>
                </div>
              </div>
            )}

            {session.corruptNotice && (
              <div className="ts-banner err">
                <span>{session.corruptNotice}</span>
                <button
                  type="button"
                  className="ts-btn"
                  onClick={() => dispatchSession({ type: 'DISMISS_CORRUPT_NOTICE' })}
                >
                  知道了
                </button>
              </div>
            )}

            {session.phase.kind === 'awaiting_choice' && (
              <div className="ts-banner warn">
                <span>
                  {session.phase.reason === 'takeover'
                    ? '检测到另一窗口已更新或清空本机白板存档，已暂停本窗口自动保存：'
                    : session.phase.reason === 'corrupt'
                      ? '检测到本机旧存档已损坏或版本不兼容，已暂停自动覆盖；可覆盖旧档以保存当前新稿：'
                      : session.remoteDraftPreview
                        ? `检测到本机留存的上一场白板草稿（${session.remoteDraftPreview.nodes.length} 个节点、${session.remoteDraftPreview.freeStrokes.length} 笔涂鸦）：`
                        : '本机旧存档已被其他窗口删除或不可用，当前新画内容已保留在内存中：'}
                </span>
                <div className="ts-banner-actions">
                  {session.remoteDraftPreview && (
                    <button
                      type="button"
                      className="ts-btn primary"
                      disabled={session.converting}
                      onClick={() =>
                        dispatchSession({
                          type: 'BANNER_RESTORE_REMOTE',
                          latestSaved: readSketchStorage(getBrowserLocalStorage()),
                          authStatus,
                          authUserId: user?.id ?? null,
                          nowWallMs: Date.now(),
                        })
                      }
                    >
                      {session.phase.reason === 'takeover' ? '放弃本窗口并加载最新存档' : '继续上次草稿'}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`ts-btn ${!session.remoteDraftPreview ? 'primary' : ''}`}
                    disabled={session.converting}
                    onClick={() =>
                      dispatchSession({
                        type: 'BANNER_KEEP_CURRENT_AND_OVERWRITE',
                        isDocEmpty: isDocumentEmpty(docRef.current),
                        hasPendingSlash: pendingSlashRef.current !== null,
                        nowWallMs: Date.now(),
                      })
                    }
                  >
                    {session.phase.reason === 'takeover' ? '覆盖并保留本窗口草稿' : '保留当前新稿并覆盖旧档'}
                  </button>
                  {(session.phase.reason === 'takeover' || session.phase.reason === 'corrupt') &&
                    !isEmpty && (
                      <button type="button" className="ts-btn" onClick={() => void handleExportPng()}>
                        先导出 PNG 备份
                      </button>
                    )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 泳道吸顶表头层（纵向滚出原泳道表头时自动贴顶常驻） */}
        {stickyLanes.length > 0 && (
          <div className="ts-sticky-lanes" aria-hidden="true">
            {stickyLanes.map((sl) => (
              <div
                key={sl.id}
                className="ts-sticky-lane-chip"
                style={{
                  left: sl.left,
                  width: Math.max(72, sl.width),
                  backgroundColor: sl.bgColor,
                }}
              >
                {sl.name}
              </div>
            ))}
          </div>
        )}

        {/* 讨论底图悬浮控制胶囊（底图透明度切换 + 泳道快跳 + 改动位置清单 + 移除） */}
        {referenceBackdrop && (
          <div
            className={`ts-backdrop-bar ${feedback ? 'with-feedback' : ''}`}
            role="region"
            aria-label="讨论底图控制条"
          >
            <span className="ts-backdrop-title" title={`${referenceBackdrop.canvasName} · ${referenceBackdrop.sheetName}`}>
              底图：{referenceBackdrop.canvasName}
              {referenceBackdrop.sheetName ? ` · ${referenceBackdrop.sheetName}` : ''}
            </span>
            <span className="ts-hud-sep" aria-hidden="true" />
            <button
              type="button"
              className="ts-mini-btn"
              title="切换底图透明度（原图 100% / 描红 45% / 隐藏 0%）"
              onClick={handleCycleBackdropOpacity}
            >
              {backdropOpacity > 0.7 ? '原图 100%' : backdropOpacity > 0.1 ? '描红 45%' : '底图已隐藏'}
            </button>

            {referenceBackdrop.lanes.length >= 2 && (
              <>
                <span className="ts-hud-sep" aria-hidden="true" />
                <div className="ts-lane-jumps" aria-label="泳道快速定位">
                  {referenceBackdrop.lanes.map((lane) => (
                    <button
                      key={lane.id}
                      type="button"
                      className="ts-lane-chip"
                      style={{ backgroundColor: lane.bgColor }}
                      title={`快速聚焦到「${lane.name}」泳道`}
                      onClick={() => handleFocusLane(lane)}
                    >
                      {lane.name}
                    </button>
                  ))}
                </div>
              </>
            )}

            <span className="ts-hud-sep" aria-hidden="true" />
            <button
              type="button"
              className="ts-mini-btn accent"
              onClick={() => setSummaryModalOpen(true)}
            >
              改动清单
              {discussionSummary &&
                discussionSummary.totalAnnotations + discussionSummary.totalAddedNodes > 0 && (
                  <span className="ts-mini-count">
                    {discussionSummary.totalAnnotations + discussionSummary.totalAddedNodes}
                  </span>
                )}
            </button>
            <button
              type="button"
              className="ts-mini-btn danger"
              title="移除底图（保留你的全部手绘批注与新增节点）"
              aria-label="移除底图"
              onClick={() => {
                setReferenceBackdrop(null);
                setBackdropOpacity(1);
                setSummaryModalOpen(false);
                showToast('已移除底图，手绘批注已保留');
              }}
            >
              ×
            </button>
          </div>
        )}

        {/* 4 秒纠错气泡（贴底部居中，与左侧竖排工具栏零遮挡） */}
        {feedback && (
          <div className="ts-feedback-bubble" role="status">
            <span className="ts-feedback-label">{feedback.summary}</span>
            {feedback.kind === 'recognized_node' && (
              <>
                {BUBBLE_NODE_TYPES.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    className={`ts-chip-btn ${feedback.nodeType === item.type && (item.type !== 'terminator' || feedback.subType === item.subType) ? 'active' : ''}`}
                    onClick={() => handleBubbleChangeNodeType(item.type, item.subType)}
                  >
                    {item.label}
                  </button>
                ))}
                <button
                  type="button"
                  className="ts-chip-btn"
                  onClick={() => handleBubbleConvertToStroke(Boolean(feedback.originNodeId))}
                >
                  {feedback.originNodeId ? '改为框内手写' : '保留原墨迹'}
                </button>
              </>
            )}
            <button type="button" className="ts-chip-btn" onClick={handleBubbleUndo}>
              撤销
            </button>
          </div>
        )}

        {/* 轻提示 Toast */}
        {toastMsg && (
          <div className="ts-toast" role="status">
            {toastMsg}
          </div>
        )}

        {/* 左侧竖排绘图工具栏（彻底腾空底部画布空间，支持一键收起） */}
        {toolbarCollapsed ? (
          <button
            type="button"
            className="ts-toolbar-pill"
            title="展开左侧绘图工具栏"
            aria-label="展开左侧绘图工具栏"
            onClick={() => setToolbarCollapsed(false)}
          >
            <span className="ts-pill-dot" aria-hidden="true" />
            <span>{TOOL_MODES.find((m) => m.id === toolMode)?.label ?? '工具'}</span>
            <span aria-hidden="true">▸</span>
          </button>
        ) : (
          <div className="ts-toolbar-left-wrap">
            <div className="ts-toolbar ts-toolbar-vertical" role="toolbar" aria-label="白板工具栏">
              <div className="ts-tool-group-v">
                {TOOL_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`ts-tool-btn ${toolMode === m.id ? 'active' : ''}`}
                    title={m.title}
                    disabled={session.converting}
                    onClick={() => {
                      flushPendingSlashNow();
                      if (m.id === 'erase' && toolMode === 'erase') {
                        setEraserSliderOpen((open) => !open);
                      } else {
                        setToolMode(m.id);
                        setEraserSliderOpen(false);
                      }
                    }}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <div className="ts-divider-h" />

              {toolMode === 'erase' ? (
                <div className="ts-tool-group-v ts-eraser-sizes-v" aria-label="橡皮擦大小">
                  {ERASER_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      className={`ts-eraser-preset ${eraserRadius === p.radius ? 'active' : ''}`}
                      title={`橡皮擦：${p.label}（${p.radius}px）`}
                      aria-label={`橡皮擦${p.label}`}
                      disabled={session.converting}
                      onClick={() => {
                        setEraserRadius(p.radius);
                        setEraserSliderOpen(false);
                      }}
                    >
                      <span
                        className="ts-eraser-dot"
                        style={{ width: Math.min(18, p.dot), height: Math.min(18, p.dot) }}
                        aria-hidden="true"
                      />
                      <span>{p.label}</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`ts-eraser-fine-btn ${eraserSliderOpen ? 'active' : ''}`}
                    title="点击展开或收起橡皮擦像素细调滑块"
                    aria-label="细调橡皮擦大小"
                    aria-expanded={eraserSliderOpen}
                    disabled={session.converting}
                    onClick={() => setEraserSliderOpen((open) => !open)}
                  >
                    {eraserRadius}px
                  </button>
                </div>
              ) : (
                <div className="ts-tool-group-v" aria-label="画笔颜色">
                  {PEN_COLORS.map((c) => (
                    <button
                      key={c.hex}
                      type="button"
                      className={`ts-color-dot ${penColor === c.hex ? 'active' : ''}`}
                      title={c.label}
                      aria-label={c.label}
                      disabled={session.converting}
                      onClick={() => setPenColor(c.hex)}
                    >
                      <span className="ts-color-swatch" style={{ background: c.hex }} />
                    </button>
                  ))}
                </div>
              )}

              <div className="ts-divider-h" />

              <div className="ts-tool-group-v">
                <button
                  type="button"
                  className="ts-tool-btn"
                  disabled={undoStack.length === 0 || session.converting}
                  onClick={handleUndo}
                >
                  撤销
                </button>
                <button
                  type="button"
                  className="ts-tool-btn"
                  disabled={redoStack.length === 0 || session.converting}
                  onClick={handleRedo}
                >
                  重做
                </button>
              </div>

              <div className="ts-divider-h" />

              <div className="ts-tool-group-v">
                <div className="ts-zoom-pair" aria-label="画布缩放">
                  <button
                    type="button"
                    className="ts-zoom-step-btn"
                    disabled={session.converting || viewport.zoom <= SKETCH_ZOOM_MIN + 0.001}
                    title="缩小画布（也可用鼠标滚轮）"
                    aria-label="缩小画布"
                    onClick={() => handleZoomStep(1 / 1.25)}
                  >
                    −
                  </button>
                  <button
                    type="button"
                    className="ts-zoom-step-btn"
                    disabled={session.converting || viewport.zoom >= SKETCH_ZOOM_MAX - 0.001}
                    title="放大画布（也可用鼠标滚轮）"
                    aria-label="放大画布"
                    onClick={() => handleZoomStep(1.25)}
                  >
                    +
                  </button>
                </div>
                <button
                  type="button"
                  className="ts-tool-btn ts-zoom-btn"
                  disabled={session.converting}
                  title="点击自适应居中显示全部内容（Ctrl+0）"
                  onClick={handleResetView}
                >
                  {Math.round(viewport.zoom * 100)}%
                </button>
                <button
                  type="button"
                  className="ts-tool-btn ts-collapse-btn"
                  title="收起左侧工具栏"
                  aria-label="收起左侧工具栏"
                  onClick={() => {
                    setEraserSliderOpen(false);
                    setToolbarCollapsed(true);
                  }}
                >
                  ◂
                </button>
              </div>
            </div>

            {/* 按需展开的橡皮擦细调滑块（默认收起，落笔擦除或点预设后自动关闭） */}
            {toolMode === 'erase' && eraserSliderOpen && (
              <div className="ts-eraser-pop" aria-label="微调橡皮擦大小">
                <input
                  type="range"
                  className="ts-eraser-slider"
                  aria-label="微调橡皮擦半径"
                  min={6}
                  max={44}
                  step={2}
                  value={eraserRadius}
                  disabled={session.converting}
                  onChange={(e) => setEraserRadius(Number(e.target.value))}
                />
                <span className="ts-eraser-readout">{eraserRadius}px</span>
                <button
                  type="button"
                  className="ts-eraser-pop-close"
                  title="收起滑块"
                  aria-label="收起橡皮擦滑块"
                  onClick={() => setEraserSliderOpen(false)}
                >
                  ×
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 30 分钟空闲确认遮罩（覆盖全部恢复态） */}
      {session.idlePromptOpen && (
        <div className="ts-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ts-modal">
            <h3>是否仍为同一场会议？</h3>
            <p>
              白板已闲置超过 30 分钟（或系统刚刚待机唤醒）。为防会议室共享大屏串场，请确认当前状态：
            </p>
            <div className="ts-modal-actions">
              <button
                type="button"
                className="ts-btn primary"
                onClick={() => dispatchSession({ type: 'IDLE_CONTINUE', nowWallMs: Date.now() })}
              >
                继续本场会议
              </button>
              <button
                type="button"
                className="ts-btn danger"
                disabled={session.converting}
                onClick={openClearConfirmModal}
              >
                结束上一场并清空大屏
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 归属感知清场确认弹窗 */}
      {session.clearConfirmMode !== 'none' && (
        <div className="ts-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ts-modal">
            <h3>结束会议并清空大屏</h3>
            {session.clearConfirmMode === 'has_other_session' ? (
              <p>
                检测到<strong>本机还有另一窗口的新建白板草稿</strong>。请选择仅清空当前窗口，还是一并清除本机全部白板草稿：
              </p>
            ) : (
              <p>确认清空当前白板全部节点与手写草稿？清空前如需留存，可先取消并点击「导出 PNG」。</p>
            )}
            {authStatus === 'loading' ? (
              <p className="ts-error-text" style={{ color: '#92400e' }}>
                正在核验登录状态，请稍候再确认清场（避免漏退上一场账号）。
              </p>
            ) : (
              authStatus === 'authenticated' &&
              user && (
                <label className="ts-checkbox-row">
                  <input
                    type="checkbox"
                    checked={clearAlsoLogout}
                    onChange={(e) => setClearAlsoLogout(e.target.checked)}
                  />
                  <span>同时退出当前登录账号（{accountDisplay}），防止下一场误用账号</span>
                </label>
              )
            )}
            <div className="ts-modal-actions">
              <button
                type="button"
                className="ts-btn"
                onClick={() => dispatchSession({ type: 'CANCEL_CLEAR_SCREEN' })}
              >
                取消
              </button>
              {session.clearConfirmMode === 'has_other_session' ? (
                <>
                  <button
                    type="button"
                    className="ts-btn"
                    disabled={authStatus === 'loading'}
                    onClick={() =>
                      dispatchSession({
                        type: 'CONFIRM_CLEAR_SCREEN',
                        scope: 'this_tab_only',
                        latestSaved: readSketchStorage(getBrowserLocalStorage()),
                        alsoLogout: clearAlsoLogout,
                        authStatus,
                        authUserId: user?.id ?? null,
                        nowWallMs: Date.now(),
                      })
                    }
                  >
                    仅清空本窗口
                  </button>
                  <button
                    type="button"
                    className="ts-btn danger"
                    disabled={authStatus === 'loading'}
                    onClick={() =>
                      dispatchSession({
                        type: 'CONFIRM_CLEAR_SCREEN',
                        scope: 'all_storage',
                        latestSaved: readSketchStorage(getBrowserLocalStorage()),
                        alsoLogout: clearAlsoLogout,
                        authStatus,
                        authUserId: user?.id ?? null,
                        nowWallMs: Date.now(),
                      })
                    }
                  >
                    一并清除所有草稿
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="ts-btn danger"
                  disabled={authStatus === 'loading'}
                  onClick={() =>
                    dispatchSession({
                      type: 'CONFIRM_CLEAR_SCREEN',
                      scope: 'owned_only',
                      latestSaved: readSketchStorage(getBrowserLocalStorage()),
                      alsoLogout: clearAlsoLogout,
                      authStatus,
                      authUserId: user?.id ?? null,
                      nowWallMs: Date.now(),
                    })
                  }
                >
                  {authStatus === 'loading' ? '核验账号中…' : '确认清空大屏'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 页内轻量登录 / 切换账号弹窗 */}
      {loginModalOpen && (
        <div className="ts-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ts-modal">
            <h3>{loginPurpose === 'convert' ? '登录后转为正式画布' : '登录 / 切换会议室账号'}</h3>
            <p>
              {loginPurpose === 'convert'
                ? '白板内容将原样保留，登录成功后直接把当前手绘流程导入为你的私有画布。'
                : '切换账号不会丢失当前白板草稿。'}
            </p>
            <form onSubmit={(e) => void handleLoginSubmit(e)}>
              <div className="ts-field">
                <label htmlFor="ts-login-user">用户名</label>
                <input
                  id="ts-login-user"
                  className="ts-input"
                  type="text"
                  autoComplete="username"
                  required
                  value={loginUsername}
                  onChange={(e) => setLoginUsername(e.target.value)}
                />
              </div>
              <div className="ts-field">
                <label htmlFor="ts-login-pass">密码</label>
                <input
                  id="ts-login-pass"
                  className="ts-input"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                />
              </div>
              {loginError && <div className="ts-error-text">{loginError}</div>}
              <div className="ts-modal-actions">
                <button
                  type="button"
                  className="ts-btn"
                  disabled={loginSubmitting}
                  onClick={() => {
                    setLoginUsername('');
                    clearSensitiveForms(false);
                    setLoginModalOpen(false);
                  }}
                >
                  取消
                </button>
                <button type="submit" className="ts-btn primary" disabled={loginSubmitting}>
                  {loginSubmitting ? '登录中…' : '确认登录'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 转为正式画布确认弹窗（含账号加粗核对与 PNG 备份保护） */}
      {convertModalOpen && (
        <div className="ts-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ts-modal">
            <h3>转为正式私有画布</h3>
            <div className="ts-account-box">
              <span>
                将导入为账号 <strong>{accountDisplay}</strong> 的私有画布
              </span>
              <button
                type="button"
                className="ts-btn"
                disabled={session.converting}
                onClick={() => {
                  setConvertModalOpen(false);
                  setLoginPurpose('convert');
                  setLoginError(null);
                  setLoginModalOpen(true);
                }}
              >
                切换账号
              </button>
            </div>
            <div className="ts-field">
              <label htmlFor="ts-convert-title">正式画布名称</label>
              <input
                id="ts-convert-title"
                className="ts-input"
                type="text"
                maxLength={200}
                disabled={session.converting}
                value={convertTitle}
                onChange={(e) => setConvertTitle(e.target.value)}
              />
            </div>
            <label className="ts-checkbox-row">
              <input
                type="checkbox"
                disabled={session.converting}
                checked={convertDownloadPng}
                onChange={(e) => setConvertDownloadPng(e.target.checked)}
              />
              <span>同时下载手绘原图 PNG 备查（含框内草字，便于回电脑补录正式文字）</span>
            </label>
            <p className="ts-error-text" style={{ color: '#44403c', fontWeight: 400 }}>
              注：框内手写草字与自由涂鸦不会写入正式画布结构，建议保留勾选上方 PNG 备查。
            </p>
            {convertError && <div className="ts-error-text">{convertError}</div>}
            <div className="ts-modal-actions">
              <button
                type="button"
                className="ts-btn"
                disabled={session.converting}
                onClick={() => setConvertModalOpen(false)}
              >
                取消
              </button>
              {convertPngFailed && (
                <button
                  type="button"
                  className="ts-btn"
                  disabled={session.converting}
                  onClick={() => void handleConfirmConvert(true)}
                >
                  跳过备份直接转正
                </button>
              )}
              <button
                type="button"
                className="ts-btn primary"
                disabled={session.converting}
                onClick={() => void handleConfirmConvert(false)}
              >
                {session.converting ? '正在导入…' : convertPngFailed ? '重试导出并转正' : '确认转正'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 载入已有流程图作为讨论底图弹窗 */}
      {loaderModalOpen && (
        <div className="ts-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ts-modal ts-modal-wide">
            <h3>载入已有流程图作为讨论底图</h3>
            <p>
              原流程图（含泳道底色、节点现状与连线）将作为<strong>只读锁定底图</strong>垫在白板底层，手绘圈改与橡皮擦绝不误伤原图，散会可导出合成 PNG 并汇总改动位置清单。
            </p>

            {canvasListError && <div className="ts-modal-error">{canvasListError}</div>}

            {!loaderPending ? (
              <>
                <div className="ts-loader-section-head">
                  <span>从系统画布选择</span>
                  <div className="ts-loader-head-actions">
                    {authStatus !== 'authenticated' && (
                      <button
                        type="button"
                        className="ts-mini-btn accent"
                        onClick={() => {
                          setLoaderModalOpen(false);
                          setLoginPurpose('load_backdrop');
                          setLoginError(null);
                          setLoginModalOpen(true);
                        }}
                      >
                        登录加载私有画布
                      </button>
                    )}
                    <button
                      type="button"
                      className="ts-mini-btn"
                      disabled={canvasListLoading}
                      onClick={() => void refreshCanvasList()}
                    >
                      {canvasListLoading ? '刷新中…' : '刷新列表'}
                    </button>
                  </div>
                </div>

                <div className="ts-canvas-picker-list">
                  {canvasListLoading ? (
                    <div className="ts-picker-empty">正在读取可用画布列表…</div>
                  ) : canvasList.length === 0 ? (
                    <div className="ts-picker-empty">
                      {authStatus === 'authenticated'
                        ? '当前系统暂无可载入画布，可直接导入本地 JSON 文件。'
                        : '当前未登录且暂无游客公开画布；可点击上方「登录加载私有画布」或直接导入本地 JSON 文件。'}
                    </div>
                  ) : (
                    canvasList.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="ts-picker-item"
                        disabled={loaderFetchingId !== null}
                        onClick={() => void handlePickServerCanvas(item)}
                      >
                        <div className="ts-picker-item-main">
                          <span className="ts-picker-name">{item.name}</span>
                          <span className={`ts-picker-tag ${item.visibility}`}>
                            {item.visibility === 'public' ? '公开' : '私有'}
                          </span>
                        </div>
                        <span className="ts-picker-meta">
                          {loaderFetchingId === item.id ? '载入中…' : `v${item.version} · 选择 →`}
                        </span>
                      </button>
                    ))
                  )}
                </div>

                <div className="ts-loader-json-row">
                  <span>或离线导入本地导出的流程图 JSON（无需登录）：</span>
                  <label className="ts-btn">
                    选择 JSON 文件
                    <input
                      type="file"
                      accept=".json,application/json"
                      style={{ display: 'none' }}
                      onChange={(e) => void handleImportReferenceJsonFile(e)}
                    />
                  </label>
                </div>

                <div className="ts-modal-actions">
                  <button
                    type="button"
                    className="ts-btn"
                    onClick={() => setLoaderModalOpen(false)}
                  >
                    取消
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="ts-loader-selected-bar">
                  <strong>已选：{loaderPending.canvasName}</strong>
                  <button
                    type="button"
                    className="ts-mini-btn"
                    onClick={() => {
                      setLoaderPending(null);
                      setCanvasListError(null);
                    }}
                  >
                    重选画布
                  </button>
                </div>

                {loaderPending.project.sheets.length > 1 && (
                  <div className="ts-loader-group">
                    <div className="ts-loader-label">选择要讨论的页签：</div>
                    <div className="ts-chip-wrap">
                      {loaderPending.project.sheets.map((sh) => (
                        <button
                          key={sh.id}
                          type="button"
                          className={`ts-chip-btn ${loaderSheetId === sh.id ? 'active' : ''}`}
                          onClick={() => {
                            setLoaderSheetId(sh.id);
                            setLoaderLaneIds(listSheetLanes(sh).map((l) => l.id));
                          }}
                        >
                          {sh.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {loaderAvailableLanes.length > 0 && (
                  <div className="ts-loader-group">
                    <div className="ts-loader-section-head">
                      <span>按泳道局部聚焦（默认全选，可仅勾本次要讨论的泳道）：</span>
                      <button
                        type="button"
                        className="ts-mini-btn"
                        onClick={() =>
                          setLoaderLaneIds(
                            loaderLaneIds.length === loaderAvailableLanes.length
                              ? [loaderAvailableLanes[0].id]
                              : loaderAvailableLanes.map((l) => l.id),
                          )
                        }
                      >
                        {loaderLaneIds.length === loaderAvailableLanes.length ? '仅选首条' : '全选泳道'}
                      </button>
                    </div>
                    <div className="ts-chip-wrap">
                      {loaderAvailableLanes.map((lane) => {
                        const checked = loaderLaneIds.includes(lane.id);
                        return (
                          <label
                            key={lane.id}
                            className={`ts-lane-check ${checked ? 'checked' : ''}`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setLoaderLaneIds((prev) =>
                                    prev.includes(lane.id) ? prev : [...prev, lane.id],
                                  );
                                } else {
                                  setLoaderLaneIds((prev) => prev.filter((id) => id !== lane.id));
                                }
                              }}
                            />
                            <span>{lane.name}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="ts-modal-actions">
                  <button
                    type="button"
                    className="ts-btn"
                    onClick={() => {
                      setLoaderModalOpen(false);
                      setLoaderPending(null);
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="ts-btn primary"
                    disabled={loaderAvailableLanes.length > 0 && loaderLaneIds.length === 0}
                    onClick={handleConfirmLoadBackdrop}
                  >
                    载入到白板
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 本场讨论改动位置清单弹窗 */}
      {summaryModalOpen && referenceBackdrop && discussionSummary && (
        <div className="ts-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ts-modal ts-modal-wide">
            <h3>本场讨论改动位置清单</h3>
            <p>
              依据你在「{referenceBackdrop.canvasName} · {referenceBackdrop.sheetName}」上绘制的圈改与新增节点，按泳道自动归类，方便散会回电脑对照修改正式画布：
            </p>
            <pre className="ts-summary-pre">{discussionSummary.markdown}</pre>
            <div className="ts-modal-actions">
              <button
                type="button"
                className="ts-btn"
                onClick={() => setSummaryModalOpen(false)}
              >
                关闭
              </button>
              <button
                type="button"
                className="ts-btn primary"
                onClick={() => {
                  const text = discussionSummary.markdown;
                  if (navigator.clipboard && navigator.clipboard.writeText) {
                    void navigator.clipboard.writeText(text).then(
                      () => showToast('已复制改动位置清单，可直接贴入会议纪要'),
                      () => showToast('复制失败，请手动选中上方清单文本'),
                    );
                  } else {
                    showToast('当前环境不支持自动剪贴板，请手动选中复制');
                  }
                }}
              >
                复制清单文本
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 离页防丢拦截弹窗（useBlocker） */}
      {blocker.state === 'blocked' && (
        <div className="ts-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ts-modal">
            <h3>尚有未保存的白板草稿</h3>
            <p>
              {leaveBlockReason === 'converting'
                ? '正在导出并转为正式画布，此时离开会中断跳转并可能遗留未同步状态，请稍候完成或选择强行离开。'
                : leaveBlockReason === 'conflict_takeover'
                  ? '另一窗口已接管本机白板存档，当前窗口的改动未能覆盖保存。直接离开将丢失本窗口未导出内容。'
                  : leaveBlockReason === 'save_failed'
                    ? '本地暂存写入失败（可能超出容量上限），直接离开将丢失内存中的草稿。'
                    : '当前处于待选择状态且你已绘制新内容，尚未落盘到本机存储。直接离开将丢失新画内容。'}
            </p>
            <div className="ts-modal-actions">
              <button
                type="button"
                className="ts-btn"
                onClick={() => {
                  setLeaveBlockReason(null);
                  blocker.reset?.();
                }}
              >
                留在本页
              </button>
              {leaveBlockReason !== 'converting' && (
                <button
                  type="button"
                  className="ts-btn primary"
                  onClick={() => {
                    void handleExportPng();
                    setLeaveBlockReason(null);
                    blocker.reset?.();
                  }}
                >
                  留下并导出 PNG
                </button>
              )}
              <button
                type="button"
                className="ts-btn danger"
                onClick={() => {
                  convertRunSeqRef.current += 1;
                  discardPendingSlashNow();
                  bypassBlockerRef.current = true;
                  setLeaveBlockReason(null);
                  blocker.proceed?.();
                }}
              >
                仍放弃离开
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// 导出保持组件单一性，确保 Fast Refresh 与 ESLint react-refresh/only-export-components 零警告
export default TouchSketchPage;
