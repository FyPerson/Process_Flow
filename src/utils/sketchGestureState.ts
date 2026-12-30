// /sketch 触控手绘白板统一指针手势状态机（纯函数）
// 严格对齐 方案_20261229_v0.6.md §3.3.1：
// - 全链路不以 isPrimary 过滤或阻断触控单指启动（手掌先贴屏被过滤后，后续手指 isPrimary=false 仍可流畅书写）
// - 显式维护 pinchIds: [id1, id2]，任一参与指退出即进入 cooldown_until_all_up 冻结至全抬起
// - 6 态（idle / drawing / dragging / panning / pinching / cooldown_until_all_up）完备退出与幂等取消

import {
  PALM_MAX_CONTACT_PX,
  SKETCH_ZOOM_MAX,
  SKETCH_ZOOM_MIN,
  type SketchPoint,
  type SketchToolMode,
  type SketchViewport,
} from '../types/sketch.ts';

export type SketchGesturePhase =
  | 'idle'
  | 'drawing'
  | 'dragging'
  | 'panning'
  | 'pinching'
  | 'cooldown_until_all_up';

export interface PointerInput {
  pointerId: number;
  pointerType: string;
  isPrimary?: boolean;
  button?: number;
  x: number;
  y: number;
  width?: number;
  height?: number;
}

export interface PinchAnchor {
  midScreen: SketchPoint;
  dist: number;
  viewport: SketchViewport;
}

export interface SketchGestureState {
  phase: SketchGesturePhase;
  activePointers: ReadonlyMap<number, SketchPoint>;
  activePointerTypes: ReadonlyMap<number, string>;
  pinchIds: readonly [number, number] | null;
  activePointerId: number | null;
  dragNodeId: string | null;
  dragOrigin: SketchPoint | null;
  dragStartScreen: SketchPoint | null;
  panStartScreen: SketchPoint | null;
  panStartViewport: SketchViewport | null;
  pinchAnchor: PinchAnchor | null;
  draftScreenPoints: readonly SketchPoint[];
}

export type GestureEffect =
  | { type: 'capture_pointer'; pointerId: number }
  | { type: 'commit_stroke'; screenPoints: readonly SketchPoint[] }
  | { type: 'discard_stroke' }
  | { type: 'flush_pending_slash' }
  | { type: 'update_drag'; nodeId: string; x: number; y: number }
  | { type: 'commit_drag'; nodeId: string; x: number; y: number; origin: SketchPoint }
  | { type: 'rollback_drag'; nodeId: string; origin: SketchPoint }
  | { type: 'update_viewport'; viewport: SketchViewport };

export interface GestureTransitionResult {
  state: SketchGestureState;
  effects: GestureEffect[];
}

export interface PointerDownContext {
  toolMode: SketchToolMode;
  viewport: SketchViewport;
  /** 选择模式下命中节点的回调（返回被点中节点及其当前世界坐标） */
  hitNode?: { id: string; x: number; y: number } | null;
}

export interface PointerMoveContext {
  viewport: SketchViewport;
}

export function createInitialGestureState(): SketchGestureState {
  return {
    phase: 'idle',
    activePointers: new Map(),
    activePointerTypes: new Map(),
    pinchIds: null,
    activePointerId: null,
    dragNodeId: null,
    dragOrigin: null,
    dragStartScreen: null,
    panStartScreen: null,
    panStartViewport: null,
    pinchAnchor: null,
    draftScreenPoints: [],
  };
}

export function isPalmTouch(input: Pick<PointerInput, 'pointerType' | 'width' | 'height'>): boolean {
  if (input.pointerType !== 'touch') return false;
  const w = typeof input.width === 'number' && Number.isFinite(input.width) ? input.width : 0;
  const h = typeof input.height === 'number' && Number.isFinite(input.height) ? input.height : 0;
  return w > PALM_MAX_CONTACT_PX || h > PALM_MAX_CONTACT_PX;
}

function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.min(SKETCH_ZOOM_MAX, Math.max(SKETCH_ZOOM_MIN, z));
}

