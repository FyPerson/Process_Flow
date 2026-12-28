// S0（方案 v0.4 §6「保存↔加载往返」）：存储节点 → 加载映射 → 保存转换，三类节点往返
//
// 缺陷 #1：文本框三字段不落库（保存链路 convertNodesToStorage 与加载映射都没有这三个字段）
// 缺陷 #2：文本框刷新后渲染成普通流程框（加载映射对所有非分组节点写死 type:'custom'）
//
// 分两层断言（方案 §6）：
//   ① 三字段逐值往返相等（含合法空字符串 textColor: ""，确认共享函数按 !== undefined 而非真值判断）
//   ② 以「已按现有加载规则规范化」的基线做完整差异断言（逐字段，含 hidden / is_deprecated / creator_* / parentId）
// 以及：未设置时不产生键；text 加载后运行时 type === 'text'。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow.ts';
import type { UserPublic } from '../../auth/api.ts';
import { storageNodeToFlowNode, type LoadedStorageNode } from './storageNodeToFlowNode.ts';
import { convertNodesToStorage } from '../../hooks/convertNodesToStorage.ts';

const ALICE: UserPublic = { id: 2, username: 'alice', role: 'user', nickname: 'a' } as UserPublic;
const BOB: UserPublic = { id: 3, username: 'bob', role: 'user', nickname: 'b' } as UserPublic;
const ADMIN: UserPublic = { id: 1, username: 'admin', role: 'admin', nickname: 'ad' } as UserPublic;

const ctxFor = (user: UserPublic | null) => ({ user, canvasWritable: true, readOnly: false });

/** JSON 克隆：丢掉 undefined 值的键（与落库 JSON 语义一致） */
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

// ---- 已规范化的存储节点样例（服务端 hydrate 之后、客户端加载之前的形态）----

const NORMAL_WITH_STYLE: LoadedStorageNode = {
  id: 'n_normal1',
  name: '历史普通节点',
  type: 'process',
  position: { x: 10, y: 20 },
  size: { width: 120, height: 60 },
  expandable: true,
  style: { width: 120, height: 60, backgroundColor: '#ffffff' },
  backgroundColor: '#ffffff',
  detailConfig: { description: '说明', databaseTables: [] },
  relatedNodeIds: ['n_other'],
  is_deprecated: false,
  creator_id: 2,
  creator_username: 'alice',
  // 历史数据：普通节点也可能带文本框三字段（textColor 为合法空字符串）
  textFontFamily: 'songti',
  textFontSize: 18,
  textColor: '',
} as LoadedStorageNode;

const GROUP_WITH_STYLE: LoadedStorageNode = {
  id: 'g_group1',
  name: '分组 A',
  label: '分组 A',
  type: 'group',
  position: { x: 0, y: 0 },
  size: { width: 400, height: 300 },
  expandable: false,
  style: { width: 400, height: 300 },
  color: '#3b82f6',
  collapsed: false,
  expandedSize: { width: 400, height: 300 },
  relatedNodeIds: [],
  is_deprecated: false,
  creator_id: 2,
  creator_username: 'alice',
  textFontFamily: 'fangsong',
  textFontSize: 14,
  textColor: '',
} as LoadedStorageNode;

const TEXT_IN_GROUP: LoadedStorageNode = {
  id: 'n_text1',
  name: '流程标题',
  type: 'text',
  position: { x: 20, y: 30 },
  size: { width: 280, height: 40 },
  expandable: false,
  style: { width: 280, height: 40 },
  hidden: true,
  is_deprecated: true,
  parentId: 'g_group1',
  creator_id: 2,
  creator_username: 'alice',
  // text 分支继承自普通分支的字段（S0 修复批 L2）：让完整 deepEqual 覆盖它们
  description: '文本框的描述',
  detailConfig: { description: '详情', databaseTables: [] },
  subType: 'start',
  backgroundColor: '#fef9c3',
  relatedNodeIds: ['n_normal1', 'n_plain'],
  textFontFamily: 'kaiti',
  textFontSize: 32,
  textColor: '#dc2626',
  textBackgroundColor: '#fffbeb',
  textBorderColor: '#fcd34d',
  textAlign: 'center',
} as LoadedStorageNode;

const PLAIN_NODES: LoadedStorageNode[] = [
  {
    id: 'n_plain',
    name: '没设置三字段的普通节点',
    type: 'decision',
    position: { x: 1, y: 2 },
    size: { width: 100, height: 50 },
    expandable: true,
    style: { width: 100, height: 50 },
    is_deprecated: false,
    creator_id: 2,
    creator_username: 'alice',
  } as LoadedStorageNode,
  {
    id: 'g_plain',
    name: '没设置三字段的分组',
    label: '没设置三字段的分组',
    type: 'group',
    position: { x: 0, y: 0 },
    size: { width: 200, height: 150 },
    expandable: false,
    style: { width: 200, height: 150 },
    color: '#3b82f6',
    collapsed: false,
    expandedSize: { width: 200, height: 150 },
    relatedNodeIds: [],
    is_deprecated: false,
    creator_id: 2,
    creator_username: 'alice',
  } as LoadedStorageNode,
  {
    id: 'n_text_plain',
    name: '没设置三字段的文本框',
    type: 'text',
    position: { x: 5, y: 6 },
    size: { width: 280, height: 40 },
    expandable: false,
    style: { width: 280, height: 40 },
    is_deprecated: false,
    creator_id: 2,
    creator_username: 'alice',
  } as LoadedStorageNode,
];

