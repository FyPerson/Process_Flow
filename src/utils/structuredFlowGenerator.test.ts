import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MultiCanvasProjectSchema } from '../../server/schemas/canvas.ts';
import {
  generateStructuredFlowFromText,
  MAX_STRUCTURED_INPUT_BYTES,
  STRUCTURED_FLOW_EXAMPLE_JSON,
} from './structuredFlowGenerator.ts';

describe('generateStructuredFlowFromText 结构化泳道流程生成（S2 + R3）', () => {
  it('内置示例模板生成标准页签且 100% 通过服务端 MultiCanvasProjectSchema 校验并达成 0 交叉', () => {
    const res = generateStructuredFlowFromText(STRUCTURED_FLOW_EXAMPLE_JSON);
    assert.equal(res.laneCount, 3);
    assert.equal(res.nodeCount, 5);
    assert.equal(res.edgeCount, 4);
    assert.equal(res.crossingPairCount, 0);

    const parsed = MultiCanvasProjectSchema.safeParse({
      version: 2,
      id: 'proj_test_gen',
      name: '生成契约测试',
      activeSheetId: res.sheet.id,
      sheets: [res.sheet],
    });
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  });

  it('超过 2MB 输入在解析前立即拦截（S0 R3）', () => {
    const oversized = 'a'.repeat(MAX_STRUCTURED_INPUT_BYTES + 16);
    assert.throws(() => generateStructuredFlowFromText(oversized), /2MB/);
  });

  it('非法颜色、重复节点 ID、引用不存在泳道、自环连线、负数行号均被严格拒绝', () => {
    assert.throws(
      () =>
        generateStructuredFlowFromText(
          JSON.stringify({
            sheetName: '坏色',
            lanes: [{ id: 'l1', name: '泳道1', background: 'url(javascript:alert(1))' }],
            nodes: [{ id: 'n1', laneId: 'l1', row: 0, name: '步骤1' }],
            edges: [],
          }),
        ),
      /结构校验失败/,
    );
    assert.throws(
      () =>
        generateStructuredFlowFromText(
          JSON.stringify({
            sheetName: '重ID',
            lanes: [{ id: 'l1', name: '泳道1' }],
            nodes: [
              { id: 'n1', laneId: 'l1', row: 0, name: 'A' },
              { id: 'n1', laneId: 'l1', row: 1, name: 'B' },
            ],
            edges: [],
          }),
        ),
      /重复/,
    );
    assert.throws(
      () =>
        generateStructuredFlowFromText(
          JSON.stringify({
            sheetName: '坏泳道引用',
            lanes: [{ id: 'l1', name: '泳道1' }],
            nodes: [{ id: 'n1', laneId: 'missing', row: 0, name: 'A' }],
            edges: [],
          }),
        ),
      /不存在/,
    );
    assert.throws(
      () =>
        generateStructuredFlowFromText(
          JSON.stringify({
            sheetName: '自环',
            lanes: [{ id: 'l1', name: '泳道1' }],
            nodes: [{ id: 'n1', laneId: 'l1', row: 0, name: 'A' }],
            edges: [{ from: 'n1', to: 'n1' }],
          }),
        ),
      /自环/,
    );
    assert.throws(
      () =>
        generateStructuredFlowFromText(
          JSON.stringify({
            sheetName: '负行号',
            lanes: [{ id: 'l1', name: '泳道1' }],
            nodes: [{ id: 'n1', laneId: 'l1', row: -1, name: 'A' }],
            edges: [],
          }),
        ),
      /结构校验失败/,
    );
  });

  it('200 节点 600 边高交叉压力输入受 80ms 时间预算保护，不卡死主线程（S0 复审 R3）', () => {
    const lanes = Array.from({ length: 10 }, (_, i) => ({ id: `l${i}`, name: `泳道 ${i + 1}` }));
    const nodes = Array.from({ length: 200 }, (_, i) => ({
      id: `n${i}`,
      laneId: `l${i % 10}`,
      row: Math.floor(i / 10),
      name: `节点 ${i}`,
      type: 'process' as const,
    }));
    const edges = Array.from({ length: 600 }, (_, i) => ({
      from: `n${i % 200}`,
      to: `n${(i * 7 + 13) % 200}`,
    })).filter((e) => e.from !== e.to);

    const t0 = performance.now();
    const res = generateStructuredFlowFromText(
      JSON.stringify({ sheetName: '压测大图', lanes, nodes, edges }),
    );
    const elapsed = performance.now() - t0;

    assert.equal(res.nodeCount, 200);
    assert.ok(elapsed < 1500, `200 节点 600 边耗时过长：${elapsed.toFixed(1)}ms`);
  });

  it('同泳道输入 [row 0, row 0, row 1] 时按实际占用顺延，绝不发生节点重叠（S5 R5）', () => {
    const res = generateStructuredFlowFromText(
      JSON.stringify({
        sheetName: '行碰撞顺延',
        lanes: [{ id: 'l1', name: '泳道1' }],
        nodes: [
          { id: 'n1', laneId: 'l1', row: 0, name: '节点A' },
          { id: 'n2', laneId: 'l1', row: 0, name: '节点B' },
          { id: 'n3', laneId: 'l1', row: 1, name: '节点C' },
        ],
        edges: [],
      }),
    );
    const bizNodes = res.sheet.nodes.filter((n) => n.type !== 'lane');
    assert.equal(bizNodes.length, 3);
    const ys = bizNodes.map((n) => n.position.y);
    assert.equal(new Set(ys).size, 3, `三个节点 Y 坐标必须互不重叠，实际：${ys.join(',')}`);
    assert.ok(ys[0] < ys[1] && ys[1] < ys[2]);
  });

  it('拒绝 5/7 位非法十六进制颜色及纯空白页签/泳道/节点名称（S5 R8）', () => {
    for (const badColor of ['#12345', '#1234567']) {
      assert.throws(
        () =>
          generateStructuredFlowFromText(
            JSON.stringify({
              sheetName: '非法色值',
              lanes: [{ id: 'l1', name: '泳道1', background: badColor }],
              nodes: [{ id: 'n1', laneId: 'l1', row: 0, name: '节点A' }],
              edges: [],
            }),
          ),
        /颜色/,
      );
    }
    assert.throws(
      () =>
        generateStructuredFlowFromText(
          JSON.stringify({
            sheetName: '   ',
            lanes: [{ id: 'l1', name: '泳道1' }],
            nodes: [{ id: 'n1', laneId: 'l1', row: 0, name: '节点A' }],
            edges: [],
          }),
        ),
      /页签名称不能为空/,
    );
  });

  it('未显式指定泳道底色时按极浅角色色板循环分配区分色（v1.23.1）', () => {
    const res = generateStructuredFlowFromText(
      JSON.stringify({
        sheetName: '角色浅色板',
        lanes: [
          { id: 'l1', name: '业务' },
          { id: 'l2', name: '对接' },
          { id: 'l3', name: '开发' },
          { id: 'l4', name: '上线' },
        ],
        nodes: [{ id: 'n1', laneId: 'l1', row: 0, name: '发起' }],
        edges: [],
      }),
    );
    const laneBgs = res.sheet.nodes.filter((n) => n.type === 'lane').map((n) => n.style?.background);
    assert.deepEqual(laneBgs, ['#f0f7ff', '#eefaf8', '#f5f3ff', '#fefce8']);
  });
});
