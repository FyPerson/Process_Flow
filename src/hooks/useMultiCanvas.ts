import { ownerlessServerLanes } from './laneRuntime';
import { useState, useCallback, useEffect, useRef } from 'react';
import { Node, Edge } from '@xyflow/react';
import {
  MultiCanvasProject,
  CanvasSheet,
  FlowNodeData,
  FlowDefinition,
  FlowConnector,
  isMultiCanvasProject,
  migrateToMultiCanvas,
  createEmptyProject,
} from '../types/flow';
import {
  type ApiError,
  createCanvas as apiCreateCanvas,
  getCanvas as apiGetCanvas,
  deleteDraft as apiDeleteDraft,
  saveCanvas as apiSaveCanvas,
} from '../api/canvases';
import {
  clearAdoptedDraftRevision,
  clearKnownDraftRevision,
  getAdoptedDraftRevision,
  isDraftCanvasSessionActive,
  nextDraftWriteStamp,
  setKnownDraftRevision,
} from '../api/draftWriteFence';
import type { Conflict, MergeReport } from '../api/canvases.types';
import {
  pauseDraftAutosave,
  releaseMainSavePause,
  resetDraftAutosaveSnapshot,
} from './useDraftAutosave';
import { planMergedSave } from './mergeSavePlan';
import { planSaveError } from './saveErrorDispatcher';
import { newNodeId, newGroupId, newEdgeId } from '../utils/ids';
import {
  autoSaveFilter,
  safeDeepCopy,
  convertNodesToStorage,
} from './convertNodesToStorage';

// 存储节点格式 / autoSaveFilter / safeDeepCopy / convertNodesToStorage 已抽到 ./convertNodesToStorage.ts
// （S0：为了能脱离 React 单测保存→加载往返；逻辑原样，仅新增文本框三字段透传 + text 分支）

export interface UseMultiCanvasOptions {
  // 已选中的画布 id；null 表示尚未挂接服务端画布（兼容老 localStorage 数据）
  canvasId?: number | null;
  // 兼容旧 caller：仅作 localStorage 回退键
  storageKey?: string;
  /** 外部闸门：true 时禁止 autosave（不影响 dirty / 显式 save() 调用）。
   *  用例：未 ack 的公共画布（usePublicEditAck.isPublicAndUnacked）防止试探编辑被 PUT。
   *  默认 false。codex 取舍审 H1：复制流程期间 + 未 ack 公共画布期间都要锁。 */
  autosaveLocked?: boolean;
}

/** save() 返回值 —— discriminated union
 * caller 用 switch(result.status) 强制处理所有分支，避免漏处理 conflict/skipped/discarded
 *
 * Day 4 D-6 + D-13 收紧 merged 分支：
 * - report: MergeReport — 服务端透传的合并摘要（用于 BFV toast 概要 + E7 warning 详情）
 * - appliedToLocal: boolean — 本次 merged 是否已应用到本地：
 *   true  = 默认路径（changeSeqRef === capturedSeq）：projectRef 已替换 + serverVersionRef 已推进
 *   false = B 方案 deferred（changeSeq 不等）：所有 server-side state 不动，下次 save 用旧 baseVersion 让服务端再合并
 *   BFV 用此字段决定 toast 文案（applied vs deferred 两种） */
export type SaveResult =
  | { status: 'saved' }
  // Day 3 D-4 + Day 4 D-6 + D-13：merged=true 服务端真合并完成
  | {
      status: 'merged';
      version: number;
      mergedFromVersion: number;
      report: MergeReport;
      appliedToLocal: boolean;
    }
  // Day 3 D-4：真合并冲突；conflicts 数组用于真冲突弹窗（Day 4 实施）
  | { status: 'conflict'; currentVersion: number; conflicts?: Conflict[] }
  // Day 3 D-4：base_version_expired，客户端已被 server 提示重载
  | { status: 'base_version_expired'; currentVersion: number }
  // v1.16.2：403 forbidden_remove_node / forbidden_delete_public_canvas
  // 服务端拒绝删动作（公共画布上普通用户的物理删 / 普通用户软删整画布）
  // hook catch 块走 saveErrorDispatcher.forbidden_remove 路径：弹 Toast + 重载主版本撤销前端"幽灵删除"
  | { status: 'forbidden_remove'; message: string }
  | { status: 'skipped' }
  | { status: 'discarded' };

/** P3D-2 step 2 codex 二审必修 1：画布元信息状态机
 * 拆开 null 的两种语义（本地草稿可写 vs 加载中 fail-closed） */
export type CanvasMetaState =
  | { kind: 'local' }
  | { kind: 'loading' }
  | {
      kind: 'server';
      meta: { visibility: 'public' | 'private'; owner_id: number | null; archived: boolean };
    };

export interface UseMultiCanvasReturn {
  // 项目数据
  project: MultiCanvasProject | null;

  // 当前画布数据
  activeSheet: CanvasSheet | null;
  activeSheetId: string | null;

  // 画布操作
  setActiveSheet: (sheetId: string) => void;
  addSheet: () => string; // 返回新画布 ID
  appendSheet: (sheet: CanvasSheet) => { ok: boolean; error?: string; sheetId?: string };
  deleteSheet: (sheetId: string) => boolean;
  renameSheet: (sheetId: string, newName: string) => void;
  duplicateSheet: (sheetId: string) => string | null; // 复制画布，返回新画布 ID

  // 数据操作
  updateSheetData: (
    sheetId: string,
    nodes: Node<FlowNodeData>[],
    edges: Edge[]
  ) => void;
  loadProject: (
    data: MultiCanvasProject | FlowDefinition,
    opts?: { markDirty?: boolean },
  ) => void;
  getProjectData: () => MultiCanvasProject;

  // 状态标志（兼容旧调用方）
  isLoading: boolean;

  /** 数据被"整体替换"的次数（fetch / discardAndReload / loadProject / canvasId 切换都递增）。
   * caller 把这个值拼进 FlowCanvas key 强制 remount，避免 React Flow 内部 state 缓存旧节点 */
  loadRevision: number;
  missingLaneOwners: ReadonlySet<string>;

