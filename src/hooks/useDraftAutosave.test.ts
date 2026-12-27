// canonicalizeProject 单测（阶段 4 P4D 判断点 1）
//
// 测目标：保证 canonical JSON diff 正确，避免 React Flow nodes/edges 数组重排假阳性
//
// 测试矩阵：
// 1. nodes 数组顺序变化 → canonical 字符串不变
// 2. connectors 数组顺序变化 → canonical 字符串不变
// 3. sheets 数组顺序变化 → canonical 字符串不变
// 4. 真实改动（节点 position 修改） → canonical 字符串变化
// 5. 真实改动（节点 data.detailConfig 深层字段） → canonical 字符串变化
// 6. 多 sheet 各自独立排序 + 项目顶层字段保留

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalizeProject,
  evaluateTickSync,
  evaluateUnloadFlush,
  type TickSyncInput,
  type UnloadFlushInput,
} from './useDraftAutosave';
import { deepEqualStorageNodes } from './useMultiCanvas';
import type { MultiCanvasProject } from '../types/flow';

type FlowNode = MultiCanvasProject['sheets'][number]['nodes'][number];

function mkNode(id: string, x = 0, y = 0): FlowNode {
  return {
    id,
    name: id.toUpperCase(),
    type: 'process',
    position: { x, y },
    size: { width: 150, height: 40 },
    expandable: false,
  } as FlowNode;
}

function mkProject(overrides: Partial<MultiCanvasProject> = {}): MultiCanvasProject {
  return {
    version: 2 as const,
    id: 'p1',
    name: 'P',
    activeSheetId: 's1',
    sheets: [
      {
        id: 's1',
        name: 'Sheet 1',
        nodes: [mkNode('n_a', 0, 0), mkNode('n_b', 1, 1)],
        connectors: [
          { id: 'e_x', sourceID: 'n_a', targetID: 'n_b' },
          { id: 'e_y', sourceID: 'n_b', targetID: 'n_a' },
        ],
      },
    ],
    ...overrides,
  } as MultiCanvasProject;
}

describe('canonicalizeProject (P4D 判断点 1)', () => {
  it('1. nodes 数组顺序变化 → canonical 字符串不变', () => {
    const a = mkProject();
    const b = mkProject();
    b.sheets[0].nodes = [b.sheets[0].nodes[1], b.sheets[0].nodes[0]];
    assert.equal(canonicalizeProject(a), canonicalizeProject(b));
  });

  it('2. connectors 数组顺序变化 → canonical 字符串不变', () => {
    const a = mkProject();
    const b = mkProject();
    b.sheets[0].connectors = [b.sheets[0].connectors[1], b.sheets[0].connectors[0]];
    assert.equal(canonicalizeProject(a), canonicalizeProject(b));
  });

  it('3. sheets 数组顺序变化 → canonical 字符串不变', () => {
    const a = mkProject({
      sheets: [
        { id: 's1', name: 'A', nodes: [], connectors: [] },
        { id: 's2', name: 'B', nodes: [], connectors: [] },
      ],
    });
    const b = mkProject({
      sheets: [
        { id: 's2', name: 'B', nodes: [], connectors: [] },
        { id: 's1', name: 'A', nodes: [], connectors: [] },
      ],
    });
    assert.equal(canonicalizeProject(a), canonicalizeProject(b));
  });

  it('4. 节点 position 修改 → canonical 不同', () => {
    const a = mkProject();
    const b = mkProject();
    b.sheets[0].nodes[0].position = { x: 999, y: 999 };
    assert.notEqual(canonicalizeProject(a), canonicalizeProject(b));
  });

  it('5. 深层 detailConfig 修改 → canonical 不同', () => {
    const a = mkProject();
    const b = mkProject();
    (b.sheets[0].nodes[0] as Record<string, unknown>).detailConfig = { tables: [{ tableName: 't1', description: 'd', fields: [] }] };
    assert.notEqual(canonicalizeProject(a), canonicalizeProject(b));
  });

  it('6. 多 sheet 各自独立排序 + 项目顶层字段保留', () => {
    const a = mkProject({
      activeSheetId: 's2',
      sheets: [
        { id: 's2', name: 'S2', nodes: [mkNode('n_2')], connectors: [] },
        { id: 's1', name: 'S1', nodes: [mkNode('n_1')], connectors: [] },
      ],
    });
    const out = JSON.parse(canonicalizeProject(a));
    assert.equal(out.activeSheetId, 's2');
    assert.equal(out.sheets[0].id, 's1', 'sheets sorted by id ASC');
    assert.equal(out.sheets[1].id, 's2');
  });
});

