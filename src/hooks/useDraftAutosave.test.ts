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
  canCommitDraftWrite,
  canonicalizeProject,
  evaluateTickSync,
  evaluateUnloadFlush,
  getDraftSnapshotResetVersion,
  isDraftAutosavePaused,
  isMainSaveActive,
  pauseDraftAutosave,
  releaseMainSavePause,
  resetDraftAutosaveSnapshot,
  resolveDraftWriteOutcome,
  resumeDraftAutosave,
  shouldEagerRebaseline,
  type DraftWriteCommitCheckInput,
  type TickSyncInput,
  type UnloadFlushInput,
} from './useDraftAutosave';
import {
  buildPutDraftPayloadString,
  deleteDraft as apiDeleteDraft,
  isExplicitNoDraftError,
} from '../api/canvases';
import {
  advanceDraftRecoveryOpGen,
  beginDraftCanvasSession,
  beginDraftDiscardInFlight,
  clearAdoptedDraftRevision,
  clearDraftCanvasSession,
  clearKnownDraftRevision,
  endDraftDiscardInFlight,
  getAdoptedDraftRevision,
  getDraftClientId,
  getDraftRecoveryDecision,
  getDraftRecoveryOpGen,
  getKnownDraftRevision,
  isDraftCanvasSessionActive,
  isDraftDiscardInFlight,
  nextDraftWriteStamp,
  recordDraftRecoveryDecision,
  resetAllDraftClientState,
  resetDraftCanvasRevisionsForTesting,
  setAdoptedDraftRevision,
  setKnownDraftRevision,
} from '../api/draftWriteFence';
import { deepEqualStorageNodes } from './useMultiCanvas';
import { loadDraft, serializeDraftBusinessSnapshot } from '../pages/DraftSandbox/persistence';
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
    hasProject: true,
    canvasId: 10,
    baseVersion: 3,
    dirty: false,
    hasDraftOnServer: false,
    snapshot: '{"sheets":[]}',
    lastSnapshot: '{"sheets":[]}',
    resetPending: false,
    blockedSnapshot: null,
    blockedReason: null,
    inflightUnloadKey: null,
    inflightWriteKey: null,
    bytes: 128,
    maxBytes: 60 * 1024,
    ...overrides,
  };
}

