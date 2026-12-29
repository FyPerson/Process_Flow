import { z } from 'zod';
import type { Node } from '@xyflow/react';
import type { FlowNodeData, SystemStatus } from '../types/flow';
import { validSystemStatus } from './systemStatus';

export const MAX_DIFF_BASELINE_BYTES = 2 * 1024 * 1024; // 2MB 硬上限（S0 R3）
const MOVE_THRESHOLD_PX = 5;

const BaselineNodeSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().max(200),
  type: z.enum(['terminator', 'process', 'decision', 'data', 'subprocess', 'group', 'text', 'lane']),
  position: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  systemStatus: z.enum(['present', 'absent', 'trace']).optional(),
  description: z.string().max(10000).optional(),
  detailConfig: z
    .object({
      description: z.string().max(10000).optional(),
    })
    .passthrough()
    .optional(),
  is_deprecated: z.boolean().optional(),
  label: z.string().max(200).optional(),
});

const BaselineSheetSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(100),
    nodes: z.array(BaselineNodeSchema).max(500),
  })
  .superRefine((sheet, ctx) => {
    const ids = new Set<string>();
    for (const n of sheet.nodes) {
      if (ids.has(n.id)) {
        ctx.addIssue({ code: 'custom', message: `基线页签 ${sheet.name} 存在重复节点 ID：${n.id}`, path: ['nodes'] });
      }
      ids.add(n.id);
    }
  });

const BaselineProjectSchema = z
  .object({
    version: z.literal(2),
    id: z.string().min(1).max(64).optional(),
    name: z.string().min(1).max(200),
    sheets: z.array(BaselineSheetSchema).min(1).max(20),
  })
  .superRefine((project, ctx) => {
    const sheetIds = new Set<string>();
    for (const s of project.sheets) {
      if (sheetIds.has(s.id)) {
        ctx.addIssue({ code: 'custom', message: `基线存在重复页签 ID：${s.id}`, path: ['sheets'] });
      }
      sheetIds.add(s.id);
    }
  });

export type BaselineNode = z.infer<typeof BaselineNodeSchema>;
export type BaselineSheet = z.infer<typeof BaselineSheetSchema>;
export type BaselineProject = z.infer<typeof BaselineProjectSchema>;

export type NodeDiffKind = 'added' | 'modified' | 'moved' | 'removed' | 'unchanged';

export interface FieldChangeDetail {
  field: string;
  before: string;
  after: string;
}

export interface NodeDiffItem {
  id: string;
  name: string;
  nodeType: string;
  kind: NodeDiffKind;
  changes: FieldChangeDetail[];
}

export interface SheetDiffResult {
  baselineProjectName: string;
  baselineSheetId: string;
  baselineSheetName: string;
  added: NodeDiffItem[];
  modified: NodeDiffItem[];
  moved: NodeDiffItem[];
  removed: NodeDiffItem[];
  unchangedCount: number;
  overlayByNodeId: ReadonlyMap<string, 'added' | 'modified'>;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 校验并解析基线画布 JSON（覆盖所有参与匹配和比对字段，闭环 S0 复审 R2） */
export function parseBaselineProjectJson(rawText: string): BaselineProject {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new Error('请上传或粘贴基线画布 JSON');
  }
  if (utf8ByteLength(rawText) > MAX_DIFF_BASELINE_BYTES) {
    throw new Error('基线 JSON 超过 2MB 体积上限，无法对比');
  }

  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw new Error('基线 JSON 语法错误，请检查文件内容');
  }

  const parsed = BaselineProjectSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`基线画布结构不合法：${first?.message || '请确认是业务全景图 v2 导出 JSON'}`);
  }
  return parsed.data;
}

export function matchBaselineSheet(
  baseline: BaselineProject,
  currentSheetId: string | undefined,
  currentSheetName: string | undefined,
): BaselineSheet {
  if (currentSheetId) {
    const byId = baseline.sheets.find((s) => s.id === currentSheetId);
    if (byId) return byId;
  }
  if (currentSheetName) {
    const byName = baseline.sheets.find((s) => s.name === currentSheetName);
    if (byName) return byName;
  }
  return baseline.sheets[0];
}

function normalizeDescription(desc?: string, detailDesc?: string): string {
  return (detailDesc ?? desc ?? '').trim();
}

function normalizeNodeName(name?: string, label?: unknown): string {
  if (typeof name === 'string' && name.length > 0) return name;
  if (typeof label === 'string') return label;
  return '';
}

