import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SketchDocument } from '../../types/sketch.ts';
import {
  buildSketchSvgString,
  computeExportScale,
  escapeXml,
  exportSketchToPng,
  PNG_MAX_DIMENSION,
  PNG_MAX_PIXELS,
} from './exportPng.ts';

function makeExportDoc(): SketchDocument {
  return {
    version: 1,
    sessionId: 'sks_exp00001',
    title: '审批 <测试> & "草稿"',
    nodes: [
      {
        id: 'n_1',
        type: 'terminator',
        subType: 'start',
        x: -200,
        y: -80,
        width: 160,
        height: 58,
        label: '开始 <A&B>',
        inkStrokes: [
          {
            id: 'stk_in',
            points: [
              { x: 20, y: 20 },
              { x: 60, y: 35 },
            ],
            color: '#1f2937',
            width: 3,
          },
        ],
      },
      {
        id: 'n_2',
        type: 'decision',
        x: 240,
        y: 120,
        width: 180,
        height: 96,
        label: '是否 "通过"?',
        inkStrokes: [],
      },
    ],
    edges: [
      {
        id: 'e_1',
        sourceId: 'n_1',
        targetId: 'n_2',
        sourceSide: 'right',
        targetSide: 'left',
      },
    ],
    freeStrokes: [
      {
        id: 'stk_free',
        points: [
          { x: -240, y: 180 },
          { x: 0, y: 210 },
        ],
        color: 'javascript:alert(1)', // 非法色必须回落安全默认色
        width: 3,
      },
    ],
    sessionOwnerId: null,
    updatedAt: 1700000000000,
  };
}

describe('TouchSketch exportPng — 联合外接盒、XML 转义、像素上限与降半重试', () => {
  it('1. 空白文档拒绝导出并返回 empty_document', async () => {
    const res = await exportSketchToPng({
      title: '',
      nodes: [],
      edges: [],
      freeStrokes: [],
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'empty_document');
  });

  it('2. 构造离线 SVG 严格转义 XML 特殊字符、过滤非法颜色、兼容负坐标并包含连线箭头', () => {
    const doc = makeExportDoc();
    const built = buildSketchSvgString(doc);
    assert.ok(built);
    assert.ok(built.minX < -240);
    assert.ok(built.minY < -80);
    assert.ok(built.svg.includes('&lt;A&amp;B&gt;'));
    assert.ok(built.svg.includes('&quot;通过&quot;'));
    assert.ok(!built.svg.includes('<A&B>'));
    assert.ok(!built.svg.includes('javascript:alert'));
    assert.ok(built.svg.includes('id="sketch-edges"'));
    assert.ok(built.svg.includes('<polygon points='));
    assert.equal(escapeXml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  });

  it('3. 像素上限钳位：超宽或超大面积时等比压低 scale，严格 <= 8192 边长与 16M 像素', () => {
    const sWide = computeExportScale(6000, 500, 2);
    assert.ok(6000 * sWide <= PNG_MAX_DIMENSION);

    const sHuge = computeExportScale(5000, 5000, 2);
    assert.ok(5000 * sHuge * (5000 * sHuge) <= PNG_MAX_PIXELS);
    assert.ok(sHuge < 2);

    // 极端稀疏大跨度（>81920px）与超大正方形（1e10 × 1e10）时绝不反弹越界
    const sUltraWide = computeExportScale(100000, 500, 2);
    assert.ok(sUltraWide > 0);
    assert.ok(Math.floor(100000 * sUltraWide) <= PNG_MAX_DIMENSION);

    const sGiantSquare = computeExportScale(1e10, 1e10, 2);
    assert.ok(sGiantSquare > 0);
    assert.ok(Math.floor(1e10 * sGiantSquare) <= PNG_MAX_DIMENSION);
    assert.ok(Math.floor(1e10 * sGiantSquare) * Math.floor(1e10 * sGiantSquare) <= PNG_MAX_PIXELS);
  });

  it('4. 首次渲染返回 null 或非 image/png 时自动降半缩放重试 1 次；返回宽高与实际渲染像素严格一致', async () => {
    const doc = makeExportDoc();
    const seenDims: Array<{ w: number; h: number }> = [];
    let downloadedName = '';

    const okRetry = await exportSketchToPng(doc, {
      renderSvgToBlob: async (_svg, w, h) => {
        seenDims.push({ w, h });
        if (seenDims.length === 1) {
          // 首次返回错误 MIME 触发重试
          return new Blob(['bad'], { type: 'text/plain' });
        }
        return new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
      },
      triggerDownload: (_blob, filename) => {
        downloadedName = filename;
      },
    });
    assert.equal(okRetry.ok, true);
    assert.equal(okRetry.retried, true);
    assert.equal(seenDims.length, 2);
    assert.ok(seenDims[1].w <= Math.ceil(seenDims[0].w * 0.5) + 1);
    assert.equal(okRetry.width, seenDims[1].w);
    assert.equal(okRetry.height, seenDims[1].h);
    assert.ok(downloadedName.endsWith('.png'));

    // 两次均失败返回 render_failed
    const bothFail = await exportSketchToPng(doc, {
      renderSvgToBlob: async () => null,
    });
    assert.equal(bothFail.ok, false);
    assert.equal(bothFail.reason, 'render_failed');
  });

  it('5. Codex P3 R4/R5/R6：XML 1.0 控制字符清洗且超大跨度重试不溢出 8192/16M 上限', async () => {
    assert.equal(escapeXml('A\u0000\u0001\u0008B\n中文\t\u001FC\uFFFE'), 'AB\n中文\tC');

    const giantDoc: SketchDocument = {
      version: 1,
      sessionId: 'sks_giant001',
      title: '超大\u0001草稿',
      nodes: [
        {
          id: 'n_1',
          type: 'process',
          x: 0,
          y: 0,
          width: 160,
          height: 60,
          label: '左端\u0002',
          inkStrokes: [],
        },
        {
          id: 'n_2',
          type: 'process',
          x: 1e10,
          y: 1e10,
          width: 160,
          height: 60,
          label: '右端',
          inkStrokes: [],
        },
      ],
      edges: [],
      freeStrokes: [],
      sessionOwnerId: null,
      updatedAt: 1700000000000,
    };
    const seenDims: Array<{ w: number; h: number }> = [];
    const res = await exportSketchToPng(giantDoc, {
      renderSvgToBlob: async (svg, w, h) => {
        assert.ok(!svg.includes('\u0001'));
        assert.ok(!svg.includes('\u0002'));
        seenDims.push({ w, h });
        if (seenDims.length === 1) return null;
        return new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
      },
      triggerDownload: () => {},
    });
    assert.equal(res.ok, true);
    assert.equal(seenDims.length, 2);
    assert.ok(seenDims[0].w <= PNG_MAX_DIMENSION && seenDims[0].h <= PNG_MAX_DIMENSION);
    assert.ok(seenDims[0].w * seenDims[0].h <= PNG_MAX_PIXELS);
    assert.ok(seenDims[1].w < seenDims[0].w);
    assert.equal(res.width, seenDims[1].w);
    assert.equal(res.height, seenDims[1].h);
  });
});