  // === 服务端协作字段（P2G + P2H）===
  canvasId: number | null;
  serverVersion: number | null;
  dirty: boolean;
  saving: boolean;
  serverError: ApiError | null;
  /** P3D-2 step 2：画布元信息状态机（区分三种语义，避免 null 二义性）
   *
   * codex 二审必修 1：之前用 `canvasMeta: ... | null` 表达，但 null 同时含
   * "本地草稿"（应可写）和 "fetch 加载中/失败"（应 fail-closed）两种状态 ——
   * canWriteCanvas 把所有 null 都判可写，加载期间会暂时漏放行权限。
   *
   * 三态：
   * - `{ kind: 'local' }`：未挂接服务端画布（canvasIdProp=null，localStorage 兜底）
   *   → canWriteCanvas 对登录用户放行（保持现有 readOnly=guest 等价行为）
   * - `{ kind: 'loading' }`：有 canvasIdProp 但元信息还在 fetch / 出错
   *   → canWriteCanvas **fail-closed**（任何用户都不可写，等真值到位）
   * - `{ kind: 'server', meta }`：从服务端拿到 visibility/owner_id/archived
   *   → canWriteCanvas 按矩阵正常判定
   *
   * caller 把它和当前 user 一起喂给 canWriteCanvas() 算单一口径"画布可写"。
   * 不要让下游 hooks/面板各自 useAuth() 算各自的 readOnly —— P3D-2 入口全覆盖
   * 的前置不变量。 */
  canvasMetaState: CanvasMetaState;
  /** 出现 409 冲突时记录服务端 currentVersion + 冲突原因 + conflicts 数组（Day 4 暴露）
   *  reason='conflict' = detector 真冲突（含 conflicts 数组）；'base_version_expired' = 客户端 baseVersion 太旧
   *  Day 4 BFV 用 reason 字段决定渲染 ConflictResolutionDialog 还是 BaseVersionExpiredDialog */
  conflict: {
    currentVersion: number;
    reason?: 'conflict' | 'base_version_expired';
    conflicts?: Conflict[];
  } | null;
  /** 冲突期间 / 致命错误期间，自动保存被禁用（红字提示用户手动处理） */
  autoSaveDisabled: boolean;
  /** 外部 autosaveLocked 入参的回显（caller 可拿来 disable 手动 save 按钮）。
   *  与 autoSaveDisabled 区别：autoSaveDisabled 是冲突/错误副作用；autosaveLocked 是 caller
   *  主动闸门（如未 ack 公共画布）。两者并集决定"是否真的不该再写服务端"。 */
  autosaveLocked: boolean;
  /** 最近一次成功保存的时间戳（用于显示"X 秒前已保存"） */
  lastSavedAt: number | null;
  /** 拉取服务端画布到内存（覆盖当前 project） */
  loadFromServer: (id: number) => Promise<void>;
  /** 把当前内存 project 推到服务端；canvasId=null 时报错（请先 createOnServer）
   * 返回值是 discriminated union（按 status 分）：
   * - 'saved'     正常保存成功
   * - 'conflict'  409，服务端比本地新；caller 应弹冲突 UI
   * - 'skipped'   有保存在飞行中，本次同步拦下；caller 通常静默
   * - 'discarded' 用户已切到别的 canvas，旧请求结果不再使用；caller 应静默
   *
   * 强制 caller 处理所有分支（switch 没 default 时 TS 会报 missing case）
   */
  save: () => Promise<SaveResult>;
  /** 把当前内存 project 当作新画布创建到服务端，成功后 canvasId 自动指向它
   * discarded=true 表示创建成功但用户已切到别的 canvas，caller 不应写 URL
   *
   * P3D-2 step 2：input.currentUserId 用于 createOnServer 成功后立刻设置正确的
   * canvasMeta（private 画布 owner=user；public 画布 owner=null）。
   * 这避免了创建后 fetch 短路命中导致 canvasMeta 滞留为 null。 */
  createOnServer: (input: {
    name: string;
    description?: string;
    visibility: 'public' | 'private';
    is_public_to_guest?: boolean;
    currentUserId: number;
  }) => Promise<{ id: number; version: number; discarded: boolean }>;
  /** 用户在冲突弹框选"丢弃本地、重载服务端"时调用 */
  discardAndReload: () => Promise<void>;
  /** Day 4 D-2 + H1（codex 切片设计审）：用户在 ConflictResolutionDialog 选"继续编辑草稿"时调用
   *
   * 命令式封装，避免 BFV/Dialog 直接拼 setConflict + setAutoSaveDisabled 绕过 hook 边界。
   * 语义 Y：清 conflict state + 恢复 autosave，但**不动** serverVersionRef / projectRef / dirty / 草稿
   * （B 方案不变量：下次 save 用旧 baseVersion 让服务端再合并把 A 改动并入）。 */
  clearConflictAndResumeAutosave: () => void;
}

/** storage 层 deep equality —— 等价于 JSON.stringify 比较 + key-order 不敏感。
 * 关键：value === undefined 的 key 视同不存在（JSON 序列化时本来就被丢掉），
 * 否则 convertNodesToStorage 产生的 { description: undefined } 会和服务端反序列化后的
 * 缺失字段判不等，造成永久假 dirty。仅支持 JSON 可序列化值（原始/数组/普通对象） */
function deepEqualStorage(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualStorage(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  // 收集"实际有值"（非 undefined）的 key，再比对 —— JSON.stringify 的等价语义
  const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (bo[k] === undefined) return false;
    if (!deepEqualStorage(ao[k], bo[k])) return false;
  }
  return true;
}

// P3D-1 codex 三审 Finding 1：dirty 比较前 strip 服务端独占 meta，
// 否则 getCanvasFull hydrate 的 created_at/updated_by/updated_at 等字段会
// 在 convertNodesToStorage 后被过滤掉 → 节点结构看起来"少了字段"→ 假 dirty。
//
// 只 strip "纯派生显示用"字段，**保留** is_deprecated（参与 storage 内容）。
// 与服务端 stripHydratedNodeMetaForCompareOrHydrate 含义对称，但前端不需要
// strip is_deprecated（前端 storage 里 is_deprecated 是真实状态字段）。
const SERVER_OWNED_META_KEYS = [
  'creator_id',
  'creator_username',
  'created_at',
  'updated_by',
  'updated_at',
  'deprecated_by',
  'deprecated_at',
  'deprecated_by_username',
] as const;

function stripServerOwnedMeta(node: unknown): unknown {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
  const o = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(o)) {
    if ((SERVER_OWNED_META_KEYS as readonly string[]).includes(key)) continue;
    out[key] = o[key];
  }
  // 债务 #44 根因修复：storageNodeToFlowNode（#35 修法）会把 node.size.width/height 注入 React Flow style，
  // 导致服务端原节点无 style 时，首次测量回传出现仅镜像 size 的 style: { width, height } 引发假 dirty。
  // 比较时剥离与 node.size 数值一致的冗余 style.width/height（真正缩放节点会改 node.size，仍正常判脏）。
  const size = out.size as { width?: unknown; height?: unknown } | undefined;
  const style = out.style as Record<string, unknown> | undefined;
  if (style && typeof style === 'object' && !Array.isArray(style)) {
    const cleanStyle: Record<string, unknown> = {};
    for (const sk of Object.keys(style)) {
      const sv = style[sk];
      if (sv === undefined) continue;
      if (sk === 'width' && size && sv === size.width) continue;
      if (sk === 'height' && size && sv === size.height) continue;
      cleanStyle[sk] = sv;
    }
    if (Object.keys(cleanStyle).length > 0) {
      out.style = cleanStyle;
    } else {
      delete out.style;
    }
  }
  return out;
}

/** 节点数组 dirty 比较 —— strip 服务端独占 meta 及冗余镜像尺寸 style 后再 deepEqual */
export function deepEqualStorageNodes(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return deepEqualStorage(a, b);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!deepEqualStorage(stripServerOwnedMeta(a[i]), stripServerOwnedMeta(b[i]))) {
      return false;
    }
  }
  return true;
}