describe('evaluateUnloadFlush (债务 #44 + 三审：无编辑不发草稿 + 细粒度在途协调 + 阻塞一致)', () => {
  it('1. 暂停 / 缺上下文 → skip', () => {
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ paused: true, dirty: true, lastSnapshot: null })), { action: 'skip' });
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ hasProject: false, dirty: true })), { action: 'skip' });
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ canvasId: null, dirty: true })), { action: 'skip' });
    assert.deepEqual(evaluateUnloadFlush(mkUnloadInput({ baseVersion: null, dirty: true })), { action: 'skip' });
  });

  it('2. 加载后前 30s 无编辑离页（lastSnapshot=null & dirty=false）→ 仅 rebaseline 不发 PUT', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({ lastSnapshot: null, dirty: false, snapshot: '{"v":1}' }),
    );
    assert.deepEqual(res, { action: 'rebaseline', snapshot: '{"v":1}', consumeReset: false });
  });

  it('3. 加载后前 30s 有真实编辑立即离页（lastSnapshot=null & dirty=true）→ flush 保底', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({ lastSnapshot: null, dirty: true, snapshot: '{"v":2}' }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":2}', consumeReset: false });
  });

  it('4. 内容与基线一致且无冲突在途写入 → skip', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({ lastSnapshot: '{"v":1}', snapshot: '{"v":1}', dirty: false }),
    );
    assert.deepEqual(res, { action: 'skip' });
  });

  it('5. 主版本保存后触发 resetPending 且无新编辑 → rebaseline 并消费 reset，防止复活已删草稿', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":2}',
        resetPending: true,
        dirty: false,
      }),
    );
    assert.deepEqual(res, { action: 'rebaseline', snapshot: '{"v":2}', consumeReset: true });
  });

  it('6. 主版本保存后用户又立即作了新编辑（resetPending & dirty=true）→ flush 并消费 reset', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":3}',
        resetPending: true,
        dirty: true,
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":3}', consumeReset: true });
  });

  it('7. visibilitychange + pagehide 同一次离页连续触发 → 相同 inflightUnloadKey 去重只发一次', () => {
    const first = evaluateUnloadFlush(
      mkUnloadInput({ lastSnapshot: '{"v":1}', snapshot: '{"v":2}', dirty: true, inflightUnloadKey: null }),
    );
    assert.equal(first.action, 'flush');
    const second = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":2}',
        dirty: true,
        inflightUnloadKey: first.action === 'flush' ? first.flushKey : null,
        inflightWriteKey: first.action === 'flush' ? first.flushKey : null,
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
        inflightUnloadKey: '10:3:{"v":2}',
        inflightWriteKey: '10:3:{"v":2}',
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":4}', consumeReset: false });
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
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":1}', consumeReset: true });
  });

  it('11. 干净画布且本会话从未写过草稿（!dirty & !hasDraftOnServer）但快照变化 → 仅 rebaseline 不发幽灵草稿（Claude R2）', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":2}',
        dirty: false,
        hasDraftOnServer: false,
      }),
    );
    assert.deepEqual(res, { action: 'rebaseline', snapshot: '{"v":2}', consumeReset: false });
  });

  it('12. 阻塞生命周期与 tick 对齐：未 reset 时命中 413/429 阻塞 → skip；发生 reset 后释放旧阻塞 → flush（Codex R3）', () => {
    assert.deepEqual(
      evaluateUnloadFlush(
        mkUnloadInput({
          lastSnapshot: '{"v":1}',
          snapshot: '{"v":2}',
          dirty: true,
          blockedSnapshot: '{"v":2}',
          blockedReason: 'quota',
        }),
      ),
      { action: 'skip' },
    );
    assert.deepEqual(
      evaluateUnloadFlush(
        mkUnloadInput({
          lastSnapshot: '{"v":1}',
          snapshot: '{"v":2}',
          dirty: true,
          resetPending: true,
          blockedSnapshot: '{"v":2}',
          blockedReason: 'quota',
        }),
      ),
      { action: 'flush', flushKey: '10:3:{"v":2}', consumeReset: true },
    );
  });

  it('13. 普通 tick 发送 A 在途时用户继续编辑 B 立即离页 → 不被在途 A 阻挡，正常 keepalive flush B（三审 Codex R1）', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":0}',
        snapshot: '{"v":2}',
        dirty: true,
        inflightUnloadKey: null,
        inflightWriteKey: '10:3:{"v":1}',
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":2}', consumeReset: false });
  });

  it('14. 基线 A → 在途 B → 回包前撤销回 A 并立即离页 → 发现冲突在途 B，禁止按旧基线跳过，必须补发 A（三审 Codex R2）', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":1}',
        dirty: true,
        inflightUnloadKey: '10:3:{"v":2}',
        inflightWriteKey: '10:3:{"v":2}',
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":1}', consumeReset: false });
  });

  it('15. unload A → tick B → 撤销 A 再离页（inflightUnloadKey=A, inflightWriteKey=B）→ 不按旧 A 去重，必须补发 A（四审 Codex R3）', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: '{"v":1}',
        dirty: true,
        inflightUnloadKey: '10:3:{"v":1}',
        inflightWriteKey: '10:3:{"v":2}',
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":1}', consumeReset: false });
  });

  it('16. 写入网络失败致基线失效（lastSnapshot=null, hasDraftOnServer=true）即使 !dirty 也必须补发同步（四审 Codex R2 + Claude R1）', () => {
    const res = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: null,
        snapshot: '{"v":1}',
        dirty: false,
        hasDraftOnServer: true,
      }),
    );
    assert.deepEqual(res, { action: 'flush', flushKey: '10:3:{"v":1}', consumeReset: false });
  });
});

function mkTickInput(overrides: Partial<TickSyncInput> = {}): TickSyncInput {
  const snapshot = overrides.snapshot ?? '{"v":1}';
  return {
    dirty: false,
    hasDraftOnServer: false,
    snapshot,
    lastSnapshot: '{"v":1}',
    resetPending: false,
    blockedSnapshot: null,
    blockedReason: null,
    activeUnloadKey: null,
    inflightWriteKey: null,
    currentFlushKey: `10:3:${snapshot}`,
    ...overrides,
  };
}

