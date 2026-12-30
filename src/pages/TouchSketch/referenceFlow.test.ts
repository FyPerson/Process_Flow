import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { MultiCanvasProject } from '../../types/flow.ts';
import {
  computeDiscussionChangeSummary,
  extractReferenceBackdrop,
  listSheetLanes,
  parseReferenceProjectJson,
  renderReferenceBackdropSvg,
} from './referenceFlow.ts';
import { buildSketchSvgString } from './exportPng.ts';

function makeSampleSwimlaneProject(): MultiCanvasProject {
  return {
    version: 2,
    id: 'proj_sysiter',
    name: '系统迭代流程',
    activeSheetId: 'sheet_main',
    sheets: [
      {
        id: 'sheet_main',
        name: '主流程',
        nodes: [
          {
            id: 'lane_biz',
            name: '业务方',
            type: 'lane',
            position: { x: 0, y: 0 },
            size: { width: 320, height: 600 },
            expandable: false,
            backgroundColor: '#f0f7ff',
          },
          {
            id: 'lane_dev',
            name: '研发',
            type: 'lane',
            position: { x: 320, y: 0 },
            size: { width: 320, height: 600 },
            expandable: false,
            backgroundColor: '#eefaf8',
          },
          {
            id: 'n_req',
            name: '提交需求',
            type: 'process',
            position: { x: 80, y: 100 },
            size: { width: 160, height: 56 },
            expandable: false,
            systemStatus: 'present',
          },
          {
            id: 'n_review',
            name: '代码评审 <A&B>',
            type: 'decision',
            position: { x: 400, y: 220 },
            size: { width: 160, height: 84 },
            expandable: false,
          },
        ],
        connectors: [
          {
            id: 'c_1',
            sourceID: 'n_req',
            targetID: 'n_review',
            sourceHandle: 'right',
            targetHandle: 'left-target',
            label: '流转',
          },
        ],
      },
    ],
  };
}

describe('TouchSketch referenceFlow — 已有泳道流程图底图载入、局部筛选、合成导出与改动位置摘要', () => {
  it('1. 完整解析多泳道流程图，保留泳道底色、节点归属、连线标签并支持按泳道局部过滤', () => {
    const project = makeSampleSwimlaneProject();
    const lanesMeta = listSheetLanes(project.sheets[0]);
    assert.deepEqual(lanesMeta, [
      { id: 'lane_biz', name: '业务方' },
      { id: 'lane_dev', name: '研发' },
    ]);

    const full = extractReferenceBackdrop(project, {
      sourceKind: 'server',
      canvasId: 18,
    });
    assert.ok(full);
    assert.equal(full.lanes.length, 2);
    assert.equal(full.nodes.length, 2);
    assert.equal(full.edges.length, 1);
    assert.equal(full.nodes.find((n) => n.id === 'n_req')?.laneName, '业务方');
    assert.equal(full.nodes.find((n) => n.id === 'n_review')?.laneName, '研发');

    // 仅选「研发」泳道时，自动只保留研发泳道与其中节点，剔除跨泳道悬挂边
    const devOnly = extractReferenceBackdrop(project, {
      sourceKind: 'server',
      canvasId: 18,
      selectedLaneIds: new Set(['lane_dev']),
    });
    assert.ok(devOnly);
    assert.equal(devOnly.lanes.length, 1);
    assert.equal(devOnly.lanes[0].name, '研发');
    assert.equal(devOnly.nodes.length, 1);
    assert.equal(devOnly.nodes[0].id, 'n_review');
    assert.equal(devOnly.edges.length, 0);
  });

  it('2. 底图 SVG 严格转义 XML 并与手绘白板合成为同一张离线导出 SVG', () => {
    const project = makeSampleSwimlaneProject();
    const backdrop = extractReferenceBackdrop(project, { sourceKind: 'json' });
    assert.ok(backdrop);

    const backdropSvg = renderReferenceBackdropSvg(backdrop, 0.45);
    assert.ok(backdropSvg.includes('opacity="0.45"'));
    assert.ok(backdropSvg.includes('代码评审 &lt;A&amp;B&gt;'));
    assert.ok(!backdropSvg.includes('<A&B>'));

    // 即使手绘层为空，只要有底图也能正常合成导出
    const combined = buildSketchSvgString(
      {
        title: '系统迭代评审',
        nodes: [],
        edges: [],
        freeStrokes: [],
      },
      48,
      { backdrop, backdropOpacity: 0.5 },
    );
    assert.ok(combined);
    assert.ok(combined.svg.includes('id="reference-flow-backdrop"'));
    assert.ok(combined.svg.includes('业务方'));
  });

  it('3. 纯几何生成「讨论改动位置清单」：按泳道归类原节点旁圈改与新增草稿节点', () => {
    const project = makeSampleSwimlaneProject();
    const backdrop = extractReferenceBackdrop(project, { sourceKind: 'server', canvasId: 18 });
    assert.ok(backdrop);

    const summary = computeDiscussionChangeSummary(backdrop, {
      nodes: [
        {
          id: 'sk_1',
          type: 'process',
          x: 410,
          y: 380,
          width: 160,
          height: 60,
          label: '步骤 1',
          inkStrokes: [],
        },
      ],
      freeStrokes: [
        {
          id: 'st_1',
          points: [
            { x: 420, y: 240 },
            { x: 520, y: 280 },
          ],
          color: '#dc2626',
          width: 3,
        },
      ],
    });
    assert.equal(summary.totalAnnotations, 1);
    assert.equal(summary.totalAddedNodes, 1);
    assert.equal(summary.lanes.length, 1);
    assert.equal(summary.lanes[0].laneName, '研发');
    assert.equal(summary.lanes[0].annotatedNodes[0].nodeName, '代码评审 <A&B>');
    assert.ok(summary.markdown.includes('■ 研发'));
    assert.ok(summary.markdown.includes('新增 1 个草稿节点'));
  });

  it('4. JSON 解析兼容 v2 多页签并拒收损坏或非流程图文本', () => {
    const ok = parseReferenceProjectJson(JSON.stringify(makeSampleSwimlaneProject()));
    assert.equal(ok.ok, true);
    const bad = parseReferenceProjectJson('{invalid');
    assert.equal(bad.ok, false);
    const emptyObj = parseReferenceProjectJson('{"hello":"world"}');
    assert.equal(emptyObj.ok, false);
  });
});
