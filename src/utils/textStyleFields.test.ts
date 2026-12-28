// S0：pickTextStyleFields 共享透传函数
// 关键语义：按「值 !== undefined」判断（不是真值判断），textColor: "" 必须保留；undefined 不产生键。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pickTextStyleFields } from './textStyleFields.ts';

describe('pickTextStyleFields', () => {
  it('三字段都有值 → 原样返回', () => {
    assert.deepEqual(
      pickTextStyleFields({ textFontFamily: 'kaiti', textFontSize: 32, textColor: '#dc2626', name: 'x' }),
      { textFontFamily: 'kaiti', textFontSize: 32, textColor: '#dc2626' },
    );
  });

  it('textColor 为空字符串（合法值）必须保留，不能被真值判断吞掉', () => {
    const out = pickTextStyleFields({ textColor: '' });
    assert.equal('textColor' in out, true);
    assert.equal(out.textColor, '');
  });

  it('字号 0 / 字体空串这类 falsy 值也按 !== undefined 透传（schema 层另行拒绝非法值，这里不做真值过滤）', () => {
    const out = pickTextStyleFields({ textFontSize: 0, textFontFamily: '' });
    assert.equal(out.textFontSize, 0);
    assert.equal(out.textFontFamily, '');
  });

  it('未设置 / 值为 undefined → 不产生键（不是写 undefined）', () => {
    const out = pickTextStyleFields({ name: 'x', textColor: undefined });
    assert.deepEqual(Object.keys(out), []);
    assert.equal('textColor' in out, false);
  });

  it('只有部分字段 → 只返回有值的', () => {
    assert.deepEqual(pickTextStyleFields({ textFontSize: 18 }), { textFontSize: 18 });
  });

  it('data 为 undefined / null → 空对象', () => {
    assert.deepEqual(pickTextStyleFields(undefined), {});
    assert.deepEqual(pickTextStyleFields(null), {});
  });

  it('null 值按「!== undefined」也算有值（与落库 JSON 语义一致：null 会被 schema 拒绝，不在这里吞）', () => {
    const out = pickTextStyleFields({ textColor: null });
    assert.equal('textColor' in out, true);
  });

  it('3D 新增三字段（textBackgroundColor / textBorderColor / textAlign）同样按 !== undefined 透传', () => {
    const out = pickTextStyleFields({
      textBackgroundColor: '#fffbeb',
      textBorderColor: '#fcd34d',
      textAlign: 'center',
      name: 'ignored',
    });
    assert.deepEqual(out, {
      textBackgroundColor: '#fffbeb',
      textBorderColor: '#fcd34d',
      textAlign: 'center',
    });

    const emptyStr = pickTextStyleFields({ textBackgroundColor: '', textBorderColor: '' });
    assert.equal('textBackgroundColor' in emptyStr, true);
    assert.equal('textBorderColor' in emptyStr, true);

    const cleared = pickTextStyleFields({
      textBackgroundColor: undefined,
      textBorderColor: undefined,
      textAlign: undefined,
    });
    assert.deepEqual(Object.keys(cleared), []);
  });
});
