// 请求校验与并发合并共用。合并中的节点是存储格式，部分字段可缺省。
export const SYSTEM_STATUSES = ['present', 'absent', 'trace'] as const;
export type SystemStatus = (typeof SYSTEM_STATUSES)[number];

type RuleNode = {
  id: string;
  type?: string;
  systemStatus?: SystemStatus;
  parentId?: string;
  expandable?: boolean;
};
type RuleSheet = {
  id: string;
  nodes: RuleNode[];
  connectors: { id: string; sourceID: string; targetID: string }[];
};
type Violation = {
  sheetId: string;
  targetId: string;
  message: string;
  // 仅供请求校验定位边，不进入 409 回执。默认定位到节点。
  collection?: 'connectors';
};

const STATUS_NODE_TYPES = new Set(['process', 'decision', 'data', 'subprocess']);

export function checkNodeTypeRules(
  project: { sheets: RuleSheet[] },
  sheetNodeIndex?: ReadonlyMap<string, ReadonlyMap<string, RuleNode>>,
): Violation[] {
  const violations: Violation[] = [];
  for (const sheet of project.sheets) {
    // 同名 ID 在不同页签相互独立。请求端复用已有索引，合并端按最终稿建索引。
    const nodes = sheetNodeIndex?.get(sheet.id) ?? new Map(sheet.nodes.map((n) => [n.id, n]));
    for (const node of sheet.nodes) {
      if (node.type === 'lane' && (node.parentId !== undefined || node.expandable !== false)) {
        violations.push({
          sheetId: sheet.id,
          targetId: node.id,
          message: `泳道 ${node.id} 不能加入分组或设置为可展开`,
        });
      }
      // 合并补丁先写 undefined，序列化后才会真正移除键。
      if (node.systemStatus !== undefined && !STATUS_NODE_TYPES.has(node.type ?? '')) {
        violations.push({
          sheetId: sheet.id,
          targetId: node.id,
          message: `节点 ${node.id} 的类型不支持系统现状标注`,
        });
      }
      if (node.parentId !== undefined && nodes.get(node.parentId)?.type === 'lane') {
        violations.push({
          sheetId: sheet.id,
          targetId: node.id,
          message: `节点 ${node.id} 不能将泳道 ${node.parentId} 作为父节点`,
        });
      }
    }
    for (const edge of sheet.connectors) {
      if (nodes.get(edge.sourceID)?.type === 'lane' || nodes.get(edge.targetID)?.type === 'lane') {
        violations.push({
          sheetId: sheet.id,
          targetId: edge.id,
          collection: 'connectors',
          message: `连线 ${edge.id} 不能以泳道为起点或终点`,
        });
      }
    }
  }
  return violations;
}
