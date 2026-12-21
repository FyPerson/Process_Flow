import { memo, useState } from 'react';
import { NodeResizer, type Node, type NodeProps } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import './styles.css';

export const LaneNode = memo(function LaneNode({
  id, data, selected,
}: NodeProps<Node<FlowNodeData>>) {
  const [editing, setEditing] = useState(false);
  const editable = data.__canEdit === true && !data.readOnly;
  const name = data.name || '未命名泳道';

  return (
    <>
      {/* NodeResizer 通过 onNodesChange 更新顶层 width/height，和移动一起走画布权限校验。 */}
      <NodeResizer
        isVisible={selected && editable}
        minWidth={120}
        minHeight={72}
        maxWidth={10000}
        maxHeight={10000}
        color="#2563eb"
      />
      <div
        className="lane-node__title"
        title={editable ? `${name} · 拖动标题移动，双击改名` : name}
        onDoubleClick={(event) => {
          event.stopPropagation();
          if (editable) setEditing(true);
        }}
      >
        {editing && editable ? (
          <input
            autoFocus
            className="nodrag nopan nokey"
            aria-label="泳道名称"
            defaultValue={data.name}
            maxLength={200}
            onFocus={(event) => event.currentTarget.select()}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') {
                event.currentTarget.value = data.name;
                event.currentTarget.blur();
              } else if (event.key === 'Enter') {
                event.currentTarget.blur();
              }
            }}
            onBlur={(event) => {
              setEditing(false);
              const label = event.currentTarget.value.trim();
              if (label && label !== data.name && event.currentTarget.value !== data.name) {
                // 与普通节点共用 FlowCanvas → onNodeUpdate 的权限、历史及保存入口。
                window.dispatchEvent(new CustomEvent('nodeLabelChange', { detail: { id, label } }));
              }
            }}
          />
        ) : (
          <span>{name}</span>
        )}
      </div>
    </>
  );
});
