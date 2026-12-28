// schemas/canvas.ts superRefine 单元测试
//
// 重点覆盖 codex Day 1 五审 M1 + 六审 L2 引入的 parentId 双层硬约束（schema + assertProjectIntegrity）。
// schema 路径专门测客户端 PUT/POST body 校验流；assertProjectIntegrity 在 server/services/merge/computeDelta.test.ts 测。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ImportCanvasRequestSchema, MultiCanvasProjectSchema, SaveCanvasRequestSchema } from './canvas.ts';
import { checkNodeTypeRules, type SystemStatus } from './checkNodeTypeRules.ts';

// ============================================================
// 工厂 helper（仅本文件用，与 computeDelta.test.ts 各自独立）
// ============================================================

type Node = {
  id: string;
  name: string;
  type: 'process' | 'group' | 'terminator' | 'decision' | 'data' | 'subprocess' | 'text' | 'lane';
  position: { x: number; y: number };
  size: { width: number; height: number };
  expandable: boolean;
  systemStatus?: SystemStatus;
  parentId?: string;
  textFontFamily?: 'heiti' | 'yahei' | 'kaiti' | 'songti' | 'fangsong';
  textFontSize?: number;
  textColor?: string;
  textBackgroundColor?: string;
  textBorderColor?: string;
  textAlign?: 'left' | 'center' | 'right';
};

function makeNode(id: string, type: Node['type'] = 'process', overrides: Partial<Node> = {}): Node {
  return {
    id,
    name: id,
    type,
    position: { x: 0, y: 0 },
    size: { width: 100, height: 60 },
    expandable: true,
    ...overrides,
  };
}

function makeProject(nodes: Node[], connectors: { id: string; sourceID: string; targetID: string }[] = []) {
  return {
    version: 2 as const,
    id: 'p1',
    name: 'project',
    activeSheetId: 's1',
    sheets: [
      {
        id: 's1',
        name: 's1',
        nodes,
        connectors,
      },
    ],
  };
}

// ============================================================
// Tests
// ============================================================

describe('系统现状标注（S1）', () => {
  for (const type of ['process', 'decision', 'data', 'subprocess'] as const) {
    it(`${type} 支持三种标注，省略即未标注`, () => {
      for (const systemStatus of ['present', 'absent', 'trace', undefined] as const) {
        const data = makeProject([makeNode('n1', type, { systemStatus })]);
        assert.deepEqual(checkNodeTypeRules(data), []);
        const parsed = MultiCanvasProjectSchema.parse(data);
        assert.equal(parsed.sheets[0].nodes[0].systemStatus, systemStatus);
      }
    });
  }

  it('拒绝枚举之外的值、空字符串和 null', () => {
    for (const systemStatus of ['unknown', '', null, 0, false]) {
      const data = makeProject([makeNode('n1')]);
      const result = MultiCanvasProjectSchema.safeParse({
        ...data,
        sheets: [{ ...data.sheets[0], nodes: [{ ...data.sheets[0].nodes[0], systemStatus }] }],
      });
      assert.equal(result.success, false);
    }
  });

  for (const type of ['terminator', 'group', 'text'] as const) {
    it(`${type} 带状态时，导入、保存和共享规则报告同一问题`, () => {
      const data = makeProject([makeNode('n1', type, { systemStatus: 'present' })]);
      const violations = checkNodeTypeRules(data);
      assert.equal(violations.length, 1);
      assert.equal(violations[0].sheetId, 's1');
      assert.equal(violations[0].targetId, 'n1');
      for (const result of [
        ImportCanvasRequestSchema.safeParse({ data }),
        SaveCanvasRequestSchema.safeParse({ baseVersion: 1, data }),
      ]) {
        assert.equal(result.success, false);
        assert.equal(result.error.issues[0].message, violations[0].message);
      }
      data.sheets[0].nodes[0].systemStatus = undefined;
      assert.deepEqual(checkNodeTypeRules(data), []);
      assert.equal(MultiCanvasProjectSchema.safeParse(data).success, true);
    });
  }
});