function mkUnloadInput(overrides: Partial<UnloadFlushInput> = {}): UnloadFlushInput {
  return {
    paused: false,
    inflight: false,
    hasProject: true,
    canvasId: 10,
    baseVersion: 3,
    dirty: false,
    snapshot: '{"sheets":[]}',
    lastSnapshot: '{"sheets":[]}',
    resetPending: false,
    lastFlushedKey: null,
    bytes: 128,
    maxBytes: 60 * 1024,
    ...overrides,
  };
}

describe('evaluateUnloadFlush (债务 #44：无编辑不发草稿 + 卸载双发去重)', () => {
  it('1. 暂停 / 在途 / 缺上下文 → skip', () => {
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ paused: true, dirty: true, lastSnapshot: null })), { action: 'skip' });
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ inflight: true, dirty: true, lastSnapshot: null })), { action: 'skip' });
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ hasProject: false, dirty: true })), { action: 'skip' });
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ canvasId: null, dirty: true })), { action: 'skip' });
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ baseVersion: null, dirty: true })), { action: 'skip' });
  });

  it('2. 加载后前 30s 无编辑离页（lastSnapshot=null & dirty=false）→ 仅 rebaseline 不发 PUT', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({ lastSnapshot: null, dirty: false, snapshot: '{"v":1}' }),
    );
    assert.deepEqual(res, { action: 'rebaseline', snapshot: '{"v":1}' });
  });

  it('3. 加载后前 30s 有真实编辑立即离页（lastSnapshot=null & dirty=true）→ flush 保底', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({ lastSnapshot: null, dirty: true, snapshot: '{"v":2}' }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":2}' });
  });

  it('4. 内容与基线一致 → skip', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({ lastSnapshot: '{"v":1}', snapshot: '{"v":1}', dirty: false }),
    );
    assert.deepEqual(res, { action: 'skip' });
  });

  it('5. 主版本保存后触发 resetPending 且无新编辑 → rebaseline，防止复活已删草稿', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":2}',
        resetPending: true,
        dirty: false,
      }),
    );
    assert.deepEqual(res, { action: 'rebaseline', snapshot: '{"v":2}' });
  });

  it('6. 主版本保存后用户又立即作了新编辑（resetPending & dirty=true）→ flush 保留新编辑', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":3}',
        resetPending: true,
        dirty: true,
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":3}' });
  });

  it('7. visibilitychange + pagehide 同一次离页连续触发 → 相同 flushKey 去重只发一次', () => {
    const first = evaluateUnloadFlush(
      mkUnloadInput({ lastSnapshot: '{"v":1}', snapshot: '{"v":2}', dirty: true, lastFlushedKey: null }),
    );
    assert.equal(first.action, 'flush');
    const second = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":2}',
        dirty: true,
        lastFlushedKey: first.action === 'flush' ? first.flushKey : null,
      }),
    );
    assert.deepEqual(second, { action: 'skip' });
  });

  it('8. 用户切回页面再次编辑后离页 → 新 snapshot 生成不同 flushKey，正常再次 flush', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":4}',
        dirty: true,
        lastFlushedKey: '10:3:{"v":2}',
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":4}' });
  });

  it('9. 超出 keepalive 60KB 限额 → too_large', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":2}',
        dirty: true,
        bytes: 61 * 1024,
        maxBytes: 60 * 1024,
      }),
    );
    assert.deepEqual(res, { action: 'too_large' });
  });

  it('10. 保存后立即撤销回旧基线内容（resetPending & dirty & snapshot===lastSnapshot）→ 仍 flush 不误 skip（R1）', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":1}',
        resetPending: true,
        dirty: true,
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":1}' });
  });
});