describe('evaluateTickSync (三审 Codex R1–R3 + Claude R2–R5)', () => {
  it('1. resetPending & !dirty → rebaseline 并消费 reset', () => {
    assert.deepEqual(
      evaluateTickSync(mkTickInput({ resetPending: true, dirty: false, snapshot: '{"v":2}' })),
      { action: 'rebaseline', snapshot: '{"v":2}', consumeReset: true },
    );
  });

  it('2. resetPending & dirty → 消费 reset 并继续 put（同时忽略过期 429 阻塞）', () => {
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          resetPending: true,
          dirty: true,
          snapshot: '{"v":1}',
          lastSnapshot: '{"v":1}',
          blockedSnapshot: '{"v":1}',
          blockedReason: 'quota',
        }),
      ),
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

  it('6. 干净画布且从未写过草稿（!dirty & !hasDraftOnServer）快照偏移 → rebaseline；已写过草稿 → put 覆盖旧草稿（Claude R2）', () => {
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({ dirty: false, hasDraftOnServer: false, lastSnapshot: '{"v":1}', snapshot: '{"v":2}' }),
      ),
      { action: 'rebaseline', snapshot: '{"v":2}', consumeReset: false },
    );
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({ dirty: false, hasDraftOnServer: true, lastSnapshot: '{"v":1}', snapshot: '{"v":2}' }),
      ),
      { action: 'put', consumeReset: false },
    );
  });

  it('7. 卸载通道已发送同快照在途 keepalive PUT → tick 跳过重复发送；若快照已变 B → tick 正常发送 B（Codex R2）', () => {
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          dirty: true,
          lastSnapshot: '{"v":1}',
          snapshot: '{"v":2}',
          activeUnloadKey: '10:3:{"v":2}',
          inflightWriteKey: '10:3:{"v":2}',
          currentFlushKey: '10:3:{"v":2}',
        }),
      ),
      { action: 'no_changes' },
    );
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          dirty: true,
          lastSnapshot: '{"v":1}',
          snapshot: '{"v":3}',
          activeUnloadKey: '10:3:{"v":2}',
          inflightWriteKey: '10:3:{"v":2}',
          currentFlushKey: '10:3:{"v":3}',
        }),
      ),
      { action: 'put', consumeReset: false },
    );
  });

  it('8. 基线 A → 在途 B → 撤销回 A 且 tick 触发 → 发现冲突在途 B，不得判 no_changes，必须补发 A（三审 Codex R2）', () => {
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          dirty: true,
          lastSnapshot: '{"v":1}',
          snapshot: '{"v":1}',
          activeUnloadKey: '10:3:{"v":2}',
          inflightWriteKey: '10:3:{"v":2}',
          currentFlushKey: '10:3:{"v":1}',
        }),
      ),
      { action: 'put', consumeReset: false },
    );
  });

  it('9. unload A → tick B → 撤销 A（activeUnloadKey=A, inflightWriteKey=B）→ 禁止按旧 A 去重，必须 put A（四审 Codex R3）', () => {
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          dirty: true,
          lastSnapshot: '{"v":1}',
          snapshot: '{"v":1}',
          activeUnloadKey: '10:3:{"v":1}',
          inflightWriteKey: '10:3:{"v":2}',
          currentFlushKey: '10:3:{"v":1}',
        }),
      ),
      { action: 'put', consumeReset: false },
    );
  });

  it('10. 前次写入失败后基线失效（lastSnapshot=null, hasDraftOnServer=true）→ 即使 !dirty 也必须补发 put（四审 Codex R2 + Claude R1）', () => {
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          dirty: false,
          hasDraftOnServer: true,
          lastSnapshot: null,
          snapshot: '{"v":1}',
        }),
      ),
      { action: 'put', consumeReset: false },
    );
  });
});

