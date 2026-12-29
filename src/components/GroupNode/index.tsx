import { memo, useState, useCallback, useEffect, useRef, useContext } from 'react';
import { Node, NodeProps, NodeResizer, useReactFlow, Position, Handle, useStore, type ReactFlowState, useUpdateNodeInternals } from '@xyflow/react';
import { GroupNodeData } from '../../types/flow';
import { useAnnotationBadge } from '../NodeDetailPanel/annotationBadgeContext';
import { CanvasDiffOverlayContext } from '../FlowCanvas/canvasDiffContext';
import { getUniqueName } from '../../utils/uniqueName';
import { formatDeprecatedTooltip } from '../../utils/formatDeprecated';
import { formatCreatorName } from '../../auth/formatCreatorName';
import './styles.css';

export const GroupNode = memo(({ id, data, selected }: NodeProps) => {
  const groupData = data as unknown as GroupNodeData;
  const color = groupData.color || '#3b82f6';
  const { setNodes, getNodes } = useReactFlow();
  const updateNodeInternals = useUpdateNodeInternals(); // Add this to update handles if needed, though mainly for size changes

  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(groupData.label || '新分组');
  const [isCollapsed, setIsCollapsed] = useState(!!groupData.collapsed);
  const inputRef = useRef<HTMLInputElement>(null);

  // 同步外部数据变化
  useEffect(() => {
    setEditValue(groupData.label || '新分组');
  }, [groupData.label]);

  // Sync collapsed state from data
  useEffect(() => {
    setIsCollapsed(!!groupData.collapsed);
  }, [groupData.collapsed]);

  // 双击进入编辑模式
  // P3D-2 step 3 codex 二审 Blocker 1：双击改名也要按 __canEdit 拦
  // readOnly 是粗粒度（画布级），__canEdit 是节点级（非 creator 也要拦）
  const handleDoubleClick = useCallback((e: React.MouseEvent) => {
    if ((groupData as unknown as { readOnly?: boolean }).readOnly) return;
    if ((groupData as unknown as { __canEdit?: boolean }).__canEdit === false) return;
    e.stopPropagation();
    setEditValue(groupData.label || '新分组');
    setIsEditing(true);
  }, [groupData]);

  // 编辑模式时自动聚焦
  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  // 提交编辑
  const handleSubmit = useCallback(() => {
    setIsEditing(false);
    if (editValue.trim() && editValue !== groupData.label) {
      // 检查并在必要时生成唯一名称
      const currentNodes = getNodes();

      const existingNames = currentNodes
        .filter((n) => n.id !== id)
        .map((n) => {
          if (n.type === 'group') {
            return (n.data as any).label || (n.data as any).name;
          }
          return (n.data as any).name;
        })
        .filter(Boolean);

      const uniqueName = getUniqueName(editValue.trim(), existingNames);

      if (uniqueName !== editValue.trim()) {
        setEditValue(uniqueName);
      }

      // 触发自定义事件通知父组件更新
      const event = new CustomEvent('groupLabelChange', {
        detail: { id, label: uniqueName }
      });
      window.dispatchEvent(event);
    }
  }, [id, editValue, groupData.label, getNodes]);

  // 键盘事件处理
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSubmit();
    } else if (e.key === 'Escape') {
      setIsEditing(false);
      setEditValue(groupData.label || '新分组');
    }
  }, [handleSubmit, groupData.label]);

  // 处理折叠/展开
  // - readOnly 时禁用（折叠会写 data.collapsed 和子节点 hidden 状态）
  // - P3D-2 step 3 codex 二审必修 3：__canEdit === false 时也禁用（防漏层）
  //   组件本身不知道当前用户，由 BFV 在 data 上派生 __canEdit 提供判定结果
  const handleCollapseToggle = useCallback((e: React.MouseEvent) => {
    const gd = groupData as unknown as { readOnly?: boolean; __canEdit?: boolean };
    if (gd.readOnly || gd.__canEdit === false) {
      // 先 stop 冒泡再 return，避免点击事件冒泡触发外层节点选中等行为
      e.stopPropagation();
      return;
    }
    e.stopPropagation();
    const newCollapsedState = !isCollapsed;
    setIsCollapsed(newCollapsedState);

    // 更新当前节点数据
    setNodes((nodes) => nodes.map((n) => {
      if (n.id === id) {
        const currentData = n.data as unknown as GroupNodeData;
        let newStyle = { ...n.style };
        // 关键修正：必须同时更新 data.collapsed
        let newData: GroupNodeData = {
          ...(n.data as unknown as GroupNodeData),
          collapsed: newCollapsedState
        };

        if (newCollapsedState) {
          // 折叠：保存当前尺寸
          // 优先保存 style 中的尺寸（用户调整过的），其次是 measured（自适应的）
          const currentWidth = n.style?.width ?? n.measured?.width ?? 200;
          const currentHeight = n.style?.height ?? n.measured?.height ?? 150;

          newData = {
            ...newData,
            expandedSize: {
              width: currentWidth,
              height: currentHeight,
            }
          };

          // 设置折叠后尺寸
          // 强制覆盖 width 和 height，并清除可能存在的 min/max 限制
          newStyle = {
            ...newStyle,
            width: 150,
            height: 60,
            minWidth: undefined,
            minHeight: undefined,
          };
        } else {
          // 展开：恢复尺寸
          if (currentData.expandedSize) {
            newStyle = {
              ...newStyle,
              width: currentData.expandedSize.width,
              height: currentData.expandedSize.height,
            };
          } else {
            // 如果没有保存尺寸，则清除固定尺寸，利用 React Flow 的自适应或 minSize
            // 此时必须将 width/height 设置为 undefined，让它回退到自适应
            newStyle = {
              ...newStyle,
              width: undefined,
              height: undefined,
            }
          }
        }

        // 构造一个全新的节点对象，排除 `measured` 和其他可能的内部属性
        // 这模拟了重新加载节点的效果，确保 React Flow 重新计算尺寸
        return {
          id: n.id,
          type: n.type,
          position: n.position,
          data: newData,
          style: newStyle,
          parentId: n.parentId,
          extent: n.extent,
          hidden: n.hidden,
          zIndex: n.zIndex,
          // 显式丢弃 measured, width, height (顶层属性)
        } as Node<GroupNodeData>;
      }
      return n;
    }));

    // 更新子节点可见性
    // 更新子节点可见性
    setNodes((nodes) => {
      // 1. 找到所有属于该分组的子节点
      const childIds = new Set<string>();
      nodes.forEach(n => {
        if (n.parentId === id) {
          childIds.add(n.id);
        }
      });

      return nodes.map((n) => {
        // 如果是子节点，设置 hidden 属性
        if (n.parentId === id) {
          return {
            ...n,
            hidden: newCollapsedState,
          };
        }
        return n;
      });
    });

    // 强制更新节点内部状态
    // 使用 requestAnimationFrame 确保在渲染循环之后执行
    requestAnimationFrame(() => {
      updateNodeInternals(id);

      // 双重保险：再次触发，以防首次更新被 React Flow 的内部批处理吞掉
      setTimeout(() => {
        updateNodeInternals(id);
      }, 50);
    });
  }, [id, isCollapsed, setNodes, updateNodeInternals, groupData]);

  // Handle 样式：与 CustomNode 保持一致
  const sourceHandleStyle = {
    width: 10,
    height: 10,
    background: '#fff',
    border: '2px solid #64748b',
    zIndex: 11,
  };

  const targetHandleStyle = {
    width: 10,
    height: 10,
    background: '#fff',
    border: '2px solid #64748b',
    zIndex: 10,
  };

  // 使用 useStore 实时监听子节点变化，计算最小尺寸
  const minSize = useStore((state: ReactFlowState) => {
    // 优先使用 data 中的 collapsed 状态，因为它是最准确的数据源
    const isNodeCollapsed = (data as unknown as GroupNodeData).collapsed;

    if (isNodeCollapsed) {
      return { minWidth: 150, minHeight: 60 };
    }

    const childNodes = state.nodes.filter((n) => n.parentId === id);

    if (childNodes.length === 0) {
      return { minWidth: 200, minHeight: 80 };
    }

    let maxX = 0;
    let maxY = 0;

    childNodes.forEach((node) => {
      // 优先使用 measured 尺寸
      const nodeWidth = (node.measured?.width) || (node.style?.width as number) || 120;
      const nodeHeight = (node.measured?.height) || (node.style?.height as number) || 60;
      const rightEdge = node.position.x + nodeWidth;
      const bottomEdge = node.position.y + nodeHeight;

      if (rightEdge > maxX) maxX = rightEdge;
      if (bottomEdge > maxY) maxY = bottomEdge;
    });

    const padding = 20; // 增加 padding 以容纳标题栏

    return {
      minWidth: Math.max(maxX + padding, 200),
      minHeight: Math.max(maxY + padding, 80),
    };
  }, (prev: { minWidth: number; minHeight: number }, next: { minWidth: number; minHeight: number }) => prev.minWidth === next.minWidth && prev.minHeight === next.minHeight);

  return (
    <>
      {/* 可调整大小 - 仅在选中、非只读、且当前用户可编辑此节点时可用
          P3D-2 step 3：__canEdit 由 BFV 派生 */}
      <NodeResizer
        minWidth={minSize.minWidth}
        minHeight={minSize.minHeight}
        isVisible={
          selected &&
          !(groupData as unknown as { readOnly?: boolean }).readOnly &&
          (groupData as unknown as { __canEdit?: boolean }).__canEdit !== false
        }
        lineStyle={{
          borderColor: color,
          borderWidth: 2,
        }}
        handleStyle={{
          backgroundColor: color,
          width: 10,
          height: 10,
          borderRadius: 2,
        }}
      />

      {/* 分组容器 */}
      <div
        className={`group-node ${selected ? 'selected' : ''} ${isCollapsed ? 'collapsed' : ''} ${(groupData as unknown as { is_deprecated?: boolean }).is_deprecated ? 'is-deprecated' : ''} ${(groupData as unknown as { __canEdit?: boolean }).__canEdit === false ? 'not-editable' : ''}`}
        title={
          // P3D-2 step 8：分组创建者 hover tooltip（仅 __canEdit=false 显示，与 CustomNode 同款）
          (groupData as unknown as { __canEdit?: boolean }).__canEdit === false
            ? `由 ${formatCreatorName(groupData as unknown as Parameters<typeof formatCreatorName>[0])} 创建`
            : undefined
        }
        style={{
          '--group-color': color,
          '--group-bg-color': groupData.collapsed ? color : `${color}15`,
          ...(groupData.collapsed ? {
            width: '100%',
            height: '100%',
            minWidth: 'unset',
            minHeight: 'unset',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            border: `2px solid ${color}`,
            backgroundColor: color, // 折叠时使用实色背景
            color: '#fff', // 折叠时文字为白色
            borderRadius: 8,
            padding: 0,
          } : {})
        } as React.CSSProperties}
        onDoubleClick={handleDoubleClick}
      >
        {/* Adds Handles for connecting to other nodes */}
        {/* Top Handle */}
        <Handle type="target" position={Position.Top} id="top" style={targetHandleStyle} />
        <Handle type="source" position={Position.Top} id="top-source" style={sourceHandleStyle} />

        {/* Right Handle */}
        <Handle type="source" position={Position.Right} id="right" style={sourceHandleStyle} />
        <Handle type="target" position={Position.Right} id="right-target" style={targetHandleStyle} />

        {/* Bottom Handle */}
        <Handle type="source" position={Position.Bottom} id="bottom" style={sourceHandleStyle} />
        <Handle type="target" position={Position.Bottom} id="bottom-target" style={targetHandleStyle} />

        {/* Left Handle */}
        <Handle type="target" position={Position.Left} id="left" style={targetHandleStyle} />
        <Handle type="source" position={Position.Left} id="left-source" style={sourceHandleStyle} />

        {/* 标题栏 */}
        <div
          className="group-header"
          style={{
            backgroundColor: groupData.collapsed ? 'transparent' : color,
            height: groupData.collapsed ? '100%' : 40, // 确保固定高度
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: groupData.collapsed ? 'center' : 'flex-start',
            padding: groupData.collapsed ? '0' : '0 10px',
            boxSizing: 'border-box',
          }}
        >
          {/* 折叠/展开按钮 */}
          <button
            className="group-collapse-btn"
            onClick={handleCollapseToggle}
            style={{
              marginRight: 8,
              background: 'rgba(255, 255, 255, 0.3)',
              border: 'none',
              borderRadius: 4,
              color: '#fff',
              cursor: 'pointer',
              width: 20,
              height: 20,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 16,
              lineHeight: 1,
              padding: 0,
              flexShrink: 0,
            }}
          >
            {isCollapsed ? '+' : '-'}
          </button>

          <div className="group-label-container" style={{ flexGrow: 1, textAlign: groupData.collapsed ? 'center' : 'left', overflow: 'hidden' }}>
            {isEditing ? (
              <input
                ref={inputRef}
                type="text"
                className="group-label-input"
                style={{
                  color: groupData.collapsed ? '#fff' : 'inherit',
                  textAlign: groupData.collapsed ? 'center' : 'left',
                }}
                value={editValue}
                onChange={(e) => setEditValue(e.target.value)}
                onBlur={handleSubmit}
                onKeyDown={handleKeyDown}
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <span className="group-label" style={{ color: groupData.collapsed ? '#fff' : '#fff', fontWeight: 500 }}>{groupData.label || '新分组'}</span>
            )}
          </div>
        </div>

        {/* 内容区域（子节点会渲染在这里） */}
        {!groupData.collapsed && <div className="group-content" />}

        {/* P3C 废弃角标（独立 z-index，CSS :not 排除让它不跟着变淡） */}
        {(groupData as unknown as { is_deprecated?: boolean }).is_deprecated && (
          <div
            className="deprecated-badge"
            title={formatDeprecatedTooltip(
              groupData as unknown as {
                deprecated_by?: number;
                deprecated_at?: number;
                deprecated_by_username?: string;
              }
            )}
          >
            已废弃
          </div>
        )}

        {/* P3E-3 批注徽章（左上角；与 deprecated-badge 同款独立 z-index） */}
        <GroupAnnotationBadge nodeId={id} />
        <GroupDiffBadge nodeId={id} />
      </div>
    </>
  );
});

function GroupDiffBadge({ nodeId }: { nodeId: string }) {
  const overlay = useContext(CanvasDiffOverlayContext);
  const kind = overlay.get(nodeId);
  if (!kind) return null;
  return (
    <span className={`canvas-diff-badge is-${kind}`} data-diff-kind={kind}>
      {kind === 'added' ? '新增' : '修改'}
    </span>
  );
}

/** GroupNode 批注徽章子组件（计数从 Context 读，避免 useNodesState 锁状态） */
function GroupAnnotationBadge({ nodeId }: { nodeId: string }) {
  const ctx = useAnnotationBadge();
  const count = ctx && ctx.activeSheetId ? ctx.getUnresolvedCount(ctx.activeSheetId, nodeId) : 0;
  if (count <= 0) return null;
  return (
    <div
      className="annotation-badge"
      title={`未解决批注 ${count} 条`}
      onClick={(e) => {
        e.stopPropagation();
        ctx?.onBadgeClick(nodeId);
      }}
    >
      {count > 99 ? '99+' : count}
    </div>
  );
}

GroupNode.displayName = 'GroupNode';
