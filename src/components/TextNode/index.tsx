import { memo, useContext, useMemo, CSSProperties } from 'react';
import {
  Handle,
  NodeProps,
  NodeResizer,
  Position,
  useReactFlow,
  useUpdateNodeInternals,
} from '@xyflow/react';

import { FlowNodeData, TextFontKey } from '../../types/flow';
import { useAuth } from '../../auth/AuthContext';
import { applyTextResize, canResizeText } from './applyTextResize';
import { SystemStatusFilterContext } from '../FlowCanvas/systemStatusFilterContext';
import { CanvasDiffOverlayContext } from '../FlowCanvas/canvasDiffContext';

interface TextNodeProps extends NodeProps {
  style?: CSSProperties;
}

// 字体 key → font-family 字符串
// 与 docs/规划/文本框节点/方案.md §3 对齐
const FONT_FAMILY_MAP: Record<TextFontKey, string> = {
  heiti: "'SimHei', 'Microsoft YaHei', sans-serif",
  yahei: "'Microsoft YaHei', sans-serif",
  kaiti: "'KaiTi', '楷体', serif",
  songti: "'SimSun', '宋体', serif",
  fangsong: "'FangSong', '仿宋', serif",
};

const DEFAULT_FONT: TextFontKey = 'heiti';
const DEFAULT_FONT_SIZE = 24;
const DEFAULT_COLOR = '#000000';

// 兼容用隐藏 Handle（S0 修复批 #3）：
// S0 之前刷新后的文本框按 CustomNode 渲染，带 4 边 8 个 Handle，用户可能已连过线。
// S0 后文本框运行时 type 为 'text'，若没有这组 Handle，React Flow 找不到端点就不渲染这些边
// （看不见、删不掉）。这里用与 CustomNode 普通节点布局同一组 handle id 让旧边能定位，
// 全部 isConnectable={false} + 视觉隐藏，不新增连线能力。
// 不能用 display:none —— React Flow 靠 getBoundingClientRect 测量 handle 位置，display:none 会量成 0。
const HIDDEN_HANDLE_STYLE: CSSProperties = {
  opacity: 0,
  pointerEvents: 'none',
  width: 1,
  height: 1,
  minWidth: 0,
  minHeight: 0,
  border: 'none',
  background: 'transparent',
};

// 与 CustomNode/index.tsx 的 8 个 handle id 一一对应（上/左/右/下，各一个 source、一个 target）
const COMPAT_HANDLES: { id: string; type: 'source' | 'target'; position: Position }[] = [
  { id: 'top-source', type: 'source', position: Position.Top },
  { id: 'top-target', type: 'target', position: Position.Top },
  { id: 'left', type: 'source', position: Position.Left },
  { id: 'left-target', type: 'target', position: Position.Left },
  { id: 'right', type: 'source', position: Position.Right },
  { id: 'right-target', type: 'target', position: Position.Right },
  { id: 'bottom', type: 'source', position: Position.Bottom },
  { id: 'bottom-target', type: 'target', position: Position.Bottom },
];

export const TextNode = memo(({ id, data, selected }: TextNodeProps) => {
  const nodeData = data as unknown as FlowNodeData;
  const { user, readOnly: guest } = useAuth();
  const { setNodes } = useReactFlow();
  const updateNodeInternals = useUpdateNodeInternals();
  const activeStatusFilter = useContext(SystemStatusFilterContext);
  const diffOverlay = useContext(CanvasDiffOverlayContext);
  const diffKind = diffOverlay.get(id);

  const fontFamily = FONT_FAMILY_MAP[nodeData.textFontFamily ?? DEFAULT_FONT];
  const fontSize = nodeData.textFontSize ?? DEFAULT_FONT_SIZE;
  const color = nodeData.textColor ?? DEFAULT_COLOR;
  const bgColor = nodeData.textBackgroundColor || '';
  const borderColor = nodeData.textBorderColor || '';
  const textAlign = nodeData.textAlign ?? 'left';

  const text = nodeData.name || '请输入说明文字';

  const canEdit = canResizeText(nodeData, user, !guest);

  const wrapperStyle = useMemo<CSSProperties>(() => {
    const hasBoxChrome = Boolean(bgColor || borderColor);
    return {
      width: '100%',
      height: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'flex-start',
      padding: hasBoxChrome ? '6px 10px' : '4px 8px',
      boxSizing: 'border-box',
      backgroundColor: bgColor || 'transparent',
      border: borderColor ? `1px solid ${borderColor}` : 'none',
      borderRadius: hasBoxChrome ? '6px' : undefined,
      // 选中时显示虚线轮廓，便于区分纯展示节点已被选中
      outline: selected ? '1px dashed #6366f1' : 'none',
      outlineOffset: 2,
      // 不可编辑时不要暗示可拖动
      cursor: canEdit ? 'move' : 'default',
      userSelect: 'none',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
    };
  }, [selected, canEdit, bgColor, borderColor]);

  const textStyle = useMemo<CSSProperties>(
    () => ({
      fontFamily,
      fontSize: `${fontSize}px`,
      color,
      textAlign,
      lineHeight: 1.4,
      width: '100%',
    }),
    [fontFamily, fontSize, color, textAlign]
  );

  // 写回 style.width/height（保存链路读 style，见 applyTextResize.ts 注释）
  const handleResize = (width: number, height: number) => {
    setNodes((nodes) => applyTextResize(nodes, id, width, height, user, !guest));
    // 通知 React Flow 更新节点内部状态（含兼容 Handle 位置），让连到文本框的边跟随
    updateNodeInternals(id);
  };

  return (
    <>
      {/* 仅选中、画布可写、且当前用户可编辑此节点时显示 resize 控制点；最小尺寸防误操作收成 0 */}
      <NodeResizer
        isVisible={selected && canEdit}
        minWidth={60}
        minHeight={24}
        lineStyle={{ borderColor: '#6366f1' }}
        handleStyle={{ background: '#6366f1', width: 8, height: 8 }}
        maxWidth={10000}
        maxHeight={10000}
        onResize={(_, params) => handleResize(params.width, params.height)}
        onResizeEnd={(_, params) => handleResize(params.width, params.height)}
      />
      {COMPAT_HANDLES.map((h) => (
        <Handle
          key={h.id}
          id={h.id}
          type={h.type}
          position={h.position}
          isConnectable={false}
          style={HIDDEN_HANDLE_STYLE}
        />
      ))}
      <div
        style={{ ...wrapperStyle, position: 'relative' }}
        className={`text-node-wrapper${activeStatusFilter ? ' status-filter-dim' : ''}${diffKind ? ` canvas-diff-node is-${diffKind}` : ''}`}
      >
        <span style={textStyle}>{text}</span>
        {diffKind && (
          <span className={`canvas-diff-badge is-${diffKind}`} data-diff-kind={diffKind}>
            {diffKind === 'added' ? '新增' : '修改'}
          </span>
        )}
      </div>
    </>
  );
});

TextNode.displayName = 'TextNode';