describe('serializeDraftBusinessSnapshot & loadDraft (三审 Codex R4 + 四审 Codex R6：过滤运行时字段 + 损坏数据容错)', () => {
  it('1. 仅 selected / dragging / measured 变化 → 业务快照不变，不误触发写盘与存储满拦截', () => {
    const baseNodes = [
      { id: 'n1', type: 'step', position: { x: 100, y: 200 }, data: { label: '步骤' } },
    ];
    const selectedNodes = [
      {
        id: 'n1',
        type: 'step',
        position: { x: 100, y: 200 },
        data: { label: '步骤' },
        selected: true,
        dragging: false,
        measured: { width: 120, height: 48 },
      },
    ];
    const baseEdges = [{ id: 'e1', source: 'n1', target: 'n1', sourceHandle: 'r', targetHandle: 'l' }];
    const selectedEdges = [
      { id: 'e1', source: 'n1', target: 'n1', sourceHandle: 'r', targetHandle: 'l', selected: true },
    ];
    assert.equal(
      serializeDraftBusinessSnapshot(baseNodes, baseEdges),
      serializeDraftBusinessSnapshot(selectedNodes, selectedEdges),
    );
  });

  it('2. 真实内容改动（改文字 / 移位置 / 改连线文字）→ 业务快照变化，正常触发持久化', () => {
    const a = [{ id: 'n1', type: 'step', position: { x: 100, y: 200 }, data: { label: '步骤' } }];
    const renamed = [{ id: 'n1', type: 'step', position: { x: 100, y: 200 }, data: { label: '审批' } }];
    const moved = [{ id: 'n1', type: 'step', position: { x: 150, y: 200 }, data: { label: '步骤' } }];
    assert.notEqual(serializeDraftBusinessSnapshot(a, []), serializeDraftBusinessSnapshot(renamed, []));
    assert.notEqual(serializeDraftBusinessSnapshot(a, []), serializeDraftBusinessSnapshot(moved, []));
    const e1 = [{ id: 'e1', source: 'n1', target: 'n2', label: '是' }];
    const e2 = [{ id: 'e1', source: 'n1', target: 'n2', label: '否' }];
    assert.notEqual(serializeDraftBusinessSnapshot(a, e1), serializeDraftBusinessSnapshot(a, e2));
  });

  it('3. 损坏的 v1 草稿数据（含 null 节点 / 缺失 position / null 边）→ loadDraft 返回 null 降级，serialize 不抛异常（四审 Codex R6）', () => {
    const prevStorage = (globalThis as Record<string, unknown>).localStorage;
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    };
    try {
      store.set(
        'business-flow:draft-sandbox:v1',
        JSON.stringify({ version: 1, nodes: [null, { id: 'n1', data: { label: 'x' } }], edges: [], updatedAt: 1 }),
      );
      assert.equal(loadDraft(), null);

      store.set(
        'business-flow:draft-sandbox:v1',
        JSON.stringify({
          version: 1,
          nodes: [{ id: 'n1', type: 'step', position: { x: 0, y: 0 }, data: { label: 'ok' } }],
          edges: [null],
          updatedAt: 1,
        }),
      );
      assert.equal(loadDraft(), null);

      // 非字符串 label（如对象）同样视为损坏，防止 DraftNode 渲染崩溃（五审 Claude R5）
      store.set(
        'business-flow:draft-sandbox:v1',
        JSON.stringify({
          version: 1,
          nodes: [{ id: 'n1', type: 'step', position: { x: 0, y: 0 }, data: { label: { bad: 1 } } }],
          edges: [],
          updatedAt: 1,
        }),
      );
      assert.equal(loadDraft(), null);

      // 直接喂入异常数组也不得在渲染期抛异常
      assert.equal(
        serializeDraftBusinessSnapshot(
          [null as never, { id: 'n1', position: null, data: { label: 'bad' } } as never],
          [null as never],
        ),
        JSON.stringify({ nodes: [], edges: [] }),
      );
    } finally {
      if (prevStorage === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        (globalThis as Record<string, unknown>).localStorage = prevStorage;
      }
    }
  });
});

