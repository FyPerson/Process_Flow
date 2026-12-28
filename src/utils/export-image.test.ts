// export-image 纯函数单测
//
// 覆盖范围：
//   - safeFilename: 文件名安全字符过滤 + 长度截断
//   - formatExportTimestamp: 时间戳格式 YYYYMMDD-HHmm
//   - buildExportFilename: 文件名 + 时间戳 + 扩展名拼接
//
// 不覆盖：
//   - exportCanvasAsPng/Jpg/Svg：依赖 DOM + html-to-image，由 T-3 顶栏接入后的手工验证保护
//     （项目按 F-16b 决策刻意不引入 RTL/jsdom）

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  laneExportFrame,
  resolveLanePngOptions,
  computeLegendOverlayLayout,
  safeFilename,
  formatExportTimestamp,
  buildExportFilename,
} from './export-image';

test('safeFilename: 替换 Windows/Linux 非法字符', () => {
  assert.equal(safeFilename('foo/bar'), 'foo_bar');
  assert.equal(safeFilename('foo\\bar'), 'foo_bar');
  assert.equal(safeFilename('a:b*c?d"e<f>g|h'), 'a_b_c_d_e_f_g_h');
});

test('safeFilename: 连续非法字符压缩成单下划线', () => {
  assert.equal(safeFilename('foo///bar'), 'foo_bar');
  assert.equal(safeFilename('foo:*?bar'), 'foo_bar');
});

test('safeFilename: 普通中文/英文/数字保留', () => {
  assert.equal(safeFilename('发薪算薪全流程'), '发薪算薪全流程');
  assert.equal(safeFilename('Canvas-2026_v1'), 'Canvas-2026_v1');
});

test('safeFilename: 空字符串 → fallback "canvas"', () => {
  assert.equal(safeFilename(''), 'canvas');
});

test('safeFilename: 长度上限 80（防超长 canvasName 撑爆文件系统）', () => {
  const long = 'a'.repeat(200);
  assert.equal(safeFilename(long).length, 80);
});

test('formatExportTimestamp: 格式 YYYYMMDD-HHmm', () => {
  // 2026-05-14 09:05:42 → 20260514-0905（秒被丢）
  const d = new Date(2026, 4, 14, 9, 5, 42);
  assert.equal(formatExportTimestamp(d), '20260514-0905');
});

test('formatExportTimestamp: 月份/日期/时分 < 10 补 0', () => {
  const d = new Date(2026, 0, 1, 0, 0, 0);
  assert.equal(formatExportTimestamp(d), '20260101-0000');
});

test('formatExportTimestamp: 默认参数 = 当前时间（格式正确即可）', () => {
  const ts = formatExportTimestamp();
  assert.match(ts, /^\d{8}-\d{4}$/);
});

test('buildExportFilename: 拼接 canvasName + 时间戳 + 扩展名', () => {
  const fn = buildExportFilename('测试画布', 'png');
  assert.match(fn, /^测试画布-\d{8}-\d{4}\.png$/);
});

test('buildExportFilename: 支持 png/jpg/svg 三种扩展名', () => {
  assert.match(buildExportFilename('a', 'png'), /\.png$/);
  assert.match(buildExportFilename('a', 'jpg'), /\.jpg$/);
  assert.match(buildExportFilename('a', 'svg'), /\.svg$/);
});

test('buildExportFilename: canvasName 含非法字符被过滤', () => {
  const fn = buildExportFilename('a/b:c*d', 'png');
  assert.match(fn, /^a_b_c_d-\d{8}-\d{4}\.png$/);
});

test('泳道长图按完整边界导出，含负坐标起点与首尾留白', () => {
  const frame = laneExportFrame({ left: -120, top: -90, right: 2280, bottom: 3590 }, 1.5);
  assert.equal(frame.width, 2448);
  assert.equal(frame.height, 3728);
  assert.equal(frame.style.transform, 'translate(144px, 114px) scale(1)');
});

test('超大画布等比缩放，异常范围明确报错', () => {
  const frame = laneExportFrame({ left: 0, top: 0, right: 30000, bottom: 60000 }, 1.5);
  assert.ok(frame.height * 1.5 <= 8192);
  assert.ok(frame.width * frame.height * 2.25 <= 24100000);
  assert.ok(Math.abs(frame.height / frame.width - 2) < 0.01);
  assert.throws(() => laneExportFrame({ left: NaN, top: 0, right: 20, bottom: 20 }, 1.5));
});

