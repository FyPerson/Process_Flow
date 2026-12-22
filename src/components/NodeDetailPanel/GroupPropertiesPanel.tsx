import { memo, useState, useEffect, useCallback } from 'react';
import { Node } from '@xyflow/react';
import { FlowNodeData, GroupNodeData } from '../../types/flow';
import { BufferedInput } from '../common/BufferedInput';
import { Card, Chip } from '../ui';
import { NodeSelector } from './NodeSelector';
import { COLOR_PRESETS } from './nodeColorPresets';

export interface GroupUpdateParams {
  label?: string;
  color?: string;
  relatedNodeIds?: string[];
}

interface GroupPropertiesPanelProps {
  groupData: GroupNodeData;
  groupNode: Node<FlowNodeData>;
  childNodes: Node<FlowNodeData>[];
  onGroupChange: (id: string, updates: GroupUpdateParams) => void;
  onUngroup: (groupId: string) => void;
  onRemoveFromGroup: (nodeId: string) => void;
  allNodes?: Node<FlowNodeData>[];
  canEdit: boolean;
  isAdmin: boolean;
}

export const GroupPropertiesPanel = memo(function GroupPropertiesPanel({
  groupData,
  childNodes,
  onGroupChange,
  onUngroup,
  onRemoveFromGroup,
  allNodes = [],
  canEdit,
  isAdmin,
}: GroupPropertiesPanelProps) {
  const [groupLabel, setGroupLabel] = useState(groupData.label || '新分组');
  const [groupColor, setGroupColor] = useState(groupData.color || '#3b82f6');
  const [relatedNodeIds, setRelatedNodeIds] = useState<string[]>([]);

  useEffect(() => {
    setGroupLabel(groupData.label || '新分组');
    setGroupColor(groupData.color || '#3b82f6');
    setRelatedNodeIds(groupData.relatedNodeIds || []);
  }, [groupData]);

  const handleLabelCommit = useCallback(
    (value: string) => {
      setGroupLabel(value);
      onGroupChange(groupData.id, { label: value });
    },
    [groupData.id, onGroupChange],
  );

  const handleColorChange = useCallback(
    (color: string) => {
      setGroupColor(color);
      onGroupChange(groupData.id, { color });
    },
    [groupData.id, onGroupChange],
  );

  const handleUngroup = useCallback(() => {
    if (window.confirm('确定要解散此分组吗？子节点将变为独立节点。')) {
      onUngroup(groupData.id);
    }
  }, [groupData.id, onUngroup]);

  const handleRemoveNode = useCallback(
    (nodeId: string, nodeName: string) => {
      if (window.confirm(`确定要将"${nodeName}"从分组中移除吗？`)) {
        onRemoveFromGroup(nodeId);
      }
    },
    [onRemoveFromGroup],
  );

  const handleAddRelatedNode = useCallback(
    (targetId: string) => {
      if (!canEdit) return;
      if (!relatedNodeIds.includes(targetId)) {
        const newIds = [...relatedNodeIds, targetId];
        setRelatedNodeIds(newIds);
        onGroupChange(groupData.id, { relatedNodeIds: newIds });
      }
    },
    [canEdit, relatedNodeIds, groupData.id, onGroupChange],
  );

  const handleRemoveRelatedNode = useCallback(
    (targetId: string) => {
      if (!canEdit) return;
      const newIds = relatedNodeIds.filter((id) => id !== targetId);
      setRelatedNodeIds(newIds);
      onGroupChange(groupData.id, { relatedNodeIds: newIds });
    },
    [canEdit, relatedNodeIds, groupData.id, onGroupChange],
  );

  return (
    <fieldset disabled={!canEdit} className="panel-fieldset">
      <Card title="基本信息" extra={<Chip tone="accent">{childNodes.length} 个子节点</Chip>}>
        <div className="info-item">
          <span className="info-label">分组名称</span>
          <BufferedInput
            type="text"
            className="info-input"
            value={groupLabel}
            onCommit={handleLabelCommit}
            placeholder="分组名称"
          />
        </div>
      </Card>

      <Card title="主题颜色">
        <div className="panel-form-stack">
          {/* 紫色三分类：保留 COLOR_PRESETS 中的用户数据紫色预设 #8b5cf6 */}
          <div className="group-color-grid">
            {COLOR_PRESETS.map((preset) => (
              <button
                key={preset.value}
                type="button"
                className={`group-color-swatch ${groupColor === preset.value ? 'active' : ''}`}
                style={{ backgroundColor: preset.value }}
                title={preset.label}
                aria-label={preset.label}
                onClick={() => handleColorChange(preset.value)}
              />
            ))}
          </div>
          <div className="info-item">
            <span className="info-label">自定义颜色</span>
            <input
              type="color"
              value={groupColor}
              onChange={(e) => handleColorChange(e.target.value)}
              style={{ width: '100%', height: 30 }}
            />
          </div>
        </div>
      </Card>

      <Card title="关联节点">
        <div className="related-nodes-container">
          {relatedNodeIds.length > 0 && (
            <div className="related-list">
              {relatedNodeIds.map((id) => {
                const node = allNodes.find((n) => n.id === id);
                return (
                  <div key={id} className="related-tag">
                    <span
                      className="related-tag-text"
                      title={String(node?.data?.label || node?.data?.name || id)}
                    >
                      {node?.type === 'group' && '📁 '}
                      {String(node?.data?.label || node?.data?.name || id)}
                    </span>
                    <button
                      type="button"
                      className="related-tag-remove"
                      onClick={() => handleRemoveRelatedNode(id)}
                      title="移除关联"
                      aria-label="移除关联"
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <NodeSelector
            currentNodeId={groupData.id}
            allNodes={allNodes}
            onSelect={handleAddRelatedNode}
            excludeIds={relatedNodeIds}
          />
        </div>
      </Card>

      {childNodes.length > 0 && (
        <Card title="子节点列表" extra={<Chip>{childNodes.length}</Chip>}>
          <div className="child-nodes-list">
            {childNodes.map((node) => (
              <div key={node.id} className="child-node-item">
                <span className="child-node-name">{node.data.name || '未命名节点'}</span>
                <button
                  type="button"
                  className="panel-mini-btn"
                  onClick={() => handleRemoveNode(node.id, node.data.name || '未命名节点')}
                  title="从分组中移除"
                >
                  移除
                </button>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card title="分组操作">
        {/* P3D-2 step 4：解散分组 admin-only（与 useFlowOperations onUngroup 门禁同口径） */}
        <button
          type="button"
          className="panel-danger-btn"
          onClick={handleUngroup}
          disabled={!isAdmin}
          title={isAdmin ? undefined : '仅管理员可解散分组（普通用户可对子节点单独操作）'}
        >
          解散分组{!isAdmin && '（仅管理员）'}
        </button>
      </Card>
    </fieldset>
  );
});