function load(nodes: LoadedStorageNode[], user: UserPublic | null = ALICE): Node<FlowNodeData>[] {
  return nodes.map((n) => storageNodeToFlowNode(n, ctxFor(user)));
}

function roundtrip(nodes: LoadedStorageNode[], user: UserPublic | null = ALICE) {
  return clone(convertNodesToStorage(load(nodes, user)));
}

describe('S0 往返 ①：三字段逐值相等（普通 / 分组 / 文本框，含 textColor: ""）', () => {
  it('普通节点：保存→加载→保存，三字段逐值相等，textColor 空字符串保留', () => {
    const [out] = roundtrip([NORMAL_WITH_STYLE]);
    assert.equal(out.textFontFamily, 'songti');
    assert.equal(out.textFontSize, 18);
    assert.equal('textColor' in out, true, 'textColor: "" 必须保留（按 !== undefined 不是真值）');
    assert.equal(out.textColor, '');
  });

  it('分组：三字段逐值相等，textColor 空字符串保留（修缺陷：分组分支原先无三字段）', () => {
    const [out] = roundtrip([GROUP_WITH_STYLE]);
    assert.equal(out.textFontFamily, 'fangsong');
    assert.equal(out.textFontSize, 14);
    assert.equal('textColor' in out, true);
    assert.equal(out.textColor, '');
  });

  it('文本框：样式六字段逐值相等', () => {
    const [out] = roundtrip([TEXT_IN_GROUP]);
    assert.equal(out.textFontFamily, 'kaiti');
    assert.equal(out.textFontSize, 32);
    assert.equal(out.textColor, '#dc2626');
    assert.equal(out.textBackgroundColor, '#fffbeb');
    assert.equal(out.textBorderColor, '#fcd34d');
    assert.equal(out.textAlign, 'center');
  });

  it('加载后 data 上样式字段也在（TextNode 组件读这些字段名）', () => {
    const [flow] = load([TEXT_IN_GROUP]);
    const d = flow.data as unknown as Record<string, unknown>;
    assert.equal(d.textFontFamily, 'kaiti');
    assert.equal(d.textFontSize, 32);
    assert.equal(d.textColor, '#dc2626');
    assert.equal(d.textBackgroundColor, '#fffbeb');
    assert.equal(d.textBorderColor, '#fcd34d');
    assert.equal(d.textAlign, 'center');
    const [g] = load([GROUP_WITH_STYLE]);
    assert.equal((g.data as unknown as Record<string, unknown>).textColor, '');
    const [n] = load([NORMAL_WITH_STYLE]);
    assert.equal((n.data as unknown as Record<string, unknown>).textColor, '');
  });
});

describe('S0 往返 ②：规范化基线下的完整差异为空', () => {
  it('普通节点：往返结果与规范化基线逐字段相等', () => {
    assert.deepEqual(roundtrip([NORMAL_WITH_STYLE])[0], clone(NORMAL_WITH_STYLE));
  });

  it('分组：往返结果与规范化基线逐字段相等', () => {
    assert.deepEqual(roundtrip([GROUP_WITH_STYLE])[0], clone(GROUP_WITH_STYLE));
  });

  it('文本框（§4.9 text 分支）：hidden / is_deprecated / creator_* / parentId 逐字段保留', () => {
    const [out] = roundtrip([TEXT_IN_GROUP]);
    assert.equal(out.type, 'text');
    assert.equal(out.hidden, true);
    assert.equal(out.is_deprecated, true);
    assert.equal(out.creator_id, 2);
    assert.equal(out.creator_username, 'alice');
    assert.equal(out.parentId, 'g_group1', '历史入组文本框保持父子关系');
    assert.deepEqual(out.position, { x: 20, y: 30 }, '相对坐标原样保留');
    assert.deepEqual(out.size, { width: 280, height: 40 });
    assert.equal(out.expandable, false);
    // 完整差异
    assert.deepEqual(out, clone(TEXT_IN_GROUP));
  });

  it('三类节点放在同一张画布里一起往返，整体与基线相等', () => {
    const all = [GROUP_WITH_STYLE, TEXT_IN_GROUP, NORMAL_WITH_STYLE];
    assert.deepEqual(roundtrip(all), clone(all));
  });
});

