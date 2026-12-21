import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { convertNodesToStorage } from '../../hooks/convertNodesToStorage.ts';
import { storageNodeToFlowNode, type LoadedStorageNode } from './storageNodeToFlowNode.ts';

const context = { user: null, canvasWritable: false, readOnly: true };
const base: LoadedStorageNode = {
  id: 'sample', name: '测试节点', type: 'process', position: { x: 10, y: 5 },
  size: { width: 120, height: 60 }, style: { backgroundColor: '#fefefe' },
  expandable: false, creator_id: 2, creator_username: 'author',
};

describe('系统现状保存与加载', () => {
  for (const type of ['process', 'decision', 'data', 'subprocess'] as const) {
    for (const systemStatus of ['present', 'absent', 'trace'] as const) {
      it(`${type} 的 ${systemStatus} 在只读加载、保存及清除时不污染原样式`, () => {
        const node = storageNodeToFlowNode({ ...base, type, systemStatus }, context);
        assert.equal(node.data.systemStatus, systemStatus);
        assert.equal(node.data.__canEdit, false);
        const [saved] = convertNodesToStorage([node]);
        assert.equal(saved.systemStatus, systemStatus);
        assert.equal(saved.creator_id, base.creator_id);
        assert.equal(saved.style?.backgroundColor, '#fefefe');
        const next = storageNodeToFlowNode(JSON.parse(JSON.stringify(saved)), context);
        assert.equal(next.data.systemStatus, systemStatus);
        next.data.systemStatus = undefined;
        const [cleared] = convertNodesToStorage([next]);
        assert.equal(Object.hasOwn(cleared, 'systemStatus'), false);
        assert.deepEqual(cleared.style, saved.style);
      });
    }
  }

  it('非业务类型不保存过期的系统现状', () => {
    for (const type of ['terminator', 'text', 'group'] as const) {
      const node = storageNodeToFlowNode({ ...base, type }, context);
      node.data.systemStatus = 'trace';
      assert.equal(Object.hasOwn(convertNodesToStorage([node])[0], 'systemStatus'), false);
    }
  });

  it('历史画布未标注时不产生字段', () => {
    for (const type of ['process', 'terminator', 'text', 'group'] as const) {
      const node = storageNodeToFlowNode({ ...base, type }, context);
      assert.equal(Object.hasOwn(node.data, 'systemStatus'), false);
      assert.equal(Object.hasOwn(convertNodesToStorage([node])[0], 'systemStatus'), false);
    }
  });
});

it('未知或空的旧状态按未标注加载，回存不带非法值', () => {
  for (const invalid of [null, '__proto__', 'unknown']) {
    const node = storageNodeToFlowNode({ ...base, systemStatus: invalid } as LoadedStorageNode, context);
    assert.equal(Object.hasOwn(node.data, 'systemStatus'), false);
    Object.assign(node.data, { systemStatus: invalid });
    assert.equal(Object.hasOwn(convertNodesToStorage([node])[0], 'systemStatus'), false);
  }
});
