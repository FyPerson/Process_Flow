import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ImportCanvasRequestSchema,
  MultiCanvasProjectSchema,
} from '../../server/schemas/canvas.ts';
import { canConvertSketchToProject, sketchDocToImportPayload } from './sketchToProject.ts';
import type { SketchDocument } from '../types/sketch.ts';

function makeBaseDoc(partial: Partial<SketchDocument> = {}): SketchDocument {
  return {
    version: 1,
    sessionId: 'sks_test123456',
    title: '会议室流程讨论',
    nodes: [],
    edges: [],
    freeStrokes: [],
    sessionOwnerId: 1,
    updatedAt: 1700000000000,
    ...partial,
  };
}

describe('sketchToProject — 真实服务端双 Schema 强校验', () => {
  it('1. 仅有自由涂鸦（0 节点）禁止转正并抛出清晰错误', () => {
    const doc = makeBaseDoc({
      freeStrokes: [{ id: 'stk_1', points: [{ x: 0, y: 0 }, { x: 50, y: 50 }], color: '#1f2937', width: 3 }],
    });
    assert.equal(canConvertSketchToProject(doc), false);
    assert.throws(() => sketchDocToImportPayload(doc), /至少 1 个流程节点/);
  });

  it('2. 零连线草稿显式输出 sheets[0].connectors = [] 并通过双 Schema 严格校验', () => {
    const doc = makeBaseDoc({
      title: 'A'.repeat(160), // 超过 sheet.name 100 上限但 <= project.name 200 上限
      nodes: [
        {
          id: 'n_start00001',
          type: 'terminator',
          subType: 'start',
          x: -240,
          y: -120,
          width: 160,
          height: 58,
          label: '开始',
          inkStrokes: [],
        },
      ],
      edges: [],
    });

    const payload = sketchDocToImportPayload(doc, { nowMs: 1700000000000 });
    assert.equal(payload.data.sheets.length, 1);
    assert.deepEqual(payload.data.sheets[0].connectors, []);
    assert.equal(payload.data.sheets[0].name.length, 100);
    assert.equal(payload.data.name.length, 160);
    assert.equal(payload.data.activeSheetId, payload.data.sheets[0].id);
    // 负坐标归一化至 (80, 80)
    assert.deepEqual(payload.data.sheets[0].nodes[0].position, { x: 80, y: 80 });
    assert.equal(payload.data.sheets[0].nodes[0].expandable, false);
    assert.equal('style' in payload.data.sheets[0].nodes[0], false, '绝不硬写 style.borderColor');

    assert.doesNotThrow(() => MultiCanvasProjectSchema.parse(payload.data));
    assert.doesNotThrow(() => ImportCanvasRequestSchema.parse(payload));
  });

  it('3. 多节点多连线映射全部 4 方向 CustomNode 非对称 Handle、含草字加 description 提示，通过双 Schema', () => {
    const doc = makeBaseDoc({
      title: '',
      nodes: [
        {
          id: 'n_a000000001',
          type: 'process',
          x: -100,
          y: 20,
          width: 180,
          height: 68,
          label: '步骤 1',
          inkStrokes: [{ id: 'stk_1', points: [{ x: 10, y: 10 }, { x: 40, y: 20 }], color: '#1f2937', width: 3 }],
        },
        {
          id: 'n_b000000002',
          type: 'decision',
          x: 200,
          y: 20,
          width: 180,
          height: 96,
          label: '判断 1',
          inkStrokes: [],
        },
        {
          id: 'n_c000000003',
          type: 'terminator',
          subType: 'end',
          x: 200,
          y: 240,
          width: 160,
          height: 58,
          label: '结束',
          inkStrokes: [],
        },
      ],
      edges: [
        { id: 'e_1000000001', sourceId: 'n_a000000001', targetId: 'n_b000000002', sourceSide: 'right', targetSide: 'left' },
        { id: 'e_2000000002', sourceId: 'n_b000000002', targetId: 'n_c000000003', sourceSide: 'bottom', targetSide: 'top' },
        { id: 'e_3000000003', sourceId: 'n_c000000003', targetId: 'n_a000000001', sourceSide: 'top', targetSide: 'bottom' },
      ],
    });

    const payload = sketchDocToImportPayload(doc, { nowMs: 1700000000000, dateLabel: '2026-12-29' });
    assert.equal(payload.name, '手绘白板草稿 2026-12-29');
    const sheet = payload.data.sheets[0];
    assert.ok(sheet.nodes[0].detailConfig?.description.includes('手写草字'));
    assert.equal(sheet.nodes[1].detailConfig, undefined);

    assert.equal(sheet.connectors[0].sourceHandle, 'right');
    assert.equal(sheet.connectors[0].targetHandle, 'left-target');
    assert.equal(sheet.connectors[1].sourceHandle, 'bottom');
    assert.equal(sheet.connectors[1].targetHandle, 'top-target');
    assert.equal(sheet.connectors[2].sourceHandle, 'top-source');
    assert.equal(sheet.connectors[2].targetHandle, 'bottom-target');

    assert.doesNotThrow(() => MultiCanvasProjectSchema.parse(payload.data));
    assert.doesNotThrow(() => ImportCanvasRequestSchema.parse(payload));
  });

  it('4. 重复旧节点 ID + 关联边负例：隔离歧义关联边防止错连，合法非歧义边保留且通过双 Schema', () => {
    const doc = makeBaseDoc({
      nodes: [
        { id: 'n_dup', type: 'process', x: 0, y: 0, width: 180, height: 68, label: '重复1', inkStrokes: [] },
        { id: 'n_dup', type: 'process', x: 0, y: 120, width: 180, height: 68, label: '重复2', inkStrokes: [] },
        { id: 'n_ok1', type: 'process', x: 300, y: 0, width: 180, height: 68, label: '正常1', inkStrokes: [] },
        { id: 'n_ok2', type: 'process', x: 560, y: 0, width: 180, height: 68, label: '正常2', inkStrokes: [] },
      ],
      edges: [
        // 引用歧义重复 ID，必须被安全跳过而非错连
        { id: 'e_bad', sourceId: 'n_dup', targetId: 'n_ok1', sourceSide: 'right', targetSide: 'left' },
        // 两端均唯一合法，必须保留
        { id: 'e_good', sourceId: 'n_ok1', targetId: 'n_ok2', sourceSide: 'right', targetSide: 'left' },
      ],
    });

    const payload = sketchDocToImportPayload(doc, { nowMs: 1700000000000 });
    const sheet = payload.data.sheets[0];
    assert.equal(sheet.nodes.length, 4);
    assert.equal(new Set(sheet.nodes.map((n) => n.id)).size, 4, '4 个节点必须各自拥有唯一 ID');
    assert.equal(sheet.connectors.length, 1, '歧义关联边必须被隔离跳过');
    assert.equal(sheet.connectors[0].sourceID, 'n_ok1');
    assert.equal(sheet.connectors[0].targetID, 'n_ok2');

    assert.doesNotThrow(() => MultiCanvasProjectSchema.parse(payload.data));
    assert.doesNotThrow(() => ImportCanvasRequestSchema.parse(payload));
  });

  it('5. left→right Handle 映射与极端 NaN / Infinity / 越界尺寸防御均安全通过双 Schema', () => {
    const doc = makeBaseDoc({
      nodes: [
        {
          id: 'n_left000001',
          type: 'process',
          x: Number.NaN,
          y: Number.POSITIVE_INFINITY,
          width: -50,
          height: 999999,
          label: '   ',
          inkStrokes: [],
        },
        {
          id: 'n_right00002',
          type: 'process',
          x: 200,
          y: 100,
          width: 180,
          height: 68,
          label: '右节点',
          inkStrokes: [],
        },
      ],
      edges: [
        {
          id: 'e_lr00000001',
          sourceId: 'n_right00002',
          targetId: 'n_left000001',
          sourceSide: 'left',
          targetSide: 'right',
        },
      ],
    });
    const payload = sketchDocToImportPayload(doc, { nowMs: 1700000000000 });
    const sheet = payload.data.sheets[0];
    assert.equal(sheet.nodes[0].name, '步骤');
    assert.equal(sheet.nodes[0].size.width, 180);
    assert.equal(sheet.nodes[0].size.height, 10000);
    assert.equal(sheet.connectors[0].sourceHandle, 'left');
    assert.equal(sheet.connectors[0].targetHandle, 'right-target');
    assert.doesNotThrow(() => MultiCanvasProjectSchema.parse(payload.data));
    assert.doesNotThrow(() => ImportCanvasRequestSchema.parse(payload));
  });

  it('6. Codex R7：极大有限坐标 (0 与 1e308) 经舍入后不溢出 Infinity，JSON 往返仍通过双 Schema', () => {
    const doc = makeBaseDoc({
      nodes: [
        { id: 'n_zero000001', type: 'process', x: 0, y: 0, width: 180, height: 68, label: '原点', inkStrokes: [] },
        { id: 'n_huge000002', type: 'process', x: 1e308, y: 1e308, width: 180, height: 68, label: '极远', inkStrokes: [] },
      ],
      edges: [],
    });
    const payload = sketchDocToImportPayload(doc, { nowMs: 1700000000000 });
    const roundtripped = JSON.parse(JSON.stringify(payload));
    assert.equal(Number.isFinite(roundtripped.data.sheets[0].nodes[1].position.x), true);
    assert.doesNotThrow(() => MultiCanvasProjectSchema.parse(roundtripped.data));
    assert.doesNotThrow(() => ImportCanvasRequestSchema.parse(roundtripped));
  });
});