describe('泳道类型与关联约束（S3）', () => {
  const lane = makeNode('l', 'lane', { expandable: false });
  const node = makeNode('n');
  const group = makeNode('g', 'group');
  const edge = { id: 'e', sourceID: 'l', targetID: 'n' };

  it('合法泳道允许历史文本样式，已清除的父节点与标注不产生违规', () => {
    const data = makeProject([{ ...lane, textColor: '', parentId: undefined, systemStatus: undefined }]);
    assert.deepEqual(checkNodeTypeRules(data), []);
    const parsed = ImportCanvasRequestSchema.parse({ data });
    assert.equal(parsed.data.sheets[0].nodes[0].type, 'lane');
    assert.equal(parsed.data.sheets[0].nodes[0].textColor, '');
  });

  for (const [name, data, collection, id] of [
    ['可展开', makeProject([{ ...lane, expandable: true }]), 'nodes', 'l'],
    ['带父分组', makeProject([{ ...lane, parentId: 'g' }, group]), 'nodes', 'l'],
    ['带标注', makeProject([{ ...lane, systemStatus: 'trace' }]), 'nodes', 'l'],
    ['作为父节点', makeProject([{ ...node, parentId: 'l' }, lane]), 'nodes', 'n'],
    ['作为起点', makeProject([lane, node], [edge]), 'connectors', 'e'],
    ['作为终点', makeProject([lane, node], [{ ...edge, sourceID: 'n', targetID: 'l' }]), 'connectors', 'e'],
  ] as const) {
    it(`禁止泳道${name}，导入、保存与共享规则定位一致`, () => {
      const issues = checkNodeTypeRules(data);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].targetId, id);
      for (const result of [
        ImportCanvasRequestSchema.safeParse({ data }),
        SaveCanvasRequestSchema.safeParse({ baseVersion: 1, data }),
      ]) {
        assert.equal(result.success, false);
        assert.equal(result.error.issues.length, 1);
        assert.deepEqual(result.error.issues[0].path, ['data', 'sheets', 's1', collection, id]);
        assert.equal(result.error.issues[0].message, issues[0].message);
      }
    });
  }

  it('不同页签中同名 ID 分别为分组和泳道，父节点及连线只查当前页签', () => {
    const data = makeProject([{ ...group, id: 'l' }, { ...node, parentId: 'l' }], [edge]);
    data.sheets.push({ id: 's2', name: 's2', nodes: [lane, node], connectors: [] });
    assert.deepEqual(checkNodeTypeRules(data), []);
    assert.equal(MultiCanvasProjectSchema.safeParse(data).success, true);
    data.sheets[1].connectors.push(edge);
    assert.deepEqual(checkNodeTypeRules(data).map((v) => [v.sheetId, v.targetId]), [['s2', 'e']]);
    const result = MultiCanvasProjectSchema.safeParse(data);
    assert.equal(result.success, false);
    assert.deepEqual(result.error.issues[0].path, ['sheets', 's2', 'connectors', 'e']);
  });
});

