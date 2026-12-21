// 请求校验与并发合并共用。合并中的节点是存储格式，部分字段可缺省。
export const SYSTEM_STATUSES = ['present', 'absent', 'trace'] as const;
export type SystemStatus = (typeof SYSTEM_STATUSES)[number];

type RuleNode = { id: string; type?: string; systemStatus?: SystemStatus };
type RuleProject = { sheets: { id: string; nodes: RuleNode[] }[] };
type Violation = { sheetId: string; targetId: string; message: string };

const STATUS_NODE_TYPES = new Set(['process', 'decision', 'data', 'subprocess']);

export function checkNodeTypeRules(project: RuleProject): Violation[] {
  const violations: Violation[] = [];
  for (const sheet of project.sheets) {
    for (const node of sheet.nodes) {
      // 合并补丁先写 undefined，序列化后才会真正移除键。
      if (node.systemStatus !== undefined && !STATUS_NODE_TYPES.has(node.type ?? '')) {
        violations.push({
          sheetId: sheet.id,
          targetId: node.id,
          message: `节点 ${node.id} 的类型不支持系统现状标注`,
        });
      }
    }
  }
  return violations;
}
