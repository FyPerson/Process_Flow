// DraftSandbox localStorage 持久化
//
// 设计：方案 §3.3 — localStorage 单 key，刷新页面恢复
//
// 关键约束：
//   - 数据仅在本设备本浏览器（不跨设备同步，不入服务端数据库）
//   - debounce 500ms 写入：避免拖动节点时频繁写 localStorage
//   - viewport 不持久化（2026-05-14 拍板）：刷新 fitView 重置视角，简化数据结构
//   - version 字段防未来 schema 升级（D-8 L1 拍板的迁移原则）：
//       破坏性变更（删字段/改语义）→ 升 version 数字 + 直接清空旧数据（同当前策略）
//       非破坏性变更（加可选字段）→ 不升 version，用 migrateDraft(raw) 补默认值
//     当前 MVP 不实现 migrateDraft，真正出现 v2 时再加
//   - 容错：localStorage 配额满 / 浏览器禁用 / JSON.parse 失败 → 不抛错，saveDraft
//     返回 SaveResult 让 caller 在 UI 上降级提示（D-8 M3）

import type { Edge, Node } from '@xyflow/react';
import type { DraftNodeData } from './DraftNode';

const STORAGE_KEY = 'business-flow:draft-sandbox:v1';
const STORAGE_VERSION = 1;

export interface DraftSandboxState {
  version: number;
  nodes: Node<DraftNodeData>[];
  edges: Edge[];
  updatedAt: number;
}

function isValidDraftNode(item: unknown): item is Node<DraftNodeData> {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const n = item as Record<string, unknown>;
  if (typeof n.id !== 'string' || !n.id) return false;
  const pos = n.position as Record<string, unknown> | null | undefined;
  if (
    !pos ||
    typeof pos !== 'object' ||
    typeof pos.x !== 'number' ||
    !Number.isFinite(pos.x) ||
    typeof pos.y !== 'number' ||
    !Number.isFinite(pos.y)
  ) {
    return false;
  }
  if (!n.data || typeof n.data !== 'object' || Array.isArray(n.data)) return false;
  const data = n.data as Record<string, unknown>;
  if (typeof data.label !== 'string') return false;
  return true;
}

function isValidDraftEdge(item: unknown): item is Edge {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const e = item as Record<string, unknown>;
  if (e.label !== undefined && typeof e.label !== 'string') return false;
  return (
    typeof e.id === 'string' &&
    e.id.length > 0 &&
    typeof e.source === 'string' &&
    e.source.length > 0 &&
    typeof e.target === 'string' &&
    e.target.length > 0
  );
}

/**
 * 从 localStorage 读取草稿。失败 fallback null（caller 用空画布初始化）
 * 错误场景：(a) 无数据 (b) JSON.parse 失败 (c) version 不匹配 (d) localStorage 禁用 (e) 节点/边最小结构损坏（四审 Codex R6）
 */
export function loadDraft(): DraftSandboxState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftSandboxState>;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STORAGE_VERSION) {
      console.warn(
        `[draft-sandbox] localStorage version mismatch: expected ${STORAGE_VERSION}, got ${parsed?.version}. Falling back to empty canvas.`,
      );
      return null;
    }
    // 最小 schema 校验：nodes / edges 必须是数组且元素满足最小结构，防止损坏数据在渲染阶段抛异常
    if (!Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
      console.warn('[draft-sandbox] localStorage payload malformed (nodes/edges not array)');
      return null;
    }
    if (!parsed.nodes.every(isValidDraftNode) || !parsed.edges.every(isValidDraftEdge)) {
      console.warn('[draft-sandbox] localStorage payload malformed (invalid node/edge item)');
      return null;
    }
    return parsed as DraftSandboxState;
  } catch (err) {
    console.warn('[draft-sandbox] loadDraft failed:', err);
    return null;
  }
}

/**
 * 提取并序列化 DraftSandbox 的稳定业务快照（忽略 React Flow 的 selected / measured / dragging 等运行时 UI 字段）。
 * 三审 Codex R4 + 四审 Codex R6：区分真实内容改动与纯选中/测量，并对异常节点/边元素做防御性过滤，永不在渲染期抛异常。
 */
export function serializeDraftBusinessSnapshot(
  nodes: Node<DraftNodeData>[],
  edges: Edge[],
): string {
  const cleanNodes = (Array.isArray(nodes) ? nodes : [])
    .filter(isValidDraftNode)
    .map((n) => ({
      id: n.id,
      type: n.type ?? 'step',
      position: { x: n.position.x, y: n.position.y },
      data: n.data,
    }));
  const cleanEdges = (Array.isArray(edges) ? edges : [])
    .filter(isValidDraftEdge)
    .map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
      label: e.label ?? null,
    }));
  return JSON.stringify({ nodes: cleanNodes, edges: cleanEdges });
}

/**
 * 写入 localStorage。返回 SaveResult 让 caller 据此 UI 降级提示（D-8 M3）
 * 失败场景：localStorage 配额满 / 浏览器禁用 / JSON.stringify 失败
 * 失败时 console warn 不抛错（caller 继续工作）
 */
export type SaveResult =
  | { ok: true }
  | { ok: false; reason: 'quota_exceeded' | 'storage_disabled' | 'unknown'; message: string };

export function saveDraft(nodes: Node<DraftNodeData>[], edges: Edge[]): SaveResult {
  try {
    const payload: DraftSandboxState = {
      version: STORAGE_VERSION,
      nodes,
      edges,
      updatedAt: Date.now(),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    return { ok: true };
  } catch (err) {
    console.warn('[draft-sandbox] saveDraft failed:', err);
    const message = err instanceof Error ? err.message : String(err);
    // 区分 quota / 禁用 / 其他
    const lower = message.toLowerCase();
    const reason: 'quota_exceeded' | 'storage_disabled' | 'unknown' =
      lower.includes('quota')
        ? 'quota_exceeded'
        : lower.includes('disable') || lower.includes('access') || lower.includes('secur')
          ? 'storage_disabled'
          : 'unknown';
    return { ok: false, reason, message };
  }
}

/**
 * 清空草稿（暂未挂 UI 入口；保留 export 以备未来"清空草稿"按钮使用）
 */
export function clearDraft(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (err) {
    console.warn('[draft-sandbox] clearDraft failed:', err);
  }
}