describe('MultiCanvasProjectSchema parentId 校验（codex 六审 L2）', () => {
  it('1. parentId 自引用 → schema 拒绝', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([makeNode('self', 'process', { parentId: 'self' })])
    );
    assert.equal(result.success, false);
    if (!result.success) {
      const messages = result.error.issues.map((i) => i.message).join('\n');
      assert.match(messages, /self-reference/);
    }
  });

  it('2. group 节点带 parentId → schema 拒绝（不允许 group 嵌套）', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('outer', 'group'),
        makeNode('inner', 'group', { parentId: 'outer' }),
      ])
    );
    assert.equal(result.success, false);
    if (!result.success) {
      const messages = result.error.issues.map((i) => i.message).join('\n');
      assert.match(messages, /group nesting is not allowed/);
    }
  });

  it('3. parentId 指向 group 节点 → schema 通过（合法嵌套）', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('grp', 'group'),
        makeNode('child', 'process', { parentId: 'grp' }),
      ])
    );
    assert.equal(result.success, true);
  });

  it('4. parentId 指向不存在节点 → schema 拒绝', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([makeNode('child', 'process', { parentId: 'ghost' })])
    );
    assert.equal(result.success, false);
    if (!result.success) {
      const messages = result.error.issues.map((i) => i.message).join('\n');
      assert.match(messages, /not found in sheet/);
    }
  });

  it('5. parentId 指向非 group 节点 → schema 拒绝', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('proc', 'process'),
        makeNode('child', 'process', { parentId: 'proc' }),
      ])
    );
    assert.equal(result.success, false);
    if (!result.success) {
      const messages = result.error.issues.map((i) => i.message).join('\n');
      assert.match(messages, /points to non-group/);
    }
  });

  it('6. parentId 后置（child 在 parent 之前）→ schema 仍通过（两遍循环修法）', () => {
    // 之前 placeholder 实现按拓扑顺序边收集边校验会误伤；五审 M1+M2 改两遍循环
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('child', 'process', { parentId: 'grp' }),
        makeNode('grp', 'group'),
      ])
    );
    assert.equal(result.success, true);
  });
});

// ============================================================
// 文本框节点（MVP v1.20.0，方案 docs/规划/文本框节点/方案.md §3-§5）
// ============================================================

describe('MultiCanvasProjectSchema text 节点（MVP v1.20.0）', () => {
  it('1. type=text 单节点 → schema 通过', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([makeNode('t1', 'text')])
    );
    assert.equal(result.success, true);
  });

  it('2. text 节点带 textFontFamily/textFontSize/textColor 三字段 → schema 通过', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text', {
          textFontFamily: 'kaiti',
          textFontSize: 32,
          textColor: '#dc2626',
        }),
      ])
    );
    assert.equal(result.success, true);
  });

  it('3. text 节点 textFontFamily 非法 key → schema 拒绝', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text', {
          textFontFamily: 'comic-sans' as any,
        }),
      ])
    );
    assert.equal(result.success, false);
  });

  it('4. text 节点 textFontSize 超 200 → schema 拒绝', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text', {
          textFontSize: 300,
        }),
      ])
    );
    assert.equal(result.success, false);
  });

  it('5. text 节点 textFontSize 非正整数 → schema 拒绝', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text', {
          textFontSize: 0,
        }),
      ])
    );
    assert.equal(result.success, false);
  });

  it('6. text 节点不能作为 group 的 parent（非 group 类型）→ schema 拒绝', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text'),
        makeNode('child', 'process', { parentId: 't1' }),
      ])
    );
    assert.equal(result.success, false);
  });

  it('7. text 节点也可以作为 group 子节点（与其他节点同权）', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('grp', 'group'),
        makeNode('t1', 'text', { parentId: 'grp' }),
      ])
    );
    assert.equal(result.success, true);
  });

  it('8. text 节点带 3D 轻量增强字段（textBackgroundColor / textBorderColor / textAlign）→ schema 通过', () => {
    const result = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text', {
          textBackgroundColor: '#fffbeb',
          textBorderColor: '#fcd34d',
          textAlign: 'center',
        }),
      ])
    );
    assert.equal(result.success, true);
  });

  it('9. text 节点 textAlign 非法值或背景/边框含非法 CSS 值（如 url()）→ schema 拒绝', () => {
    const badAlign = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text', {
          textAlign: 'justify' as any,
        }),
      ])
    );
    assert.equal(badAlign.success, false);

    const cssInject = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text', {
          textBackgroundColor: 'url(http://172.16.0.1/a)',
        }),
      ])
    );
    assert.equal(cssInject.success, false);

    const emptyAllowed = MultiCanvasProjectSchema.safeParse(
      makeProject([
        makeNode('t1', 'text', {
          textBackgroundColor: '',
          textBorderColor: '',
        }),
      ])
    );
    assert.equal(emptyAllowed.success, true);
  });
});