describe('shouldEagerRebaseline & buildPutDraftPayloadString (五审 Codex R2/R5 + Claude R1)', () => {
  it('1. 仅明确 resetPending 或干净首次挂载（无未知草稿且无在途写入）允许 eager baseline；失败后未知态禁止误清', () => {
    assert.equal(
      shouldEagerRebaseline({
        dirty: false,
        resetPending: false,
        lastSnapshot: null,
        hasDraftOnServer: false,
        hasInflightWrite: false,
      }),
      true,
    );
    // 普通失败后 lastSnapshot=null, hasDraftOnServer=true → 无 resetPending 时禁止重建基线清标记
    assert.equal(
      shouldEagerRebaseline({
        dirty: false,
        resetPending: false,
        lastSnapshot: null,
        hasDraftOnServer: true,
        hasInflightWrite: false,
      }),
      false,
    );
    // 有在途写入时禁止抢跑重建基线
    assert.equal(
      shouldEagerRebaseline({
        dirty: false,
        resetPending: false,
        lastSnapshot: null,
        hasDraftOnServer: false,
        hasInflightWrite: true,
      }),
      false,
    );
    // 明确主版本保存 resetPending 且 !dirty → 允许重置基线
    assert.equal(
      shouldEagerRebaseline({
        dirty: false,
        resetPending: true,
        lastSnapshot: null,
        hasDraftOnServer: true,
        hasInflightWrite: true,
      }),
      true,
    );
  });

  it('2. 含大量引号/反斜杠的快照原始字节 <60KB，经实际请求体双重转义后超 60KB → 准确命中 too_large（五审 Codex R5）', () => {
    const rawSnapshot = JSON.stringify({ quoteHeavy: '"\\'.repeat(12_000) });
    const rawBytes = Buffer.byteLength(rawSnapshot, 'utf-8');
    const wirePayload = buildPutDraftPayloadString({
      data: rawSnapshot,
      baseVersion: 3,
      clientId: 'tab_test_01',
      clientSeq: 4,
      expectedRevision: 2,
    });
    const wireBytes = Buffer.byteLength(wirePayload, 'utf-8');
    assert.ok(rawBytes > 40_000 && rawBytes < 60 * 1024, `rawBytes=${rawBytes} should be under 60KB`);
    assert.ok(wireBytes > 60 * 1024, `wireBytes=${wireBytes} should exceed 60KB after JSON escaping`);

    const decision = evaluateUnloadFlush(
      mkUnloadInput({
        lastSnapshot: '{"v":1}',
        snapshot: rawSnapshot,
        dirty: true,
        bytes: wireBytes,
        maxBytes: 60 * 1024,
      }),
    );
    assert.deepEqual(decision, { action: 'too_large' });
  });

  it('3. draftWriteFence 按画布会话隔离 clientId、重入刷新会话与账号切换整库清空（十二审 Codex R2 + Claude R1/R2）', () => {
    const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Blocked by privacy mode', 'SecurityError');
      },
    });
    try {
      resetDraftCanvasRevisionsForTesting();
      const firstClientId = beginDraftCanvasSession(99);
      assert.ok(firstClientId.startsWith('tab_') && firstClientId.length >= 12);
      const s1 = nextDraftWriteStamp(99);
      const s2 = nextDraftWriteStamp(99);
      assert.equal(s1.clientId, firstClientId);
      assert.equal(s2.clientId, firstClientId);
      assert.equal(s2.clientSeq, s1.clientSeq + 1);

      setKnownDraftRevision(99, 3);
      assert.equal(getKnownDraftRevision(99), 3);
      setAdoptedDraftRevision(99, 5);
      assert.equal(getAdoptedDraftRevision(99), 5);
      assert.equal(getKnownDraftRevision(99), 5);
      clearAdoptedDraftRevision(99);
      assert.equal(getAdoptedDraftRevision(99), undefined);

      // 同一 SPA 会话切走并重入画布 99 → 生成新 clientId 且清空上次遗留的修订号缓存；旧 clientId 会话立即失效（十三审 Codex R4）
      assert.equal(isDraftCanvasSessionActive(99, firstClientId), true);
      clearDraftCanvasSession(99);
      assert.equal(isDraftCanvasSessionActive(99, firstClientId), false);
      assert.equal(getKnownDraftRevision(99), undefined);
      const secondClientId = beginDraftCanvasSession(99);
      assert.notEqual(secondClientId, firstClientId);
      assert.equal(isDraftCanvasSessionActive(99, firstClientId), false);
      assert.equal(isDraftCanvasSessionActive(99, secondClientId), true);
      assert.equal(getKnownDraftRevision(99), undefined);

      // 登录/登出切换账号 → 清空全部画布缓存与活跃会话标记，不跨账号污染
      setKnownDraftRevision(99, 7);
      setKnownDraftRevision(100, 4);
      resetAllDraftClientState();
      assert.equal(isDraftCanvasSessionActive(99, secondClientId), false);
      assert.equal(getKnownDraftRevision(99), undefined);
      assert.equal(getKnownDraftRevision(100), undefined);
    } finally {
      if (prevDesc) {
        Object.defineProperty(globalThis, 'localStorage', prevDesc);
      } else {
        delete (globalThis as Record<string, unknown>).localStorage;
      }
    }
  });

  it('4. resolveDraftWriteOutcome：stale_conflict 失效旧基线并阻塞原快照；撤销回旧基线触发新编辑同步（八至十审）', () => {
    const stale = resolveDraftWriteOutcome({
      staleIgnored: true,
      currentRevision: 5,
      sentSnapshot: '{"v":"C"}',
      currentSnapshot: '{"v":"C"}',
    });
    assert.deepEqual(stale, {
      kind: 'stale_conflict',
      blockSnapshot: '{"v":"C"}',
      serverRevision: 5,
    });

    // 冲突后 lastSnapshot 已失效为 null、hasDraftOnServer=true、blockedSnapshot='{"v":"C"}'：
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          dirty: true,
          hasDraftOnServer: true,
          lastSnapshot: null,
          snapshot: '{"v":"C"}',
          blockedSnapshot: '{"v":"C"}',
          blockedReason: 'stale',
        }),
      ),
      { action: 'blocked' },
    );
    assert.deepEqual(
      evaluateUnloadFlush(
        mkUnloadInput({
          dirty: true,
          hasDraftOnServer: true,
          lastSnapshot: null,
          snapshot: '{"v":"C"}',
          blockedSnapshot: '{"v":"C"}',
          blockedReason: 'stale',
        }),
      ),
      { action: 'skip' },
    );
    // 十一审 Codex R2：跨客户端 stale_conflict 进入 draftConflictBlocked=true 后，
    // 即使快照继续变化为新内容 '{"v":"D"}'，tick 与离页均不得静默覆盖他页草稿，直到发生 resetPending（主保存/重载）
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          dirty: true,
          hasDraftOnServer: true,
          lastSnapshot: null,
          snapshot: '{"v":"D"}',
          draftConflictBlocked: true,
          blockedSnapshot: '{"v":"C"}',
          blockedReason: 'stale',
        }),
      ),
      { action: 'blocked' },
    );
    assert.deepEqual(
      evaluateUnloadFlush(
        mkUnloadInput({
          dirty: true,
          hasDraftOnServer: true,
          lastSnapshot: null,
          snapshot: '{"v":"D"}',
          draftConflictBlocked: true,
          blockedSnapshot: '{"v":"C"}',
          blockedReason: 'stale',
        }),
      ),
      { action: 'skip' },
    );
    assert.deepEqual(
      evaluateTickSync(
        mkTickInput({
          dirty: true,
          hasDraftOnServer: true,
          lastSnapshot: null,
          snapshot: '{"v":"D"}',
          draftConflictBlocked: true,
          resetPending: true,
        }),
      ),
      { action: 'put', consumeReset: true },
    );

    // tick 发送 A 期间用户继续编辑为超阈值大快照 B → A 成功后仅更新 lastSnapshot=A，不将状态覆盖为 saved
    assert.deepEqual(
      resolveDraftWriteOutcome({
        staleIgnored: false,
        sentSnapshot: '{"v":"A"}',
        currentSnapshot: '{"v":"B-large"}',
      }),
      {
        kind: 'committed',
        lastSnapshot: '{"v":"A"}',
        markSaved: false,
      },
    );
    assert.deepEqual(
      resolveDraftWriteOutcome({
        staleIgnored: false,
        sentSnapshot: '{"v":"A"}',
        currentSnapshot: '{"v":"A"}',
      }),
      {
        kind: 'committed',
        lastSnapshot: '{"v":"A"}',
        markSaved: true,
      },
    );
  });

  it('5. 客户端 deleteDraft 携带唯一 clientId 与条件参数，收到 staleIgnored 绝不二次重删（十审）', async () => {
    const prevFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          ok: true,
          staleIgnored: true,
          currentRevision: 9,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const ownId = getDraftClientId(42);
      const res = await apiDeleteDraft(42);
      assert.equal(calls.length, 1, 'must NOT auto-retry DELETE on staleIgnored');
      assert.ok(
        calls[0].includes(`clientId=${ownId}&`),
        `expected DELETE to use own clientId=${ownId}, got ${calls[0]}`,
      );
      assert.equal(res.deleted, false);
      assert.equal(res.staleIgnored, true);
      assert.equal(res.currentRevision, 9);

      await apiDeleteDraft(
        42,
        { clientId: 'tab_fixed', clientSeq: 7 },
        { expectedRevision: 3, matchOwnOrExpected: true, minBaseVersion: 5 },
      );
      assert.equal(calls.length, 2);
      assert.ok(
        calls[1].includes('clientId=tab_fixed&clientSeq=7&expectedRevision=3&matchOwnOrExpected=1&minBaseVersion=5'),
        `expected preCapturedStamp + CAS + minBaseVersion params in URL, got ${calls[1]}`,
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('6. 十二/十三审 Codex R6/R5 + Claude R5：按 canvasId 隔离暂停锁与重置号，释放主保存后立即解除离页盲区（仅保留定时尾缓冲）', () => {
    resumeDraftAutosave();
    assert.equal(isMainSaveActive(10), false);
    assert.equal(isDraftAutosavePaused(10), false);
    assert.equal(isDraftAutosavePaused(20), false);
    pauseDraftAutosave(10);
    assert.equal(isMainSaveActive(10), true);
    assert.equal(isDraftAutosavePaused(10), true);
    assert.equal(isDraftAutosavePaused(20), false, 'canvas 20 must remain unpaused while saving canvas 10');
    pauseDraftAutosave(10);
    releaseMainSavePause(10, 2000);
    assert.equal(isMainSaveActive(10), true, 'still held by outer save on canvas 10');
    releaseMainSavePause(10, 2000);
    // 主保存已结束：isMainSaveActive=false（离页立即允许按 CAS 保存，无 2s 盲区），但定时 tick 仍受 2s 尾缓冲保护
    assert.equal(isMainSaveActive(10), false);
    assert.equal(isDraftAutosavePaused(10), true);

    // 按 canvasId 隔离 resetDraftAutosaveSnapshot：重置 10 不影响 20
    const before10 = getDraftSnapshotResetVersion(10);
    const before20 = getDraftSnapshotResetVersion(20);
    resetDraftAutosaveSnapshot(10);
    assert.equal(getDraftSnapshotResetVersion(10), before10 + 1);
    assert.equal(getDraftSnapshotResetVersion(20), before20);
    resumeDraftAutosave();
  });

  it('7. 十四审 Codex R2–R5：精确区分 404 no_draft 与 404 not_found、恢复决策类型与放弃中状态及会话失效拦截', () => {
    resetDraftCanvasRevisionsForTesting();
    // Codex R5：仅严格 404 + no_draft + 合法非负整数 revision 为真无草稿
    assert.equal(isExplicitNoDraftError({ status: 404, error: 'no_draft', revision: 0 }), true);
    assert.equal(isExplicitNoDraftError({ status: 404, error: 'no_draft', revision: 4 }), true);
    assert.equal(isExplicitNoDraftError({ status: 404, error: 'not_found' }), false);
    assert.equal(isExplicitNoDraftError({ status: 404, error: 'no_draft' }), false);
    assert.equal(isExplicitNoDraftError({ status: 404, error: 'no_draft', revision: -1 }), false);
    assert.equal(isExplicitNoDraftError({ status: 500, error: 'no_draft', revision: 0 }), false);

    // Codex R2/R3 + Claude R1/R3：恢复决策类型、写戳绑定放弃态、共享操作代数与 clearKnownDraftRevision
    assert.deepEqual(getDraftRecoveryDecision(88), { epoch: 0, kind: 'none' });
    const g0 = getDraftRecoveryOpGen(88);
    assert.equal(advanceDraftRecoveryOpGen(88), g0 + 1);

    beginDraftDiscardInFlight(88, 'tab_a:1');
    assert.equal(isDraftDiscardInFlight(88), true);
    endDraftDiscardInFlight(88, 'tab_other:99');
    assert.equal(isDraftDiscardInFlight(88), true, 'foreign stamp must not clear active discard');
    endDraftDiscardInFlight(88, 'tab_a:1');
    assert.equal(isDraftDiscardInFlight(88), false);

    setKnownDraftRevision(88, 6);
    assert.equal(getKnownDraftRevision(88), 6);
    clearKnownDraftRevision(88);
    assert.equal(getKnownDraftRevision(88), undefined);

    const d1 = recordDraftRecoveryDecision(88, 'discarded');
    assert.deepEqual(d1, { epoch: 1, kind: 'discarded' });
    const d2 = recordDraftRecoveryDecision(88, 'kept');
    assert.deepEqual(d2, { epoch: 2, kind: 'kept' });
    // Codex R1：kept 决策不写入 knownRevision 且保持 draftConflictBlocked，dirty=true 状态下 tick/离页均不得覆盖原草稿
    assert.equal(getKnownDraftRevision(88), undefined);
    assert.deepEqual(
      evaluateTickSync(mkTickInput({ dirty: true, lastSnapshot: null, snapshot: '{"dirty":1}', draftConflictBlocked: true })),
      { action: 'blocked' },
    );
    assert.deepEqual(
      evaluateUnloadFlush(mkUnloadInput({ dirty: true, lastSnapshot: null, snapshot: '{"dirty":1}', draftConflictBlocked: true })),
      { action: 'skip' },
    );

    setAdoptedDraftRevision(88, 3);
    assert.deepEqual(getDraftRecoveryDecision(88), { epoch: 3, kind: 'restored' });

    // Codex R4：sessionActive=false 时 canCommitDraftWrite 拒绝提交迟到 PUT 回包
    assert.equal(canCommitDraftWrite(mkCommitInput({ sessionActive: false })), false);
    assert.equal(canCommitDraftWrite(mkCommitInput({ sessionActive: true })), true);
  });
});

function mkCommitInput(overrides: Partial<DraftWriteCommitCheckInput> = {}): DraftWriteCommitCheckInput {
  return {
    cancelled: false,
    paused: false,
    capturedSeq: 2,
    currentSeq: 2,
    capturedCanvasId: 10,
    currentCanvasId: 10,
    capturedBaseVersion: 3,
    currentBaseVersion: 3,
    capturedResetVersion: 1,
    currentResetVersion: 1,
    ...overrides,
  };
}

describe('canCommitDraftWrite (双外审 Codex R1/R2 + Claude R3：异步回包乱序与跨版本护栏)', () => {
  it('1. 序号与上下文全部一致且未暂停/取消 → 允许提交基线与状态', () => {
    assert.equal(canCommitDraftWrite(mkCommitInput()), true);
  });

  it('2. 响应乱序（旧请求 seq=1 晚于新请求 seq=2 返回）→ 拒绝覆盖较新基线', () => {
    assert.equal(canCommitDraftWrite(mkCommitInput({ capturedSeq: 1, currentSeq: 2 })), false);
  });

  it('3. 主版本保存完成（baseVersion 或 resetVersion 推进）→ 延迟回包不得覆写基线或写入阻塞态', () => {
    assert.equal(
      canCommitDraftWrite(mkCommitInput({ capturedBaseVersion: 3, currentBaseVersion: 4 })),
      false,
    );
    assert.equal(
      canCommitDraftWrite(mkCommitInput({ capturedResetVersion: 1, currentResetVersion: 2 })),
      false,
    );
  });

  it('4. 切换画布 / 暂停中 / effect 已卸载 → 均拒绝提交', () => {
    assert.equal(
      canCommitDraftWrite(mkCommitInput({ capturedCanvasId: 10, currentCanvasId: 11 })),
      false,
    );
    assert.equal(canCommitDraftWrite(mkCommitInput({ paused: true })), false);
    assert.equal(canCommitDraftWrite(mkCommitInput({ cancelled: true })), false);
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
