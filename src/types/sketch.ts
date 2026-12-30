// 会议室大屏触控手绘白板（/sketch MVP）共享数据结构与常量
// 严格对齐 docs/规划/触控手绘白板/方案_20261229_v0.6.md §3.2

export type SketchNodeType = 'process' | 'decision' | 'terminator';
export type SketchTerminatorSubType = 'start' | 'end';
export type SketchSide = 'top' | 'right' | 'bottom' | 'left';
export type SketchToolMode = 'recognize' | 'freehand' | 'erase' | 'select';
export type SlashSlant = 'pos' | 'neg';

export interface SketchPoint {
  x: number;
  y: number;
}

export interface SketchViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface SketchBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface SketchStroke {
  id: string;
  points: SketchPoint[];
  color: string;
  width: number;
}

export interface SketchNode {
  id: string;
  type: SketchNodeType;
  subType?: SketchTerminatorSubType;
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  inkStrokes: SketchStroke[];
}

export interface SketchEdge {
  id: string;
  sourceId: string;
  targetId: string;
  sourceSide: SketchSide;
  targetSide: SketchSide;
}

export interface SketchDocument {
  version: 1;
  sessionId: string;
  title: string;
  nodes: SketchNode[];
  edges: SketchEdge[];
  freeStrokes: SketchStroke[];
  sessionOwnerId: number | null;
  convertedCanvasId?: number | null;
  updatedAt: number;
}

export interface PendingSlash {
  slashId: number;
  targetKind: 'node' | 'edge';
  targetId: string;
  slant: SlashSlant;
  stroke: SketchStroke;
  upAtMs: number;
  claimed: boolean;
}

export type RecognizeResult =
  | {
      kind: 'node_ink';
      nodeId: string;
      localStroke: SketchStroke;
      flushedStroke: SketchStroke | null;
    }
  | {
      kind: 'delete_node';
      targetId: string;
      flushedStroke: SketchStroke | null;
    }
  | {
      kind: 'delete_edge';
      targetId: string;
      flushedStroke: SketchStroke | null;
    }
  | {
      kind: 'add_edge';
      sourceId: string;
      targetId: string;
      sourceSide: SketchSide;
      targetSide: SketchSide;
      flushedStroke: SketchStroke | null;
    }
  | {
      kind: 'noop_duplicate_edge';
      flushedStroke: SketchStroke | null;
    }
  | {
      kind: 'pending_slash';
      pending: PendingSlash;
      flushedStroke: SketchStroke | null;
    }
  | {
      kind: 'add_node';
      nodeType: SketchNodeType;
      subType?: SketchTerminatorSubType;
      bounds: { x: number; y: number; width: number; height: number };
      rawStroke: SketchStroke;
      originNodeId: string | null;
      flushedStroke: SketchStroke | null;
    }
  | {
      kind: 'free_stroke';
      stroke: SketchStroke;
      flushedStroke: SketchStroke | null;
    };

/** 手掌大面积贴屏接触尺寸阈值（CSS px，可按目标大屏真机标定调整） */
export const PALM_MAX_CONTACT_PX = 42;

export const SKETCH_ZOOM_MIN = 0.25;
export const SKETCH_ZOOM_MAX = 3.0;
export const SLASH_WINDOW_MS = 500;
export const SLASH_TIMER_DELAY_MS = 501;

export const SKETCH_LIMITS = {
  maxNodes: 80,
  maxEdges: 200,
  maxNodeInkStrokes: 20,
  maxFreeStrokes: 200,
  maxTotalStrokes: 1000,
  maxPersistedPoints: 60,
  maxStorageBytes: 1_500_000,
} as const;

export const SKETCH_MIN_NODE_SIZE: Record<
  SketchNodeType,
  { readonly width: number; readonly height: number }
> = {
  process: { width: 180, height: 68 },
  decision: { width: 180, height: 96 },
  terminator: { width: 160, height: 58 },
};

export const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export const DEFAULT_STROKE_COLOR = '#1f2937';
export const DEFAULT_STROKE_WIDTH = 3;