function mkTickInput(overrides: Partial<TickSyncInput> = {}): TickSyncInput {
  return {
    dirty: false,
    snapshot: '{"v":1}',
    lastSnapshot: '{"v":1}',
    resetPending: false,
    blockedSnapshot: null,
    blockedReason: null,
    ...overrides,
  };
}

describe('evaluateTickSync (外审 R1：30s tick 与卸载共用 dirty + resetPending 语义)', () => {
  it('1. resetPending & !dirty → rebaseline 并消费 reset', () => {
    assert.deepEqual(
      evaluateTickSync(mkTickInput({ resetPending: true, dirty: false, snapshot: '{"v":2}' })),
      { action: 'rebaseline', snapshot: '{"v":2}', consumeReset: true },
    );
  });

  it('2. resetPending & dirty → 消费 reset 并继续 put，不吞未保存编辑', () => {
    assert.deepEqual(
      evaluateTickSync(mkTickInput({ resetPending: true, dirty: true, snapshot: '{"v":1}', lastSnapshot: '{"v":1}' })),
      { action: 'put', consumeReset: true },
    );
  });

  it('3. lastSnapshot=null & !dirty → rebaseline', () => {
    assert.deepEqual(
      evaluateTickSync(mkTickInput({ lastSnapshot: null, dirty: false, snapshot: '{"v":1}' })),
      { action: 'rebaseline', snapshot: '{"v":1}', consumeReset: false },
    );
  });

  it('4. lastSnapshot=null & dirty → put 保底，不把脏编辑吞作基线', () => {
    assert.deepEqual(
      evaluateTickSync(mkTickInput({ lastSnapshot: null, dirty: true, snapshot: '{"v":2}' })),
      { action: 'put', consumeReset: false },
    );
  });

  it('5. 同快照且无 reset → no_changes；不同快照 → put；命中 413/429 阻塞 → blocked', () => {
    assert.deepEqual(evaluateTickSync(mkTickInput()), { action: 'no_changes' });
    assert.deepEqual(evaluateTickSync(mkTickInput({ snapshot: '{"v":2}', dirty: true })), {
      action: 'put',
      consumeReset: false,
    });
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          snapshot: '{"v":2}',
          dirty: true,
          blockedSnapshot: '{"v":2}',
          blockedReason: 'too_large',
        }),
      ),
      { action: 'blocked' },
    );
  });
});

describe('deepEqualStorageNodes (债务 #44 根因：冗余镜像尺寸 style 不触发假 dirty)', () => {
  it('1. 仅多出与 node.size 一致的 style.width/height → 判定相等（不假 dirty）', () => {
    const serverNode = {
      id: 'n1',
      name: '需求评审',
      type: 'process',
      position: { x: 120, y: 140 },
      size: { width: 150, height: 64 },
      expandable: true,
      creator_id: 1,
      created_at: 1000,
    };
    const roundtripNode = {
      id: 'n1',
      name: '需求评审',
      type: 'process',
      position: { x: 120, y: 140 },
      size: { width: 150, height: 64 },
      style: { width: 150, height: 64 },
      expandable: true,
    };
    assert.equal(deepEqualStorageNodes([serverNode], [roundtripNode]), true);
  });

  it('2. 真实缩放改变 node.size.width → 判定不等（正常触发 dirty）', () => {
    const before = {
      id: 'n1',
      name: '需求评审',
      type: 'process',
      position: { x: 120, y: 140 },
      size: { width: 150, height: 64 },
      expandable: true,
    };
    const resized = {
      ...before,
      size: { width: 220, height: 64 },
      style: { width: 220, height: 64 },
    };
    assert.equal(deepEqualStorageNodes([before], [resized]), false);
  });

  it('3. 真实样式变化（如 style.backgroundColor）→ 判定不等（正常触发 dirty）', () => {
    const before = {
      id: 'n1',
      name: '需求评审',
      type: 'process',
      position: { x: 120, y: 140 },
      size: { width: 150, height: 64 },
      expandable: true,
    };
    const styled = {
      ...before,
      style: { width: 150, height: 64, backgroundColor: '#fef3c7' },
    };
    assert.equal(deepEqualStorageNodes([before], [styled]), false);
  });
});
