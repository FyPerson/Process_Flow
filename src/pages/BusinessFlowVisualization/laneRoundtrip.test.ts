import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { UserPublic } from '../../auth/api.ts';
import { storageNodeToFlowNode, type LoadedStorageNode } from './storageNodeToFlowNode.ts';
import { ownerlessServerLanes } from '../../hooks/laneRuntime.ts';
import { convertNodesToStorage } from '../../hooks/convertNodesToStorage.ts';

const author = { id: 2, username: 'owner', role: 'user' } as UserPublic;
const other = { ...author, id: 3 };
const saved: LoadedStorageNode = {
  id: 'n_lane', type: 'lane', name: '测试泳道',
  size: { width: 320.5, height: 680 }, position: { x: -120, y: 30 },
  expandable: false, hidden: true, creator_id: 2, creator_username: 'owner',
  style: { background: '#ecfdf5' }, is_deprecated: false,
  textColor: '', textFontFamily: 'kaiti', textFontSize: 18,
};

describe('泳道存取契约', () => {
  for (const [user, writable, editable] of [
    [author, true, true], [other, true, false], [author, false, false], [null, false, false],
  ] as const) {
    it(`加载及切回页签 user=${user?.id} writable=${writable}`, () => {
      let source = saved;
      for (let i = 0; i < 2; i++) {
        const n = storageNodeToFlowNode(source, { user, canvasWritable: writable, readOnly: !writable });
        assert.equal(n.type, 'lane');
        assert.equal(n.data.type, 'lane');
        assert.equal(n.data.creator_id, 2);
        assert.equal(n.data.__localNew, false);
        assert.equal(n.data.__canEdit, editable);
        assert.equal(n.data.readOnly, !writable);
        assert.equal(n.draggable, editable);
        assert.equal(n.connectable, false);
        assert.equal(n.dragHandle, '.lane-node__title');
        assert.equal(n.zIndex, -2000);
        assert.equal(n.hidden, true);
        n.measured = { width: 320, height: 680 };
        n.style = { ...n.style, pointerEvents: 'none', zIndex: -2000 };
        source = JSON.parse(JSON.stringify(convertNodesToStorage([n])[0]));
        assert.deepEqual(source, saved);
      }
    });
  }

  it('尺寸写回，原图未配置底色时不写入默认值，运行时属性与不兼容字段不入库', () => {
    const input = { ...saved, style: undefined };
    const n = storageNodeToFlowNode(input, { user: author, canvasWritable: true, readOnly: false });
    n.width = 540;
    n.height = 800;
    n.data.systemStatus = 'trace';
    n.parentId = 'g_not_allowed';
    const [out] = convertNodesToStorage([n]);
    assert.deepEqual(out.size, { width: 540, height: 800 });
    for (const key of ['style', 'parentId', 'systemStatus', 'zIndex', 'dragHandle', '__canEdit']) {
      assert.equal(Object.hasOwn(out, key), false);
    }
  });
});

it('外部样式、描述及其它可选属性只随原图往返，不干扰运行时或编辑', () => {
  for (const style of [{}, { background: 'url(invalid)', zIndex: 888, width: 999, pointerEvents: 'all' }]) {
    const input = { ...saved, style, description: '备注', color: '#fff', relatedNodeIds: ['n2'] } as LoadedStorageNode;
    const n = storageNodeToFlowNode(input, { user: author, canvasWritable: true, readOnly: false });
    assert.deepEqual(n.style, {});
    assert.equal(n.zIndex, -2000);
    assert.equal(n.data.description, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(convertNodesToStorage([n])[0])), input);
    n.style = { background: '#123456' };
    assert.deepEqual(convertNodesToStorage([n])[0].style, { ...style, background: '#123456' });
  }
});

it('未持久化的本地泳道切页后仍可编辑，不凭空增加作者', () => {
  const input = { ...saved, creator_id: undefined, creator_username: undefined };
  const n = storageNodeToFlowNode(input, { user: author, canvasWritable: true, readOnly: false });
  assert.equal(n.data.__localNew, true);
  assert.equal(n.data.__canEdit, true);
  assert.equal(n.draggable, true);
  const [out] = JSON.parse(JSON.stringify(convertNodesToStorage([n])));
  assert.equal(Object.hasOwn(out, 'creator_id'), false);
});

it('服务端无作者的泳道不能被误认成当前用户刚刚新建', () => {
  const missing = { ...saved, creator_id: undefined, creator_username: undefined };
  const missingOwners = ownerlessServerLanes({
    sheets: [{ id: 'one', nodes: [missing] }, { id: 'two', nodes: [saved] }],
  });
  assert.deepEqual([...missingOwners], ['one/n_lane']);
  const n = storageNodeToFlowNode(missing, {
    user: other, canvasWritable: true, readOnly: false, serverOwnerMissing: missingOwners.has('one/' + missing.id),
  });
  assert.equal(n.data.__localNew, false);
  assert.equal(n.data.__canEdit, false);
  assert.equal(n.draggable, false);
});

it('本地新建的泳道在只读画布上或未登录时也禁止修改', () => {
  for (const ctx of [
    { user: author, canvasWritable: false, readOnly: true },
    { user: null, canvasWritable: true, readOnly: false },
  ]) {
    const node = storageNodeToFlowNode({ ...saved, creator_id: undefined }, ctx);
    assert.equal(node.data.__localNew, true);
    assert.equal(node.data.__canEdit, false);
    assert.equal(node.draggable, false);
  }
});

it('非作者切换页签再返回，泳道和文本框都保持原作者与只读权限', () => {
  const empty = { ...saved };
  delete empty.textColor;
  delete empty.textFontFamily;
  delete empty.textFontSize;
  let rows: LoadedStorageNode[] = [empty, { ...saved, type: 'text', id: 'n_note', hidden: false }];
  for (let round = 0; round < 2; round++) {
    const loaded = rows.map(n => storageNodeToFlowNode(n, { user: other, canvasWritable: true, readOnly: false }));
    for (const node of loaded) {
      assert.equal(node.data.creator_id, author.id);
      assert.equal(node.data.__localNew, false);
      assert.equal(node.data.__canEdit, false);
      assert.equal(node.draggable, false);
    }
    const output = convertNodesToStorage(loaded);
    for (const key of ['textFontFamily', 'textFontSize', 'textColor']) {
      assert.equal(Object.hasOwn(output[0], key), false);
    }
    assert.equal(output[1].textFontSize, 18);
    rows = JSON.parse(JSON.stringify(output));
  }
});