test('R1: 长泳道在 zoom=0.2 完全缩进视口时仍走 1:1 laneExportFrame，不退化模糊截屏', () => {
  const screen = { left: 0, top: 0, right: 1280, bottom: 720 };
  const origin = { left: 100, top: 40 };
  // 画布坐标 0..2400 x 0..3200，在 zoom=0.2 下屏幕仅占 480x640，完全位于 1280x720 视口内
  const content = {
    left: origin.left + 0 * 0.2,
    top: origin.top + 0 * 0.2,
    right: origin.left + 2400 * 0.2,
    bottom: origin.top + 3200 * 0.2,
  };
  const opts = resolveLanePngOptions({
    hasLane: true,
    zoom: 0.2,
    origin,
    screen,
    content,
    ratio: 1.5,
  });
  assert.equal(opts.width, 2448);
  assert.equal(opts.height, 3248);
  assert.equal(opts.style?.transform, 'translate(24px, 24px) scale(1)');
});

test('R1: 长泳道在 zoom=0.5 超出视口时走 laneExportFrame', () => {
  const screen = { left: 0, top: 0, right: 1280, bottom: 720 };
  const origin = { left: 40, top: 20 };
  const content = {
    left: 40,
    top: 20,
    right: 40 + 2000 * 0.5,
    bottom: 20 + 2400 * 0.5, // 1220 > 720 超出视口
  };
  const opts = resolveLanePngOptions({
    hasLane: true,
    zoom: 0.5,
    origin,
    screen,
    content,
    ratio: 1.5,
  });
  assert.equal(opts.width, 2048);
  assert.equal(opts.height, 2448);
});

test('R1: 短泳道在 zoom=1 且完全在视口内时走默认快速截图；zoom<1 仍还原 1:1', () => {
  const screen = { left: 0, top: 0, right: 1280, bottom: 720 };
  const origin = { left: 100, top: 100 };
  const atOne = resolveLanePngOptions({
    hasLane: true,
    zoom: 1,
    origin,
    screen,
    content: { left: 100, top: 100, right: 600, bottom: 400 },
    ratio: 1.5,
  });
  assert.deepEqual(atOne, {});

  const zoomedOut = resolveLanePngOptions({
    hasLane: true,
    zoom: 0.8,
    origin,
    screen,
    content: { left: 100, top: 100, right: 500, bottom: 340 },
    ratio: 1.5,
  });
  assert.equal(zoomedOut.width, 548);
  assert.equal(zoomedOut.height, 348);
});

test('R1: 非泳道画布在 zoom=0.2 下不触发 laneExportFrame', () => {
  const opts = resolveLanePngOptions({
    hasLane: false,
    zoom: 0.2,
    origin: { left: 0, top: 0 },
    screen: { left: 0, top: 0, right: 1280, bottom: 720 },
    content: { left: 10, top: 10, right: 200, bottom: 200 },
    ratio: 1.5,
  });
  assert.deepEqual(opts, {});
});

test('3C: buildExportFilename 支持 withLegend 附带「-含图例」后缀且不影响默认文件名', () => {
  const plain = buildExportFilename('业务盘点', 'png');
  const withLegend = buildExportFilename('业务盘点', 'png', { withLegend: true });
  assert.match(plain, /^业务盘点-\d{8}-\d{4}\.png$/);
  assert.match(withLegend, /^业务盘点-含图例-\d{8}-\d{4}\.png$/);
});

test('3C/R4: computeLegendOverlayLayout 在底部独立扩展图例条，不遮挡原画布区域', () => {
  const cases = [
    { w: 1920, h: 1080, ratio: 1.5 },
    { w: 400, h: 260, ratio: 1.5 },
    { w: 3600, h: 4800, ratio: 1.5 },
  ];
  for (const { w, h, ratio } of cases) {
    const layout = computeLegendOverlayLayout(w, h, ratio);
    assert.ok(layout.width > 0 && layout.height > 0);
    assert.ok(layout.footerHeight > layout.height);
    assert.equal(layout.canvasHeight, h + layout.footerHeight);
    assert.ok(layout.canvasWidth >= w);
    assert.ok(layout.x >= 0 && layout.y >= h, `legend y=${layout.y} must be below diagram h=${h}`);
    assert.ok(layout.x + layout.width <= layout.canvasWidth);
    assert.ok(layout.y + layout.height <= layout.canvasHeight);
  }
});
