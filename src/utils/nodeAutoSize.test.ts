import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { estimateNodeHeight } from './nodeAutoSize.ts';

describe('estimateNodeHeight 节点自适应内容高度', () => {
  it('短单行文本返回合理最小舒适高度', () => {
    const h = estimateNodeHeight({ text: '管理员建单', width: 200, fontSize: 14, nodeType: 'process' });
    assert.ok(h >= 48 && h <= 64, `期望 48..64，实得 ${h}`);
  });

  it('多行长中文文本高度显著大于单行，且按显式换行累计', () => {
    const single = estimateNodeHeight({ text: '单行节点', width: 200, fontSize: 14, nodeType: 'process' });
    const multi = estimateNodeHeight({
      text: '管理员建单\n（选类型/系统/对接人，可指定验收人，默认免OA，支持多开发协作）',
      width: 200,
      fontSize: 14,
      nodeType: 'process',
    });
    assert.ok(multi > single + 30, `multi=${multi}, single=${single}`);
  });

  it('菱形 decision 节点因内切宽度更窄，相同文本高度大于普通 process', () => {
    const text = '全员提交过 W-GATE：是否 BMS 新功能？';
    const hProcess = estimateNodeHeight({ text, width: 180, fontSize: 14, nodeType: 'process' });
    const hDecision = estimateNodeHeight({ text, width: 180, fontSize: 14, nodeType: 'decision' });
    assert.ok(hDecision > hProcess, `decision=${hDecision} 应大于 process=${hProcess}`);
  });

  it('超长文本被钳位至不超过 1200px，非正数值安全兜底', () => {
    const huge = estimateNodeHeight({ text: '行\n'.repeat(200), width: 120, fontSize: 24, nodeType: 'text' });
    assert.equal(huge, 1200);
    const safe = estimateNodeHeight({ text: '测试', width: -10, fontSize: 0, nodeType: 'process' });
    assert.ok(safe >= 40 && safe <= 1200);
  });
});