describe('S0 往返：未设置时不产生键', () => {
  for (const n of PLAIN_NODES) {
    it(`${n.type}：未设置三字段 → 往返后三个键都不存在，且与基线完全一致`, () => {
      const [raw] = convertNodesToStorage(load([n]));
      const out = clone(raw);
      for (const k of [
        'textFontFamily',
        'textFontSize',
        'textColor',
        'textBackgroundColor',
        'textBorderColor',
        'textAlign',
      ]) {
        assert.equal(Object.hasOwn(raw, k), false, `序列化前不应存在 ${k}`);
        assert.equal(k in out, false, `${k} 不应产生键`);
      }
      assert.deepEqual(out, clone(n));
    });
  }
});

describe('S0 加载映射：运行时类型分派（缺陷 #2）', () => {
  it('存储 type===text → 运行时 type === "text"（不再是 custom）', () => {
    const [flow] = load([TEXT_IN_GROUP]);
    assert.equal(flow.type, 'text');
  });

  it('text 的 data 满足 §4.7：type=text、name、readOnly、creator_*、__localNew、__canEdit；draggable=nodeCanEdit', () => {
    const [flow] = load([TEXT_IN_GROUP], ALICE);
    const d = flow.data as unknown as Record<string, unknown>;
    assert.equal(d.type, 'text');
    assert.equal(d.name, '流程标题');
    assert.equal(d.readOnly, false);
    assert.equal(d.creator_id, 2);
    assert.equal(d.creator_username, 'alice');
    assert.equal(d.__localNew, false);
    assert.equal(d.__canEdit, true);
    assert.equal(flow.draggable, true);
    // 历史入组：父子关系 + extent
    assert.equal(flow.parentId, 'g_group1');
    assert.equal(flow.extent, 'parent');
  });

  it('非作者加载别人的文本框：__canEdit=false 且 draggable=false', () => {
    const [flow] = load([TEXT_IN_GROUP], BOB);
    assert.equal((flow.data as unknown as Record<string, unknown>).__canEdit, false);
    assert.equal(flow.draggable, false);
  });

  it('只读画布（readOnly:true / canvasWritable:false）：text 的 data.readOnly=true、__canEdit=false、draggable=false', () => {
    const flow = storageNodeToFlowNode(TEXT_IN_GROUP, { user: ALICE, canvasWritable: false, readOnly: true });
    const d = flow.data as unknown as Record<string, unknown>;
    assert.equal(d.readOnly, true);
    assert.equal(d.__canEdit, false);
    assert.equal(flow.draggable, false);
    // 游客（user=null）同样
    const guest = storageNodeToFlowNode(TEXT_IN_GROUP, { user: null, canvasWritable: false, readOnly: true });
    assert.equal((guest.data as unknown as Record<string, unknown>).__canEdit, false);
    assert.equal(guest.draggable, false);
  });

  it('管理员加载：__canEdit=true', () => {
    const [flow] = load([TEXT_IN_GROUP], ADMIN);
    assert.equal((flow.data as unknown as Record<string, unknown>).__canEdit, true);
  });

  it('其余节点分派不变：group → group，process/decision → custom', () => {
    assert.equal(load([GROUP_WITH_STYLE])[0].type, 'group');
    assert.equal(load([NORMAL_WITH_STYLE])[0].type, 'custom');
    assert.equal(load([PLAIN_NODES[0]])[0].type, 'custom');
  });

  it('不带 parentId 的文本框：不设 parentId/extent', () => {
    const [flow] = load([PLAIN_NODES[2]]);
    assert.equal(flow.type, 'text');
    assert.equal(flow.parentId, undefined);
    assert.equal(flow.extent, undefined);
  });

  it('保存侧：运行时 type==="text" 的节点存回 type "text"，且 data.type 缺失也不影响', () => {
    const [flow] = load([PLAIN_NODES[2]]);
    const stripped = { ...flow, data: { ...flow.data, type: undefined } } as unknown as Node<FlowNodeData>;
    const [out] = convertNodesToStorage([stripped]);
    assert.equal(out.type, 'text');
  });
});

describe('S0 保存转换：运行时派生属性不进存储', () => {
  it('text 分支过滤 __ 前缀 / readOnly / measured', () => {
    const [flow] = load([TEXT_IN_GROUP]);
    const dirty = {
      ...flow,
      measured: { width: 999, height: 999 },
      zIndex: 5,
      data: { ...flow.data, __foo: 1, readOnly: true },
    } as unknown as Node<FlowNodeData>;
    const [out] = convertNodesToStorage([dirty]);
    const keys = Object.keys(out);
    for (const k of ['__foo', '__localNew', '__canEdit', 'readOnly', 'measured', 'zIndex', 'dragHandle']) {
      assert.equal(keys.includes(k), false, `${k} 不应进存储`);
    }
    // measured 不覆盖 style 里的持久化尺寸
    assert.deepEqual(out.size, { width: 280, height: 40 });
  });
});