function formatStatusValue(status: SystemStatus | undefined): string {
  if (status === 'present') return '系统里有';
  if (status === 'absent') return '系统没有';
  if (status === 'trace') return '只有痕迹';
  return '未标注';
}

export function diffSheetNodes(
  baselineProjectName: string,
  baselineSheet: BaselineSheet,
  currentNodes: readonly Node<FlowNodeData>[],
): SheetDiffResult {
  const baseMap = new Map<string, BaselineNode>();
  for (const n of baselineSheet.nodes) {
    if (n.type === 'lane') continue;
    baseMap.set(n.id, n);
  }

  const currMap = new Map<string, Node<FlowNodeData>>();
  for (const n of currentNodes) {
    if (n.type === 'lane' || n.data?.type === 'lane') continue;
    currMap.set(n.id, n);
  }

  const added: NodeDiffItem[] = [];
  const modified: NodeDiffItem[] = [];
  const moved: NodeDiffItem[] = [];
  const removed: NodeDiffItem[] = [];
  const overlayByNodeId = new Map<string, 'added' | 'modified'>();
  let unchangedCount = 0;

  for (const [id, curr] of currMap.entries()) {
    const currName = normalizeNodeName(curr.data?.name, curr.data?.label);
    const currType = curr.data?.type ?? (curr.type === 'group' ? 'group' : curr.type === 'text' ? 'text' : 'process');
    const base = baseMap.get(id);

    if (!base) {
      added.push({ id, name: currName || id, nodeType: currType, kind: 'added', changes: [] });
      overlayByNodeId.set(id, 'added');
      continue;
    }

    const changes: FieldChangeDetail[] = [];
    const baseName = normalizeNodeName(base.name, base.label);
    if (baseName !== currName) {
      changes.push({ field: '名称', before: baseName || '（空）', after: currName || '（空）' });
    }
    if (base.type !== currType) {
      changes.push({ field: '类型', before: base.type, after: currType });
    }

    const baseStatus = validSystemStatus(base.systemStatus);
    const currStatus = validSystemStatus(curr.data?.systemStatus);
    if (baseStatus !== currStatus) {
      changes.push({
        field: '系统现状',
        before: formatStatusValue(baseStatus),
        after: formatStatusValue(currStatus),
      });
    }

    const baseDesc = normalizeDescription(base.description, base.detailConfig?.description);
    const currDesc = normalizeDescription(
      typeof curr.data?.description === 'string' ? curr.data.description : undefined,
      curr.data?.detailConfig?.description,
    );
    if (baseDesc !== currDesc) {
      changes.push({
        field: '描述',
        before: baseDesc ? `${baseDesc.slice(0, 30)}${baseDesc.length > 30 ? '…' : ''}` : '（空）',
        after: currDesc ? `${currDesc.slice(0, 30)}${currDesc.length > 30 ? '…' : ''}` : '（空）',
      });
    }

    const baseDep = base.is_deprecated === true;
    const currDep = curr.data?.is_deprecated === true;
    if (baseDep !== currDep) {
      changes.push({ field: '废弃状态', before: baseDep ? '已废弃' : '正常', after: currDep ? '已废弃' : '正常' });
    }

    if (changes.length > 0) {
      modified.push({ id, name: currName || id, nodeType: currType, kind: 'modified', changes });
      overlayByNodeId.set(id, 'modified');
    } else {
      const dx = Math.abs((curr.position?.x ?? 0) - base.position.x);
      const dy = Math.abs((curr.position?.y ?? 0) - base.position.y);
      if (dx >= MOVE_THRESHOLD_PX || dy >= MOVE_THRESHOLD_PX) {
        moved.push({
          id,
          name: currName || id,
          nodeType: currType,
          kind: 'moved',
          changes: [
            {
              field: '位置',
              before: `(${Math.round(base.position.x)}, ${Math.round(base.position.y)})`,
              after: `(${Math.round(curr.position?.x ?? 0)}, ${Math.round(curr.position?.y ?? 0)})`,
            },
          ],
        });
      } else {
        unchangedCount++;
      }
    }
  }

  for (const [id, base] of baseMap.entries()) {
    if (!currMap.has(id)) {
      removed.push({
        id,
        name: normalizeNodeName(base.name, base.label) || id,
        nodeType: base.type,
        kind: 'removed',
        changes: [],
      });
    }
  }

  return {
    baselineProjectName,
    baselineSheetId: baselineSheet.id,
    baselineSheetName: baselineSheet.name,
    added,
    modified,
    moved,
    removed,
    unchangedCount,
    overlayByNodeId,
  };
}