// 将 React Flow 边转换为存储格式
function convertEdgesToStorage(edges: Edge[]): FlowConnector[] {
  return edges.map((edge) => {
    const edgeData = edge.data || {};
    const connector: FlowConnector = {
      id: edge.id,
      sourceID: edge.source,
      targetID: edge.target,
      sourceHandle: edge.sourceHandle || undefined,
      targetHandle: edge.targetHandle || undefined,
      label: typeof edge.label === 'string' ? edge.label : undefined,
      style: {
        stroke:
          typeof edge.style?.stroke === 'string' ? edge.style.stroke : undefined,
        strokeWidth:
          typeof edge.style?.strokeWidth === 'number'
            ? edge.style.strokeWidth
            : undefined,
        strokeDasharray:
          typeof edge.style?.strokeDasharray === 'string'
            ? edge.style.strokeDasharray
            : undefined,
      },
      labelStyle: safeDeepCopy(edge.labelStyle, autoSaveFilter),
      labelBgStyle: safeDeepCopy(edge.labelBgStyle, autoSaveFilter),
      data: safeDeepCopy(edge.data, autoSaveFilter) as Record<string, unknown>,
    };

    if (edgeData.notImplemented !== undefined) {
      connector.notImplemented = Boolean(edgeData.notImplemented);
    }

    // 处理箭头标记
    if (edge.markerStart) {
      if (typeof edge.markerStart === 'string') {
        connector.markerStart = edge.markerStart;
      } else {
        const marker = edge.markerStart as {
          type: string;
          color?: string;
          width?: number;
          height?: number;
        };
        connector.markerStart = {
          type: marker.type,
          color: marker.color,
          width: marker.width,
          height: marker.height,
        };
      }
    }

    if (edge.markerEnd) {
      if (typeof edge.markerEnd === 'string') {
        connector.markerEnd = edge.markerEnd;
      } else {
        const marker = edge.markerEnd as {
          type: string;
          color?: string;
          width?: number;
          height?: number;
        };
        connector.markerEnd = {
          type: marker.type,
          color: marker.color,
          width: marker.width,
          height: marker.height,
        };
      }
    }

    return connector;
  });
}

/**
 * 兼容签名：
 *   useMultiCanvas('saved-flow-data')  // 旧调用方，无服务端 canvasId
 *   useMultiCanvas({ canvasId: 12 })   // 新模式，挂接服务端画布
 *   useMultiCanvas({ canvasId: null, storageKey: 'saved-flow-data' })  // 显式回退
 *
 * 与旧版的关键差异：
 * - mutation 不再自动写 localStorage；mutation 改内存 + 标 dirty
 * - 服务端持久化由 save() 触发（P2H 加保存按钮调用）
 * - 旧 localStorage 数据仅在 canvasId=null 时作为初始数据加载（用于过渡）
 */