function midpoint(a: SketchPoint, b: SketchPoint): SketchPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function distance(a: SketchPoint, b: SketchPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function clonePointers(src: ReadonlyMap<number, SketchPoint>): Map<number, SketchPoint> {
  return new Map(src);
}

function clonePointerTypes(src: ReadonlyMap<number, string>): Map<number, string> {
  return new Map(src);
}

function sanitizeViewport(vp: SketchViewport): SketchViewport {
  return {
    x: Number.isFinite(vp.x) ? vp.x : 0,
    y: Number.isFinite(vp.y) ? vp.y : 0,
    zoom: clampZoom(vp.zoom),
  };
}

function clearSinglePointerFields(
  base: SketchGestureState,
  phase: SketchGesturePhase,
  activePointers: ReadonlyMap<number, SketchPoint>,
  activePointerTypes: ReadonlyMap<number, string>,
): SketchGestureState {
  return {
    ...base,
    phase,
    activePointers,
    activePointerTypes,
    pinchIds: null,
    activePointerId: null,
    dragNodeId: null,
    dragOrigin: null,
    dragStartScreen: null,
    panStartScreen: null,
    panStartViewport: null,
    pinchAnchor: null,
    draftScreenPoints: [],
  };
}

export function reducePointerDown(
  state: SketchGestureState,
  input: PointerInput,
  ctx: PointerDownContext,
): GestureTransitionResult {
  // Step 1：手掌贴屏过滤（直接丢弃、不登记活跃触点）
  if (isPalmTouch(input)) {
    return { state, effects: [] };
  }

  // 鼠标仅接受左键启动（非左键忽略）
  if (input.pointerType === 'mouse' && input.button !== undefined && input.button !== 0) {
    return { state, effects: [] };
  }

  // 非空闲状态下，忽略非触控（mouse/pen）杂散并发指针（覆盖 drawing/dragging/panning/pinching/cooldown）
  if (
    input.pointerType !== 'touch' &&
    state.phase !== 'idle' &&
    input.pointerId !== state.activePointerId
  ) {
    return { state, effects: [] };
  }

  const pt: SketchPoint = { x: input.x, y: input.y };
  const nextPointers = clonePointers(state.activePointers);
  const nextTypes = clonePointerTypes(state.activePointerTypes);
  nextPointers.set(input.pointerId, pt);
  nextTypes.set(input.pointerId, input.pointerType);

  // Step 6：冷却期禁止启动新单指动作或重新进入双指缩放
  if (state.phase === 'cooldown_until_all_up') {
    return {
      state: { ...state, activePointers: nextPointers, activePointerTypes: nextTypes },
      effects: [],
    };
  }

  // Step 5：已处于 pinching 时收到第 3+ 触点，仅登记，保持原 pinchIds 不变
  if (state.phase === 'pinching') {
    return {
      state: { ...state, activePointers: nextPointers, activePointerTypes: nextTypes },
      effects: [],
    };
  }

  const safeViewport = sanitizeViewport(ctx.viewport);

  // Step 3：单指启动（无触控 isPrimary 限制！）
  if (state.phase === 'idle' && nextPointers.size === 1) {
    const effects: GestureEffect[] = [{ type: 'capture_pointer', pointerId: input.pointerId }];
    if (ctx.toolMode === 'recognize' || ctx.toolMode === 'freehand' || ctx.toolMode === 'erase') {
      return {
        state: {
          ...clearSinglePointerFields(state, 'drawing', nextPointers, nextTypes),
          activePointerId: input.pointerId,
          draftScreenPoints: [pt],
        },
        effects,
      };
    }
    // 选择模式：命中节点则拖动，否则平移画布
    if (ctx.hitNode) {
      return {
        state: {
          ...clearSinglePointerFields(state, 'dragging', nextPointers, nextTypes),
          activePointerId: input.pointerId,
          dragNodeId: ctx.hitNode.id,
          dragOrigin: { x: ctx.hitNode.x, y: ctx.hitNode.y },
          dragStartScreen: pt,
        },
        effects,
      };
    }
    return {
      state: {
        ...clearSinglePointerFields(state, 'panning', nextPointers, nextTypes),
        activePointerId: input.pointerId,
        panStartScreen: pt,
        panStartViewport: safeViewport,
      },
      effects,
    };
  }

  // Step 4：第 2 个触控指针到达且两活跃指针均为 touch 时才切入双指缩放（防 mouse+touch 误拼）
  const entries = Array.from(nextPointers.entries());
  const bothTouch =
    entries.length === 2 &&
    nextTypes.get(entries[0][0]) === 'touch' &&
    nextTypes.get(entries[1][0]) === 'touch';
  if (
    bothTouch &&
    (state.phase === 'idle' ||
      state.phase === 'drawing' ||
      state.phase === 'dragging' ||
      state.phase === 'panning')
  ) {
    const effects: GestureEffect[] = [];
    if (state.phase === 'drawing') {
      effects.push({ type: 'discard_stroke' }, { type: 'flush_pending_slash' });
    } else if (state.phase === 'dragging' && state.dragNodeId && state.dragOrigin) {
      effects.push({
        type: 'rollback_drag',
        nodeId: state.dragNodeId,
        origin: state.dragOrigin,
      });
    }
    const [id1, p1] = entries[0];
    const [id2, p2] = entries[1];
    const anchor: PinchAnchor = {
      midScreen: midpoint(p1, p2),
      dist: Math.max(1, distance(p1, p2)),
      viewport: safeViewport,
    };
    return {
      state: {
        ...clearSinglePointerFields(state, 'pinching', nextPointers, nextTypes),
        pinchIds: [id1, id2],
        pinchAnchor: anchor,
      },
      effects,
    };
  }

  // 鼠标/笔正在 drawing/dragging/panning 时来了额外 touch：不切 pinching，也不污染主手势
  if (
    (state.phase === 'drawing' || state.phase === 'dragging' || state.phase === 'panning') &&
    state.activePointerId !== null &&
    nextTypes.get(state.activePointerId) !== 'touch'
  ) {
    return { state, effects: [] };
  }

  return {
    state: { ...state, activePointers: nextPointers, activePointerTypes: nextTypes },
    effects: [],
  };
}

export function reducePointerMove(
  state: SketchGestureState,
  input: PointerInput,
  ctx: PointerMoveContext,
): GestureTransitionResult {
  // 未登记的指针（例如被过滤的手掌）直接幂等忽略
  if (!state.activePointers.has(input.pointerId)) {
    return { state, effects: [] };
  }

  const pt: SketchPoint = { x: input.x, y: input.y };
  const nextPointers = clonePointers(state.activePointers);
  nextPointers.set(input.pointerId, pt);

  if (state.phase === 'drawing' && state.activePointerId === input.pointerId) {
    return {
      state: {
        ...state,
        activePointers: nextPointers,
        draftScreenPoints: [...state.draftScreenPoints, pt],
      },
      effects: [],
    };
  }

  if (
    state.phase === 'dragging' &&
    state.activePointerId === input.pointerId &&
    state.dragNodeId &&
    state.dragOrigin &&
    state.dragStartScreen
  ) {
    const zoom = clampZoom(ctx.viewport.zoom);
    const nextX = state.dragOrigin.x + (pt.x - state.dragStartScreen.x) / zoom;
    const nextY = state.dragOrigin.y + (pt.y - state.dragStartScreen.y) / zoom;
    return {
      state: { ...state, activePointers: nextPointers },
      effects: [{ type: 'update_drag', nodeId: state.dragNodeId, x: nextX, y: nextY }],
    };
  }

  if (
    state.phase === 'panning' &&
    state.activePointerId === input.pointerId &&
    state.panStartScreen &&
    state.panStartViewport
  ) {
    const nextViewport: SketchViewport = {
      x: state.panStartViewport.x + (pt.x - state.panStartScreen.x),
      y: state.panStartViewport.y + (pt.y - state.panStartScreen.y),
      zoom: state.panStartViewport.zoom,
    };
    return {
      state: { ...state, activePointers: nextPointers },
      effects: [{ type: 'update_viewport', viewport: nextViewport }],
    };
  }

  if (state.phase === 'pinching' && state.pinchIds && state.pinchAnchor) {
    const [id1, id2] = state.pinchIds;
    if (input.pointerId !== id1 && input.pointerId !== id2) {
      return { state: { ...state, activePointers: nextPointers }, effects: [] };
    }
    const p1 = nextPointers.get(id1);
    const p2 = nextPointers.get(id2);
    if (!p1 || !p2) {
      return { state: { ...state, activePointers: nextPointers }, effects: [] };
    }
    const curMid = midpoint(p1, p2);
    const curDist = Math.max(1, distance(p1, p2));
    const anchorVp = state.pinchAnchor.viewport;
    const nextZoom = clampZoom(anchorVp.zoom * (curDist / state.pinchAnchor.dist));
    const worldAnchorX = (state.pinchAnchor.midScreen.x - anchorVp.x) / anchorVp.zoom;
    const worldAnchorY = (state.pinchAnchor.midScreen.y - anchorVp.y) / anchorVp.zoom;
    const nextViewport: SketchViewport = {
      x: curMid.x - worldAnchorX * nextZoom,
      y: curMid.y - worldAnchorY * nextZoom,
      zoom: nextZoom,
    };
    return {
      state: { ...state, activePointers: nextPointers },
      effects: [{ type: 'update_viewport', viewport: nextViewport }],
    };
  }

  return {
    state: { ...state, activePointers: nextPointers },
    effects: [],
  };
}

export function reducePointerEnd(
  state: SketchGestureState,
  input: Pick<PointerInput, 'pointerId' | 'x' | 'y'>,
  endKind: 'pointerup' | 'pointercancel' | 'lostpointercapture',
  ctx: PointerMoveContext,
): GestureTransitionResult {
  // 幂等空操作：手掌被过滤后的 up/cancel 或重复 cancel 绝不影响进行中手势
  if (!state.activePointers.has(input.pointerId)) {
    return { state, effects: [] };
  }

  const nextPointers = clonePointers(state.activePointers);
  const nextTypes = clonePointerTypes(state.activePointerTypes);
  nextPointers.delete(input.pointerId);
  nextTypes.delete(input.pointerId);
  const nextPhaseIfEmpty: SketchGesturePhase =
    nextPointers.size === 0 ? 'idle' : 'cooldown_until_all_up';

  if (state.phase === 'pinching' && state.pinchIds) {
    const [id1, id2] = state.pinchIds;
    // 非参与缩放的第 3+ 指抬起：保持 pinching 与原 pinchIds 不变
    if (input.pointerId !== id1 && input.pointerId !== id2) {
      return {
        state: { ...state, activePointers: nextPointers, activePointerTypes: nextTypes },
        effects: [],
      };
    }
    // 参与缩放的两指之一退出：无论剩余 2、1 或 0 指均停止缩放，非空则冻结至全抬起
    return {
      state: clearSinglePointerFields(state, nextPhaseIfEmpty, nextPointers, nextTypes),
      effects: [],
    };
  }

  // 单指活动态下，无关指针抬起仅移除该指针，绝不破坏正在进行的 drawing/dragging/panning
  if (
    (state.phase === 'drawing' || state.phase === 'dragging' || state.phase === 'panning') &&
    state.activePointerId !== input.pointerId
  ) {
    return {
      state: { ...state, activePointers: nextPointers, activePointerTypes: nextTypes },
      effects: [],
    };
  }

  if (state.phase === 'drawing' && state.activePointerId === input.pointerId) {
    const effects: GestureEffect[] = [];
    if (endKind === 'pointerup') {
      const last = state.draftScreenPoints[state.draftScreenPoints.length - 1];
      const finalPoints =
        last && last.x === input.x && last.y === input.y
          ? state.draftScreenPoints
          : [...state.draftScreenPoints, { x: input.x, y: input.y }];
      effects.push({ type: 'commit_stroke', screenPoints: finalPoints });
    } else {
      effects.push({ type: 'discard_stroke' }, { type: 'flush_pending_slash' });
    }
    return {
      state: clearSinglePointerFields(state, nextPhaseIfEmpty, nextPointers, nextTypes),
      effects,
    };
  }

  if (
    state.phase === 'dragging' &&
    state.activePointerId === input.pointerId &&
    state.dragNodeId &&
    state.dragOrigin &&
    state.dragStartScreen
  ) {
    const effects: GestureEffect[] = [];
    if (endKind === 'pointerup') {
      const zoom = clampZoom(ctx.viewport.zoom);
      const finalX = state.dragOrigin.x + (input.x - state.dragStartScreen.x) / zoom;
      const finalY = state.dragOrigin.y + (input.y - state.dragStartScreen.y) / zoom;
      effects.push({
        type: 'commit_drag',
        nodeId: state.dragNodeId,
        x: finalX,
        y: finalY,
        origin: state.dragOrigin,
      });
    } else {
      effects.push({
        type: 'rollback_drag',
        nodeId: state.dragNodeId,
        origin: state.dragOrigin,
      });
    }
    return {
      state: clearSinglePointerFields(state, nextPhaseIfEmpty, nextPointers, nextTypes),
      effects,
    };
  }

  // panning 退出分支（R3 闭环）：保留当前视口，按剩余触点数回 idle 或入 cooldown_until_all_up
  if (state.phase === 'panning' && state.activePointerId === input.pointerId) {
    return {
      state: clearSinglePointerFields(state, nextPhaseIfEmpty, nextPointers, nextTypes),
      effects: [],
    };
  }

  return {
    state: clearSinglePointerFields(state, nextPhaseIfEmpty, nextPointers, nextTypes),
    effects: [],
  };
}