export function useMultiCanvas(
  optionsOrStorageKey: UseMultiCanvasOptions | string = {}
): UseMultiCanvasReturn {
  const opts: UseMultiCanvasOptions =
    typeof optionsOrStorageKey === 'string'
      ? { storageKey: optionsOrStorageKey, canvasId: null }
      : optionsOrStorageKey;

  const canvasIdProp = opts.canvasId ?? null;
  const storageKey = opts.storageKey ?? 'saved-flow-data';
  const autosaveLocked = opts.autosaveLocked ?? false;

  const [project, setProject] = useState<MultiCanvasProject | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const [canvasId, setCanvasId] = useState<number | null>(canvasIdProp);
  const [serverVersion, setServerVersion] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<ApiError | null>(null);
  // Day 3 D-3 高风险吸收：conflict state 扩 conflicts 数组（携 detector 4 段产的真合并冲突）
  // base_version_expired 路径用 reason='base_version_expired' 区分（不带 conflicts）
  const [conflict, setConflict] = useState<
    | { currentVersion: number; reason?: 'conflict' | 'base_version_expired'; conflicts?: Conflict[] }
    | null
  >(null);
  const [autoSaveDisabled, setAutoSaveDisabled] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);

  // P3D-2 step 2 codex 二审必修 1+2：三态 state（避免 null 二义性 + fetch 切换 fail-closed）
  // 初始按 canvasIdProp 决定：有 id → loading；无 id → local
  const [canvasMetaState, setCanvasMetaState] = useState<CanvasMetaState>(() =>
    canvasIdProp != null ? { kind: 'loading' } : { kind: 'local' },
  );
  const [missingLaneOwners, setMissingLaneOwners] = useState<ReadonlySet<string>>(() => new Set());
  const [loadRevision, setLoadRevision] = useState(0);
  const bumpLoadRevision = useCallback(() => {
    setLoadRevision((v) => v + 1);
  }, []);

  // 让 save()/自动保存/updateSheetData 始终同步读到最新 project（所有写入路径均先同步写 projectRef.current 再 setProject，
  // 不再用 useEffect([project]) 延迟回写，避免并发批次中用旧 state 覆盖已同步推进的 ref）
  const projectRef = useRef<MultiCanvasProject | null>(null);

  // changeSeq：每次 markDirty 递增。save/createOnServer 发请求前捕获当前 seq，
  // 网络往返后只有 ref 仍等于捕获值才 setDirty(false)；否则保留 dirty，
  // 让下一个防抖周期把"网络期间产生的新改动"也存进去（防止用户改动被静默吞）
  const changeSeqRef = useRef(0);

  // canvasIdRef：同步反映当前 hook 已挂载的 canvas id（不依赖 React state 异步更新）
  // 用途：所有 async 操作（save/discardAndReload/loadFromServer）发请求前捕获 capturedCanvasId，
  // 回包前比对 ref；不一致说明用户已切到别的 canvas → 丢弃结果，避免污染新 canvas 状态
  const canvasIdRef = useRef<number | null>(null);
  // serverVersionRef：与上同理，让并发场景能拿到最新版本号
  const serverVersionRef = useRef<number | null>(null);
  // saveInFlightRef：同步并发拦截（React state 的 saving 异步，挡不住 timer + 手动同帧触发）
  const saveInFlightRef = useRef(false);

  // 同步 ref ←→ state（让 async 操作能在 await 之后拿到"当前最新值"，不依赖闭包）
  useEffect(() => {
    canvasIdRef.current = canvasId;
  }, [canvasId]);
  useEffect(() => {
    serverVersionRef.current = serverVersion;
  }, [serverVersion]);

  // 计算当前活动画布
  const activeSheet =
    project?.sheets.find((s) => s.id === project.activeSheetId) || null;
  const activeSheetId = project?.activeSheetId || null;

  // === 加载策略 ===
  // - canvasId 非空：从服务端拉
  // - canvasId 为空：从 localStorage 回退（兼容阶段 1 老数据）
  useEffect(() => {
    // 短路：当 hook 内部已经挂载在同一个 canvas 上（典型场景是 createOnServer 后
    // caller 把 id 写回 URL 触发的同 id 重入），不要 refetch 覆盖内存数据 ——
    // 否则会丢掉用户在 create 网络往返期间继续做的本地改动。
    if (
      canvasIdProp != null &&
      canvasIdRef.current === canvasIdProp &&
      serverVersionRef.current != null &&
      projectRef.current != null
    ) {
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setServerError(null);
    setConflict(null);
    setAutoSaveDisabled(false);
    // 切 canvasId 时也清掉 dirty / serverVersion，避免旧 canvas 的脏标记泄漏到新 canvas
    setDirty(false);
    setServerVersion(null);
    setCanvasId(canvasIdProp);
    canvasIdRef.current = canvasIdProp;
    serverVersionRef.current = null;
    // P3D-2 step 2 codex 二审必修 2：fetch 切换时立即把权限态切到 loading（fail-closed）
    // 避免旧画布的 server meta 沿用到新画布的 loading 期间
    setCanvasMetaState(canvasIdProp != null ? { kind: 'loading' } : { kind: 'local' });

    if (canvasIdProp != null) {
      apiGetCanvas(canvasIdProp)
        .then((row) => {
          if (cancelled) return;
          // 用户在 fetch 期间又切走了 → 丢弃结果
          if (canvasIdRef.current !== canvasIdProp) return;
          // 真正 ref-first：先同步 ref，再 setState
          serverVersionRef.current = row.version;
          projectRef.current = row.data;
          setMissingLaneOwners(ownerlessServerLanes(row.data));
          setProject(row.data);
          setCanvasId(row.id);
          setServerVersion(row.version);
          // P3D-2 step 2：拿到 server meta 后切到 'server' 态
          setCanvasMetaState({
            kind: 'server',
            meta: {
              visibility: row.visibility,
              owner_id: row.owner_id,
              archived: row.archived,
            },
          });
          setDirty(false);
          setLastSavedAt(Date.now());
          bumpLoadRevision();
        })
        .catch((err: ApiError) => {
          if (cancelled) return;
          if (canvasIdRef.current !== canvasIdProp) return;
          setServerError(err);
          projectRef.current = null;
          setProject(null);
          // fetch 失败仍保持 loading 态（fail-closed）—— 用户重试或刷新会重新走 fetch
        })
        .finally(() => {
          if (cancelled) return;
          // 身份校验：旧 fetch 的 finally 不该误关新 canvas 的 loading
          if (canvasIdRef.current === canvasIdProp) {
            setIsLoading(false);
          }
        });
    } else {
      // localStorage 回退（旧逻辑保留，但不再写回）
      // P3D-2 step 2：本地草稿（kind='local'）—— canWriteCanvas 对登录用户放行
      // 已在上面的 setCanvasMetaState 里设了，这里 try 块不需重复
      try {
        const savedData = localStorage.getItem(storageKey);
        if (savedData) {
          const parsed = JSON.parse(savedData);
          const loaded = isMultiCanvasProject(parsed)
            ? parsed
            : migrateToMultiCanvas(parsed as FlowDefinition);
          projectRef.current = loaded;
          setProject(loaded);
          bumpLoadRevision();
        } else {
          projectRef.current = null;
          setProject(null);
        }
      } catch (err) {
        console.error('加载本地项目数据失败:', err);
        projectRef.current = null;
        setProject(null);
      } finally {
        setIsLoading(false);
      }
    }

    return () => {
      cancelled = true;
    };
  }, [canvasIdProp, storageKey, bumpLoadRevision]);

  const markDirty = useCallback(() => {
    changeSeqRef.current += 1;
    setDirty(true);
  }, []);

  // 加载项目（支持自动迁移）—— 不再写 localStorage，仅改内存
  // opts.markDirty=false：用于"系统自动初始化的空草稿/默认数据"场景（codex 03 一审 medium 1）
  //   登录用户首次进入无本地数据时 BFV initializeProject 会调 loadProject(createEmptyProject())，
  //   不该把"系统自动建的空项目"当成用户改动 → 不触发 beforeunload + 不显示 dirty
  const loadProject = useCallback(
    (
      data: MultiCanvasProject | FlowDefinition,
      opts: { markDirty?: boolean } = {},
    ) => {
      const projectData: MultiCanvasProject = isMultiCanvasProject(data)
        ? data
        : migrateToMultiCanvas(data);
      projectRef.current = projectData;
      setProject(projectData);
      setIsLoading(false);
      bumpLoadRevision();
      if (opts.markDirty !== false) {
        markDirty();
      }
    },
    [markDirty, bumpLoadRevision]
  );

  // 切换画布（五审 Codex R4 + Claude R2：所有 project 修改统一同步推进 projectRef，再提交 setProject）
  const setActiveSheet = useCallback(
    (sheetId: string) => {
      const prev = projectRef.current;
      if (!prev) return;
      const sheet = prev.sheets.find((s) => s.id === sheetId);
      if (!sheet) return;
      const next: MultiCanvasProject = {
        ...prev,
        activeSheetId: sheetId,
        updatedAt: Date.now(),
      };
      projectRef.current = next;
      setProject(next);
      markDirty();
    },
    [markDirty]
  );

  // 添加新画布
  const addSheet = useCallback(() => {
    const newId = `sheet_${Date.now().toString(36)}`;
    const currentProject = projectRef.current || createEmptyProject();
    const newSheetNumber = currentProject.sheets.length + 1;

    const newSheet: CanvasSheet = {
      id: newId,
      name: `画布 ${newSheetNumber}`,
      nodes: [],
      connectors: [],
    };

    const next: MultiCanvasProject = {
      ...currentProject,
      sheets: [...currentProject.sheets, newSheet],
      activeSheetId: newId,
      updatedAt: Date.now(),
    };
    projectRef.current = next;
    setProject(next);
    markDirty();

    return newId;
  }, [markDirty]);

  // S2 R7：安全追加结构化生成页签（在最新 projectRef 上复核 20 页上限与 ID 唯一性，成功后再切换）
  const appendSheet = useCallback(
    (incomingSheet: CanvasSheet): { ok: boolean; error?: string; sheetId?: string } => {
      const currentProject = projectRef.current || createEmptyProject();
      if (currentProject.sheets.length >= 20) {
        return { ok: false, error: '单个项目最多支持 20 个页签，请先清理后再生成' };
      }

      const existingIds = new Set(currentProject.sheets.map((s) => s.id));
      let safeId = incomingSheet.id;
      while (!safeId || existingIds.has(safeId)) {
        safeId = `s_${newNodeId().slice(2)}`;
      }

      const safeSheet: CanvasSheet = {
        ...incomingSheet,
        id: safeId,
      };

      const next: MultiCanvasProject = {
        ...currentProject,
        sheets: [...currentProject.sheets, safeSheet],
        activeSheetId: safeId,
        updatedAt: Date.now(),
      };
      projectRef.current = next;
      setProject(next);
      markDirty();
      return { ok: true, sheetId: safeId };
    },
    [markDirty],
  );

  // 删除画布
  const deleteSheet = useCallback(
    (sheetId: string) => {
      const prev = projectRef.current;
      if (!prev || prev.sheets.length <= 1) {
        return false;
      }

      const newSheets = prev.sheets.filter((s) => s.id !== sheetId);
      const newActiveId =
        prev.activeSheetId === sheetId
          ? newSheets[0].id
          : prev.activeSheetId;

      const next: MultiCanvasProject = {
        ...prev,
        sheets: newSheets,
        activeSheetId: newActiveId,
        updatedAt: Date.now(),
      };
      projectRef.current = next;
      setProject(next);
      markDirty();

      return true;
    },
    [markDirty]
  );

  // 重命名画布
  const renameSheet = useCallback(
    (sheetId: string, newName: string) => {
      const prev = projectRef.current;
      if (!prev) return;
      const next: MultiCanvasProject = {
        ...prev,
        sheets: prev.sheets.map((s) =>
          s.id === sheetId ? { ...s, name: newName } : s
        ),
        updatedAt: Date.now(),
      };
      projectRef.current = next;
      setProject(next);
      markDirty();
    },
    [markDirty]
  );

  // 复制画布
  const duplicateSheet = useCallback(
    (sheetId: string): string | null => {
      const prev = projectRef.current;
      if (!prev) return null;

      const sourceSheet = prev.sheets.find((s) => s.id === sheetId);
      if (!sourceSheet) return null;

      const newId = `sheet_${Date.now().toString(36)}`;

      // P3B codex 二审 #2：按节点类型分派 helper（group → g_ 前缀；其他 → n_ 前缀）
      const nodeIdMap = new Map<string, string>();
      for (const node of sourceSheet.nodes) {
        nodeIdMap.set(node.id, node.type === 'group' ? newGroupId() : newNodeId());
      }

      const newNodes = sourceSheet.nodes.map((node) => {
        const newNodeIdValue = nodeIdMap.get(node.id)!;
        const copiedNode = safeDeepCopy(node, autoSaveFilter);
        // P3D-1 codex 三审 Finding 2：duplicateSheet 复制画布时是"本地新增节点"路径
        // （codex 必修 5 第四个来源）。strip 源节点归属字段 → 让服务端 saveCanvas
        // added 路径重新分配为操作者。
        //
        // 关键不变量：__localNew 是 React Flow data 上的运行时标记，**不能进 storage**
        // （否则 saveCanvas 会把它发给服务端，schema .strict() 拒绝）。
        // duplicateSheet 直接操作 storage 节点，所以这里**不打** __localNew；
        // 让 BFV 节点构造时根据 creator_id 缺失自动打（见 BusinessFlowVisualization）。
        const stripped = copiedNode as unknown as Record<string, unknown>;
        for (const key of SERVER_OWNED_META_KEYS) {
          delete stripped[key];
        }
        delete stripped.is_deprecated;

        return {
          ...copiedNode,
          id: newNodeIdValue,
        };
      });

      // P3B codex 二审 #1：duplicateSheet 复制整张 sheet 内所有节点都在 nodeIdMap 内
      // parentId / relatedNodeIds / 端点 fallback 用 `|| id` 留旧 ID 是错的（指向不存在的源）
      // 改为：命中 → remap；未命中 → 删除该引用
      newNodes.forEach((node) => {
        if (node.parentId) {
          if (nodeIdMap.has(node.parentId)) {
            node.parentId = nodeIdMap.get(node.parentId);
          } else {
            delete node.parentId;
          }
        }
        if (Array.isArray(node.relatedNodeIds)) {
          const remapped = node.relatedNodeIds
            .filter((id: string) => typeof id === 'string' && nodeIdMap.has(id))
            .map((id: string) => nodeIdMap.get(id)!);
          if (remapped.length > 0) {
            node.relatedNodeIds = remapped;
          } else {
            delete (node as { relatedNodeIds?: unknown }).relatedNodeIds;
          }
        }
      });

      const newConnectors = sourceSheet.connectors
        .filter((c) => nodeIdMap.has(c.sourceID) && nodeIdMap.has(c.targetID))
        .map((connector) => {
          const copiedConnector = safeDeepCopy(connector, autoSaveFilter);
          return {
            ...copiedConnector,
            id: newEdgeId(),
            sourceID: nodeIdMap.get(connector.sourceID)!,
            targetID: nodeIdMap.get(connector.targetID)!,
          };
        });

      const newSheet: CanvasSheet = {
        id: newId,
        name: `${sourceSheet.name} - 副本`,
        nodes: newNodes as FlowDefinition['nodes'],
        connectors: newConnectors,
      };

      const sourceIndex = prev.sheets.findIndex((s) => s.id === sheetId);
      const newSheets = [...prev.sheets];
      newSheets.splice(sourceIndex + 1, 0, newSheet);

      const next: MultiCanvasProject = {
        ...prev,
        sheets: newSheets,
        activeSheetId: newId,
        updatedAt: Date.now(),
      };
      projectRef.current = next;
      setProject(next);
      markDirty();

      return newId;
    },
    [markDirty]
  );

  // 更新画布数据（由 FlowCanvasContent 调用）
  // 关键：对比序列化结果，与当前 sheet 完全相同就不更新 project、不 markDirty。
  // 避免 React Flow 选中/拖拽中等 UI-only 变化反复触发自动保存（codex 必修 #5）
  // 五审 Codex R4 + Claude R2：同步基于 projectRef.current 算 next 并先推进 projectRef.current，
  // 再提交 setProject(next) 与 markDirty()，彻底消除同批次 A→B→A 时 updater 延迟导致的基准滞后与漏标脏
  const updateSheetData = useCallback(
    (sheetId: string, nodes: Node<FlowNodeData>[], edges: Edge[]) => {
      const current = projectRef.current;
      if (!current) return;
      const currentTarget = current.sheets.find((s) => s.id === sheetId);
      if (!currentTarget) return;

      const storageNodes = convertNodesToStorage(nodes);
      const storageEdges = convertEdgesToStorage(edges);

      // 用 key-order 无关的 deepEqual，避免外部导入数据 / 老存档的字段顺序差异产生假 dirty
      // P3D-1 codex 三审 Finding 1：节点比较前 strip 服务端独占 meta（created_at/updated_*等），
      // 否则刚 GET 的画布会因为反向通路缺字段被判 dirty → 触发空保存涨版本号。
      const sameNodes = deepEqualStorageNodes(currentTarget.nodes, storageNodes);
      const sameEdges = deepEqualStorage(currentTarget.connectors, storageEdges);
      if (sameNodes && sameEdges) {
        return;
      }

      const next: MultiCanvasProject = {
        ...current,
        sheets: current.sheets.map((sheet) => {
          if (sheet.id !== sheetId) return sheet;
          return {
            ...sheet,
            nodes: storageNodes as FlowDefinition['nodes'],
            connectors: storageEdges,
          };
        }),
        updatedAt: Date.now(),
      };
      projectRef.current = next;
      setProject(next);
      markDirty();
    },
    [markDirty]
  );

  // 获取完整项目数据（用于导出等）
  const getProjectData = useCallback((): MultiCanvasProject => {
    return project || createEmptyProject();
  }, [project]);

  // === P2G 新增：服务端 IO ===

  const loadFromServer = useCallback(async (id: number) => {
    // 关键：ref + state 必须同步切换。否则 setIsLoading(true) 触发 render 后，
    // useEffect(() => { canvasIdRef.current = canvasId }) 会用旧 state 把 ref 改回去，
    // 然后这次 GET 的回包发现 ref !== id → 自己丢弃自己
    canvasIdRef.current = id;
    serverVersionRef.current = null;
    setCanvasId(id);
    setServerVersion(null);
    setIsLoading(true);
    setServerError(null);
    setConflict(null);
    setAutoSaveDisabled(false);
    // P3D-2 step 2：loadFromServer 也要先切到 loading（fail-closed）
    setCanvasMetaState({ kind: 'loading' });
    try {
      const row = await apiGetCanvas(id);
      // 用户可能在 GET 期间又切走了
      if (canvasIdRef.current !== id) return;
      canvasIdRef.current = row.id;
      serverVersionRef.current = row.version;
      projectRef.current = row.data;
      setMissingLaneOwners(ownerlessServerLanes(row.data));
      setProject(row.data);
      setCanvasId(row.id);
      setServerVersion(row.version);
      // P3D-2 step 2：拿到 server meta 后切到 'server' 态
      setCanvasMetaState({
        kind: 'server',
        meta: {
          visibility: row.visibility,
          owner_id: row.owner_id,
          archived: row.archived,
        },
      });
      setDirty(false);
      setLastSavedAt(Date.now());
      resetDraftAutosaveSnapshot(id);
      bumpLoadRevision();
    } catch (err) {
      if (canvasIdRef.current !== id) return;
      setServerError(err as ApiError);
      throw err;
    } finally {
      // finally 里也校验身份：旧请求来收尾不该误关新 canvas 的 loading 状态
      if (canvasIdRef.current === id) {
        setIsLoading(false);
      }
    }
  }, [bumpLoadRevision]);

  const save = useCallback(async (): Promise<SaveResult> => {
    // 同步并发拦截：自动保存 timer 与手动点击可能同帧触发；React state 的 saving 异步挡不住
    if (saveInFlightRef.current) {
      return { status: 'skipped' };
    }

    const current = projectRef.current;
    if (!current) {
      throw new Error('no project to save');
    }
    // 用 ref 而非闭包变量，确保拿到此刻最新（callback deps 列表外更新的值也能看到）
    const capturedCanvasId = canvasIdRef.current;
    const capturedVersion = serverVersionRef.current;
    if (capturedCanvasId == null || capturedVersion == null) {
      throw new Error('no canvasId; call createOnServer first');
    }

    // 十二审 Codex R6：按 canvasId 进入引用计数暂停态（仅锁当前保存的画布，不误锁用户切去的另一画布），
    // 再捕获删除写戳与已接管草稿修订号，保证保存期间不会有更高 seq 的草稿 PUT 抢先落库
    saveInFlightRef.current = true;
    setSaving(true);
    setServerError(null);
    pauseDraftAutosave(capturedCanvasId);
    const capturedSeq = changeSeqRef.current;
    const deleteDraftStamp = nextDraftWriteStamp(capturedCanvasId);
    const adoptedDraftRevision = getAdoptedDraftRevision(capturedCanvasId);
    try {
      const result = await apiSaveCanvas(capturedCanvasId, capturedVersion, current);
      // 身份校验：用户在 PUT 期间可能切到别的 canvas，那回包不应污染当前 canvas 状态
      if (canvasIdRef.current !== capturedCanvasId) {
        return { status: 'discarded' };
      }

      // Day 3 D-4：merged=true 路径 — 服务端真合并 mergedData 含双方改动
      //
      // codex Day 3 末尾审复审 high #2 修法（B 方案；A 方案被戳穿不变量破坏）：
      //
      // 核心不变量：serverVersionRef.current 必须描述当前 projectRef.current 的服务端基线。
      //
      // A 方案错误（已废弃）：单边推进 serverVersionRef = result.version 但保留 projectRef
      // = mergedFromVersion 基线 + 后续编辑 → 不变量破坏 → 下次 save baseVersion = result.version
      // = server currentVersion → 进直接保存路径覆盖 mergedData → A 改动丢失。
      //
      // B 方案：changeSeq 不等时 **server-side state 全部不动**（保不变量）：
      // - serverVersionRef 不推进（保持 mergedFromVersion）→ 下次 save 用旧 baseVersion
      //   → 服务端再次走合并路径自动并入 A 改动（与"未做这次合并"等价但保留本地编辑）
      // - project 不替换（保留本地后续编辑）
      // - dirty 保持 true → 下个防抖 save
      // - 不删草稿（与 base_version_expired 同策略保留兜底）
      //
      // 5 人内网下第二轮合并便宜，用户感知 = "保存期间继续编辑 → 下轮 save 时再次合并 A 改动"。
      if (result.merged) {
        // Day 4 D-13 + M3：进入 merged 分支立即冻结 appliedToLocal
        // 后续任何 await / setState 都不能再读 changeSeqRef.current，避免异步漂移导致判定与实际行为不一致
        const appliedToLocal = changeSeqRef.current === capturedSeq;

        // Day 4 F-6 + H4：纯函数 plan 把 B 方案不变量提升为类型不变量
        // defer plan 在类型层就不能携带 newVersion/newProjectData 等推进字段 → 绕过的可能性被编译期堵住
        const plan = planMergedSave(appliedToLocal, {
          version: result.version,
          mergedFromVersion: result.mergedFromVersion,
          mergedData: result.mergedData,
          report: result.report,
        });

        // 标志型 state 两路径都做（不影响合并基线一致性）
        setLastSavedAt(Date.now());
        setConflict(null);
        setAutoSaveDisabled(false);

        if (plan.action === 'apply') {
          // 默认路径（无后续编辑）：整体替换 + 推进 ref + 清 dirty + 删草稿
          serverVersionRef.current = plan.newVersion;
          setServerVersion(plan.newVersion);
          setMissingLaneOwners(ownerlessServerLanes(plan.newProjectData));
          setProject(plan.newProjectData);
          projectRef.current = plan.newProjectData;
          bumpLoadRevision();
          setDirty(false);
          try {
            const delRes = await apiDeleteDraft(capturedCanvasId, deleteDraftStamp, {
              matchOwnOrExpected: true,
              expectedRevision: adoptedDraftRevision,
              minBaseVersion: plan.newVersion,
            });
            // 十三审 Codex R4：仅当当前仍属于发起 DELETE 时的画布与账号会话，才允许回写本地修订号缓存
            if (isDraftCanvasSessionActive(capturedCanvasId, deleteDraftStamp.clientId)) {
              if (delRes.deleted) {
                if (typeof delRes.revision === 'number') {
                  setKnownDraftRevision(capturedCanvasId, delRes.revision);
                }
                clearAdoptedDraftRevision(capturedCanvasId);
              } else if (delRes.staleIgnored) {
                clearAdoptedDraftRevision(capturedCanvasId);
                clearKnownDraftRevision(capturedCanvasId);
              }
            }
          } catch (delErr) {
            console.warn('[draft] delete after merged save failed', delErr);
          }
          resetDraftAutosaveSnapshot(capturedCanvasId);
        } else {
          // plan.action === 'defer'：B 方案保持不变量
          // 编译期保证：plan 这里没有 newVersion/newProjectData 等字段可访问
          console.warn(`[merge] ${plan.reason}: keep local edits; next save will re-merge`);
        }

        return {
          status: 'merged',
          version: result.version,
          mergedFromVersion: result.mergedFromVersion,
          report: result.report,
          appliedToLocal,
        };
      }

      // 直接保存路径（baseVersion === currentVersion，无合并）
      // 真正 ref-first：先同步 ref，再 setState，避免极短窗口内二次 save 用旧 baseVersion
      serverVersionRef.current = result.version;
      setServerVersion(result.version);
      setLastSavedAt(Date.now());
      setConflict(null);
      setAutoSaveDisabled(false);
      // 关键：只在序号未变时才清 dirty，否则保留让下个 5s 防抖再保存
      if (changeSeqRef.current === capturedSeq) {
        setDirty(false);
      }
      // 阶段 4 P4E + P4 三审 #3-a：主版本保存成功 → 清掉自己的草稿
      // 必须 await 让 DELETE 完成后再 reset+resume，否则旧 PUT 仍可能晚到把已删草稿复活
      try {
        const delRes = await apiDeleteDraft(capturedCanvasId, deleteDraftStamp, {
          matchOwnOrExpected: true,
          expectedRevision: adoptedDraftRevision,
          minBaseVersion: result.version,
        });
        // 十三审 Codex R4：仅当当前仍属于发起 DELETE 时的画布与账号会话，才允许回写本地修订号缓存
        if (isDraftCanvasSessionActive(capturedCanvasId, deleteDraftStamp.clientId)) {
          if (delRes.deleted) {
            if (typeof delRes.revision === 'number') {
              setKnownDraftRevision(capturedCanvasId, delRes.revision);
            }
            clearAdoptedDraftRevision(capturedCanvasId);
          } else if (delRes.staleIgnored) {
            clearAdoptedDraftRevision(capturedCanvasId);
            clearKnownDraftRevision(capturedCanvasId);
          }
        }
      } catch (delErr) {
        console.warn('[draft] delete after main save failed', delErr);
      }
      // codex P4 二审 #3 + 十三审 Claude R5：仅重置本画布的 snapshot 基线
      resetDraftAutosaveSnapshot(capturedCanvasId);
      return { status: 'saved' };
    } catch (err) {
      // 同样身份校验：旧 canvas 的网络错误不该写到新 canvas state
      if (canvasIdRef.current !== capturedCanvasId) {
        return { status: 'discarded' };
      }
      // 任何保存失败都暂停自动保存，避免循环重试 / 用户感知不到
      setAutoSaveDisabled(true);
      // Day 4 F-16b：catch 块决策走 saveErrorDispatcher 纯函数 plan
      // (h) 类型层守门：plan.shouldDeleteDraft 是字面 false，不调 apiDeleteDraft
      // L2 修法（codex 05 末尾审）：switch + never 穷尽检查 — SaveErrorPlan 新增 action 时编译期强制处理
      // F-14b 修法（C 选项）：setServerError 挪到 rethrow 分支
      // 原因：BFV [887] 错误兜底页判 `serverError || !project` 退化整个画布；conflict/base_version_expired
      // 路径下错误兜底页会覆盖 ConflictResolutionDialog/BaseVersionExpiredDialog 让弹窗永远不渲染。
      // setConflict + setAutoSaveDisabled 已经表达了"保存冲突待处理"的语义，serverError 仅用于真致命错误。
      // F-17 M1 修法：planSaveError 入参改为 unknown + 形状守卫，防 catch 接到非 ApiError 二次异常
      const errorPlan = planSaveError(err);
      switch (errorPlan.action) {
        case 'base_version_expired':
          setConflict({
            currentVersion: errorPlan.currentVersion,
            reason: errorPlan.conflictReason,
          });
          return errorPlan.returnValue;
        case 'conflict':
          setConflict({
            currentVersion: errorPlan.currentVersion,
            reason: errorPlan.conflictReason,
            conflicts: errorPlan.conflicts,
          });
          return errorPlan.returnValue;
        case 'forbidden_remove': {
          // v1.16.2：服务端拒删（公共画布 + 普通用户物删 / 普通用户软删整画布）
          // 不 setServerError（避免 BFV [887] 兜底页吞掉提示）
          // 重载主版本撤销前端"幽灵删除"——浏览器 React Flow state 把节点拿回来
          // hook 不直接调 reload；BFV 监听到 status='forbidden_remove' 走 discardAndReload + Toast
          // 本地 dirty 改动会丢；这是合理代价（用户的删除动作本来就被拒了，其他改动也基于"已删节点"）
          // 重启 autosave，让用户后续编辑能继续保存
          setAutoSaveDisabled(false);
          return errorPlan.returnValue;
        }
        case 'rethrow': {
          // 真致命错误（非 409 / 数据形状非法）才 setServerError，让 BFV 错误兜底页 / SaveStatus--error 渲染
          // F-17 M1：errorPlan.error 在非 ApiError 路径下是占位（status=0），仍是 ApiError shape；
          //   写 serverError 让 BFV 兜底页能显示原始错误兜底文案；hook 内仍 throw 原始 err 保 stack trace
          setServerError(errorPlan.error);
          // 保留 throw err 而非 throw errorPlan.error 以维持旧语义（codex 05 R3 原话）
          throw err;
        }
        default: {
          const _exhaustive: never = errorPlan;
          void _exhaustive;
          // 防御性兜底：未来新增 action 未处理时仍走 rethrow 路径设 serverError
          setServerError({ status: 0, error: 'unknown_action' });
          throw err;
        }
      }
    } finally {
      saveInFlightRef.current = false;
      // saving 是本次 operation 自己打开的全局 UI 状态，不按 canvas 身份关 ——
      // saveInFlightRef 已保证全局互斥，唯一的 owner 就是当前这次 save，无条件释放
      setSaving(false);
      // 十二审 Codex R6：仅释放当前画布的引用计数锁并保留 2s 尾缓冲
      releaseMainSavePause(capturedCanvasId, 2000);
    }
  }, [bumpLoadRevision]);

  const discardAndReload = useCallback(async () => {
    const capturedCanvasId = canvasIdRef.current;
    if (capturedCanvasId == null) {
      throw new Error('no canvasId to reload');
    }
    setIsLoading(true);
    setServerError(null);
    // P3D-2 step 2：reload 期间先切 loading（fail-closed）
    setCanvasMetaState({ kind: 'loading' });
    try {
      const row = await apiGetCanvas(capturedCanvasId);
      // 用户在 GET 期间切走了，丢弃结果
      if (canvasIdRef.current !== capturedCanvasId) return;
      serverVersionRef.current = row.version;
      projectRef.current = row.data;
      setMissingLaneOwners(ownerlessServerLanes(row.data));
      setProject(row.data);
      setServerVersion(row.version);
      // P3D-2 step 2：拿到新 server meta 后切到 'server' 态
      // （服务端 PATCH visibility/archived 后用户 reload 会看到新值）
      setCanvasMetaState({
        kind: 'server',
        meta: {
          visibility: row.visibility,
          owner_id: row.owner_id,
          archived: row.archived,
        },
      });
      setDirty(false);
      setConflict(null);
      setAutoSaveDisabled(false);
      setLastSavedAt(Date.now());
      resetDraftAutosaveSnapshot(capturedCanvasId);
      bumpLoadRevision();
    } catch (err) {
      if (canvasIdRef.current !== capturedCanvasId) return;
      setServerError(err as ApiError);
      throw err;
    } finally {
      // 身份校验：旧 reload 不要误关新 canvas 的 loading
      if (canvasIdRef.current === capturedCanvasId) {
        setIsLoading(false);
      }
    }
  }, [bumpLoadRevision]);

  /** Day 4 D-2 + H1：ConflictResolutionDialog "继续编辑草稿"按钮调用此封装
   * 清 conflict state + 恢复 autosave，但**不动** serverVersionRef / projectRef / dirty / 草稿
   * B 方案不变量：下次 save 用旧 baseVersion 让服务端再合并 */
  const clearConflictAndResumeAutosave = useCallback(() => {
    setConflict(null);
    setAutoSaveDisabled(false);
  }, []);

  const createOnServer = useCallback(
    async (input: {
      name: string;
      description?: string;
      visibility: 'public' | 'private';
      is_public_to_guest?: boolean;
      currentUserId: number;
    }) => {
      // 同步并发拦截：避免双击"另存到服务器"创建两份
      if (saveInFlightRef.current) {
        throw new Error('another save in flight');
      }
      const current = projectRef.current;
      if (!current) {
        throw new Error('no project to create');
      }
      // 捕获"进入函数时挂载在哪个 canvas"。createOnServer 通常在 canvasIdRef=null 时调用，
      // 但用户也可能在已有 canvas 时点"另存到服务器"克隆一份。
      // POST 期间用户切到别的 canvas → 回包不能改 ref/state 也不能让 caller 写 URL
      const capturedCanvasId = canvasIdRef.current;
      const capturedSeq = changeSeqRef.current;
      saveInFlightRef.current = true;
      setSaving(true);
      setServerError(null);
      try {
        const result = await apiCreateCanvas({
          name: input.name,
          description: input.description,
          visibility: input.visibility,
          is_public_to_guest: input.is_public_to_guest,
          // 同步 data.name 与外层 name，避免列表名和画布标题不一致
          data: { ...current, name: input.name },
        });
        // 身份校验：POST 期间用户切走了 → 不污染当前 canvas
        // discarded=true 让 caller 跳过 setSearchParams（不让 URL 飞到这个新建 id）
        if (canvasIdRef.current !== capturedCanvasId) {
          return { ...result, discarded: true as const };
        }
        // 关键：先同步更新 ref，再 setState。
        // 这样 caller 的 setSearchParams 触发 fetch effect 重跑时，
        // 短路条件（canvasIdRef===prop && serverVersionRef!=null && projectRef!=null）能命中，跳过 refetch
        canvasIdRef.current = result.id;
        serverVersionRef.current = result.version;
        setCanvasId(result.id);
        setServerVersion(result.version);
        // P3D-2 step 2：刚创建的画布元信息从 input 派生（与服务端 createCanvas 逻辑一致）
        // - visibility 是用户提交的
        // - owner_id：private 画布 = currentUserId；public 画布 = null（服务端 §3.1）
        // - archived 永远 false
        // 这样 canvasMetaState 立刻进入 'server' 态，canWriteCanvas 能正确放行。
        // 不进入 'loading' 是因为我们有 input.* 真值，不需要再走 fetch refetch（短路命中）。
        setCanvasMetaState({
          kind: 'server',
          meta: {
            visibility: input.visibility,
            owner_id: input.visibility === 'private' ? input.currentUserId : null,
            archived: false,
          },
        });
        setLastSavedAt(Date.now());
        setConflict(null);
        setAutoSaveDisabled(false);
        if (changeSeqRef.current === capturedSeq) {
          setDirty(false);
        }
        return { ...result, discarded: false as const };
      } catch (err) {
        // [DEBUG #15] createOnServer catch
        console.error('[DEBUG#15 createOnServer] catch', {
          err,
          errStringified: JSON.stringify(err),
          capturedCanvasId,
          currentCanvasId: canvasIdRef.current,
          willPolluteState: canvasIdRef.current === capturedCanvasId,
        });
        if (canvasIdRef.current !== capturedCanvasId) {
          // 旧操作的错误不污染新 canvas state，但仍向 caller 透传错误
          throw err;
        }
        setServerError(err as ApiError);
        setAutoSaveDisabled(true);
        throw err;
      } finally {
        saveInFlightRef.current = false;
        // saving 是本次 operation 自己打开的全局 UI 状态，无条件释放
        // （之前按 canvas id 校验会导致首次 createOnServer 因 captured=null、ref=新id 永久卡 saving=true）
        setSaving(false);
      }
    },
    []
  );

  // === 自动保存：dirty + canvasId + 未冲突 + 未保存中 → 5s 防抖触发 save() ===
  const AUTOSAVE_DEBOUNCE_MS = 5000;
  // saveRef：让定时器拿到最新 save 闭包；不把 save 直接放进 effect deps，避免每次 save 重建定时器
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  useEffect(() => {
    if (!dirty) return;
    if (canvasId == null) return; // 未挂接服务端 → 必须用户手动"另存到服务器"
    if (saving) return;
    if (autoSaveDisabled) return;
    // codex 取舍审 H1：未 ack 公共画布 / 复制流程进行中等场景，外部传 autosaveLocked=true 锁 autosave，
    // 防试探编辑被 PUT 到公共画布。dirty 保留 → 解锁后自然恢复。
    if (autosaveLocked) return;

    const timer = setTimeout(() => {
      // catch 必须有：避免未挂接 promise 错误飞到 window.onerror
      saveRef.current().catch((err) => {
        console.error('自动保存失败:', err);
      });
    }, AUTOSAVE_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [dirty, canvasId, saving, autoSaveDisabled, autosaveLocked, project]);

  return {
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
    isLoading,
    loadRevision,
    missingLaneOwners,
    canvasId,
    serverVersion,
    dirty,
    saving,
    serverError,
    conflict,
    autoSaveDisabled,
    lastSavedAt,
    canvasMetaState,
    loadFromServer,
    save,
    createOnServer,
    discardAndReload,
    clearConflictAndResumeAutosave,
    autosaveLocked,
  };
}
