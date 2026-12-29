import React, { useCallback, useContext, useRef, useState, useMemo, useEffect } from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  EdgeProps,
  useReactFlow,
  useStore,
  type ReactFlowState,
  Position,
} from '@xyflow/react';
import { matchesSystemStatusFilterData } from '../../utils/systemStatus';
import { computeDraggableEdgePath } from '../../utils/edgePath';
import { SystemStatusFilterContext } from '../FlowCanvas/systemStatusFilterContext';
import { EdgeActionsContext, EdgeCrossingContext } from '../FlowCanvas/edgeActionsContext';
import type { FlowNodeData } from '../../types/flow';
import './styles.css';

// 这个组件将替代默认的 Edge
export default function DraggableEdge({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style = {},
  markerEnd,
  markerStart, // 接收 markerStart
  data,
  label,
  labelStyle,
  labelBgStyle,
}: EdgeProps) {
  const { setEdges, getZoom, getEdge } = useReactFlow();
  const [isHovered, setIsHovered] = useState(false);
  const [isSelected, setIsSelected] = useState(false);

  // P3C 取舍 4：派生废弃端点状态。
  // codex 必修 1（二审修正）：getNode() 不是响应式订阅，节点 data 变化时 edge 不一定重渲染。
  // 必须用 useStore 订阅 nodeLookup —— React Flow 内部 store 变化时该 selector 触发 re-render。
  // 选择 boolean 而非 node 对象本身，避免 selector 引用稳定性问题。
  const hasDeprecatedEndpoint = useStore((state: ReactFlowState) => {
    const s = state.nodeLookup.get(source);
    const t = state.nodeLookup.get(target);
    return (
      !!(s?.data as { is_deprecated?: boolean } | undefined)?.is_deprecated
      || !!(t?.data as { is_deprecated?: boolean } | undefined)?.is_deprecated
    );
  });

  const activeStatusFilter = useContext(SystemStatusFilterContext);
  const edgeCrossing = useContext(EdgeCrossingContext);
  const edgeActions = useContext(EdgeActionsContext);
  const isCrossingHighlighted = edgeCrossing.enabled && edgeCrossing.crossingEdgeIds.has(id);

  const isDimmedByStatusFilter = useStore((state: ReactFlowState) => {
    if (!activeStatusFilter) return false;
    const s = state.nodeLookup.get(source);
    const t = state.nodeLookup.get(target);
    const sMatch = matchesSystemStatusFilterData(s?.data as FlowNodeData | undefined, activeStatusFilter);
    const tMatch = matchesSystemStatusFilterData(t?.data as FlowNodeData | undefined, activeStatusFilter);
    return !sMatch && !tMatch;
  });
  // 从 React Flow 获取完整的 edge 对象，确保获取到 labelStyle 和 labelBgStyle
  // React Flow 可能不会自动将 labelStyle 和 labelBgStyle 作为 props 传递
  // 每次渲染时都获取最新的 edge 对象
  const fullEdge = getEdge(id);

  // 检查当前 edge 是否被选中 - 使用 fullEdge 的 selected 属性
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsSelected(fullEdge?.selected || false);
  }, [fullEdge?.selected]);

  // 持久化 offset 与拖拽期间的局部预览 offset（S0 R2/R4：拖拽期间不污染撤销历史，mouseup 原子提交）
  const committedOffset = typeof data?.offset === 'number' && Number.isFinite(data.offset) ? data.offset : 0;
  const [previewOffset, setPreviewOffset] = useState<number | null>(null);
  const effectiveOffset = previewOffset !== null ? previewOffset : committedOffset;

  // 路径计算严格复用公共纯函数 computeDraggableEdgePath（S0 R4 与交叉检测 100% 同源）
  const { edgePath, labelX, labelY } = useMemo(
    () =>
      computeDraggableEdgePath({
        sourceX,
        sourceY,
        targetX,
        targetY,
        sourcePosition,
        targetPosition,
        offset: effectiveOffset,
      }),
    [sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, effectiveOffset],
  );

  // 直接从 fullEdge 读取样式，确保获取最新值
  // 优先使用 props，然后使用 edge 对象中的值
  const currentLabelStyle = labelStyle || fullEdge?.labelStyle;
  const currentLabelBgStyle = labelBgStyle || fullEdge?.labelBgStyle;

  // 计算背景透明度：从 labelBgStyle.fillOpacity 读取
  const bgOpacity =
    typeof currentLabelBgStyle?.fillOpacity === 'number' ? currentLabelBgStyle.fillOpacity : 1; // 默认完全不透明

  // 将十六进制颜色转换为 rgba 格式，应用透明度
  const hexToRgba = (hex: string, opacity: number): string => {
    // 移除 # 号
    const cleanHex = hex.replace('#', '');
    // 解析 RGB 值
    const r = parseInt(cleanHex.substring(0, 2), 16);
    const g = parseInt(cleanHex.substring(2, 4), 16);
    const b = parseInt(cleanHex.substring(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${opacity})`;
  };

  // 获取背景色
  const bgColor = (currentLabelBgStyle?.fill ||
    currentLabelStyle?.background ||
    '#E0E0E0') as string;
  // 将背景色转换为 rgba 格式，应用透明度
  const backgroundColorWithOpacity = bgColor.startsWith('#')
    ? hexToRgba(bgColor, bgOpacity)
    : bgColor; // 如果已经是 rgba 格式，直接使用

  // 读取背景大小
  const bgWidth = currentLabelBgStyle?.width;
  const bgHeight = currentLabelBgStyle?.height;
  // 读取是否为自动模式（如果标记存在且为 true，则为自动模式）
  const widthAuto = currentLabelBgStyle?.widthAuto === true;
  const heightAuto = currentLabelBgStyle?.heightAuto === true;

  // 解析 padding 值，计算可用空间
  const parsePadding = (
    paddingStr: string,
  ): { top: number; right: number; bottom: number; left: number } => {
    // 默认 padding: '6px 12px' (上下 6px, 左右 12px)
    const parts = paddingStr.trim().split(/\s+/);
    if (parts.length === 2) {
      // '6px 12px' -> 上下 6px, 左右 12px
      const vertical = parseFloat(parts[0]) || 6;
      const horizontal = parseFloat(parts[1]) || 12;
      return { top: vertical, right: horizontal, bottom: vertical, left: horizontal };
    } else if (parts.length === 4) {
      // '6px 12px 6px 12px' -> 上 右 下 左
      return {
        top: parseFloat(parts[0]) || 6,
        right: parseFloat(parts[1]) || 12,
        bottom: parseFloat(parts[2]) || 6,
        left: parseFloat(parts[3]) || 12,
      };
    }
    // 默认值
    return { top: 6, right: 12, bottom: 6, left: 12 };
  };

  const paddingStr = (currentLabelStyle?.padding || '6px 12px') as string;
  const padding = parsePadding(paddingStr);

  // 获取原始字体大小
  const originalFontSize =
    typeof currentLabelStyle?.fontSize === 'number'
      ? currentLabelStyle.fontSize
      : typeof currentLabelStyle?.fontSize === 'string'
        ? parseFloat(currentLabelStyle.fontSize) || 9
        : 9;

  // 计算动态字体大小（只有当用户手动设置背景大小时才约束字体大小）
  // 如果是 auto 模式，背景会自动适应字体大小，不需要约束字体
  let calculatedFontSize = originalFontSize;
  const MIN_FONT_SIZE = 6; // 最小字体大小

  // 只有当宽度或高度是手动设置的（非 auto 模式）时，才进行字体大小约束
  const hasManualWidth = bgWidth !== undefined && !widthAuto;
  const hasManualHeight = bgHeight !== undefined && !heightAuto;

  if (hasManualWidth || hasManualHeight) {
    // 计算可用空间（只对手动设置的维度进行约束）
    const availableWidth = hasManualWidth
      ? (typeof bgWidth === 'number' ? bgWidth : parseFloat(String(bgWidth))) -
      padding.left -
      padding.right
      : Infinity;
    const availableHeight = hasManualHeight
      ? (typeof bgHeight === 'number' ? bgHeight : parseFloat(String(bgHeight))) -
      padding.top -
      padding.bottom
      : Infinity;

    // 根据文字长度估算所需宽度（中文字符约等于字体大小的 1.2 倍，英文字符约等于字体大小的 0.6 倍）
    const labelText = typeof label === 'string' ? label : '';
    const chineseCharCount = (labelText.match(/[\u4e00-\u9fa5]/g) || []).length;
    const englishCharCount = labelText.length - chineseCharCount;

    // 估算每个字符的平均宽度（基于原始字体大小）
    const avgCharWidthRatio =
      chineseCharCount > 0
        ? (chineseCharCount * 1.2 + englishCharCount * 0.6) / labelText.length
        : 0.6;

    // 根据宽度计算字体大小（只对手动设置宽度时计算）
    let fontSizeByWidth = originalFontSize;
    if (hasManualWidth && availableWidth !== Infinity && labelText.length > 0) {
      fontSizeByWidth = availableWidth / (labelText.length * avgCharWidthRatio);
    }

    // 根据高度计算字体大小（只对手动设置高度时计算）
    let fontSizeByHeight = originalFontSize;
    if (hasManualHeight && availableHeight !== Infinity) {
      fontSizeByHeight = availableHeight / 1.2;
    }

    // 取两者中的较小值，确保文字能完全显示
    calculatedFontSize = Math.min(fontSizeByWidth, fontSizeByHeight, originalFontSize);

    // 确保不小于最小字体大小
    calculatedFontSize = Math.max(calculatedFontSize, MIN_FONT_SIZE);
  }

  // 计算最终的标签样式
  const labelStyles: React.CSSProperties = {
    color: (currentLabelStyle?.fill || currentLabelStyle?.color || '#000000') as string,
    fontSize: `${calculatedFontSize}px`,
    fontWeight: (() => {
      // 读取字体粗细，如果不是 300、400、600，则映射到最接近的值
      const rawFontWeight =
        typeof currentLabelStyle?.fontWeight === 'number'
          ? currentLabelStyle.fontWeight
          : typeof currentLabelStyle?.fontWeight === 'string'
            ? parseInt(currentLabelStyle.fontWeight) || 300
            : 300;
      // 映射到允许的值：300、400、600
      return rawFontWeight <= 350 ? 300 : rawFontWeight <= 500 ? 400 : 600;
    })(),
    fontFamily: (currentLabelStyle?.fontFamily || '微软雅黑') as string,
    backgroundColor: backgroundColorWithOpacity, // 应用透明度的背景色
    padding: paddingStr,
    borderRadius:
      typeof currentLabelStyle?.borderRadius === 'number'
        ? `${currentLabelStyle.borderRadius}px`
        : typeof currentLabelStyle?.borderRadius === 'string'
          ? currentLabelStyle.borderRadius.includes('px')
            ? currentLabelStyle.borderRadius
            : `${currentLabelStyle.borderRadius}px`
          : '6px',
    // 确保文字不超出背景
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  };

  // 如果设置了背景大小，应用到样式
  // 使用 width 和 height 而不是 minWidth/minHeight，确保设置的值能够生效
  if (bgWidth !== undefined) {
    labelStyles.width = typeof bgWidth === 'number' ? `${bgWidth}px` : bgWidth;
    // 同时设置 box-sizing 为 border-box，确保 width 包含 padding
    labelStyles.boxSizing = 'border-box';
  }
  if (bgHeight !== undefined) {
    labelStyles.height = typeof bgHeight === 'number' ? `${bgHeight}px` : bgHeight;
    // 同时设置 box-sizing 为 border-box，确保 height 包含 padding
    labelStyles.boxSizing = 'border-box';
  }

  // 判断连线的主要方向
  const isHorizontalFlow = sourcePosition === Position.Left || sourcePosition === Position.Right;

  // 事务化拖拽逻辑（S0 R1/R2/R4）：单 rAF 节流预览 + mouseup/卸载清理 + 权限复核 + 原子提交
  const draggingRef = useRef(false);
  const lastPosRef = useRef(0);
  const startOffsetRef = useRef(0);
  const draftOffsetRef = useRef(0);
  const rafIdRef = useRef<number | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  const dataReadOnlyRef = useRef(Boolean((data as { readOnly?: boolean })?.readOnly));
  const edgeActionsRef = useRef(edgeActions);

  const isReadOnlyNow = useCallback(
    () => dataReadOnlyRef.current || (edgeActionsRef.current?.isReadOnly() ?? false),
    [],
  );

  useEffect(() => {
    const nextDataReadOnly = Boolean((data as { readOnly?: boolean })?.readOnly);
    dataReadOnlyRef.current = nextDataReadOnly;
    edgeActionsRef.current = edgeActions;
    // S5 R2：只读权限生效时主动终止在途拖拽事务，防止恢复可写后提交旧草稿
    if (nextDataReadOnly || edgeActions?.isReadOnly()) {
      cleanupDragRef.current?.();
    }
  }, [data, edgeActions]);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
    };
  }, []);

  const onMouseDown = useCallback(
    (evt: React.MouseEvent) => {
      // 1. 始终允许点击选中
      setEdges((edges) =>
        edges.map((e) => ({
          ...e,
          selected: e.id === id,
        })),
      );

      // 只读模式：吞掉拖动 offset 操作（每次实时直查权限，消除 effect 窗口期）
      if (isReadOnlyNow()) {
        evt.stopPropagation();
        return;
      }

      evt.stopPropagation();
      evt.preventDefault();

      // 若残留上一次未结束监听，先清理
      cleanupDragRef.current?.();

      draggingRef.current = true;
      lastPosRef.current = isHorizontalFlow ? evt.clientX : evt.clientY;
      startOffsetRef.current = committedOffset;
      draftOffsetRef.current = committedOffset;

      const handleElement = evt.currentTarget as HTMLElement;
      const originalTransform = handleElement.style.transform;

      const cancelPendingRaf = () => {
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
      };

      const onMouseMove = (moveEvt: MouseEvent) => {
        if (!draggingRef.current) return;
        if (isReadOnlyNow()) {
          // S5 R2：拖动期间权限转为只读，立即终止整个事务并清理草稿与监听
          finishDrag(false);
          return;
        }

        const currentPos = isHorizontalFlow ? moveEvt.clientX : moveEvt.clientY;
        const zoom = getZoom() || 1;
        const diff = (currentPos - lastPosRef.current) / zoom;
        lastPosRef.current = currentPos;
        draftOffsetRef.current = Math.max(-500, Math.min(500, draftOffsetRef.current + diff));

        if (rafIdRef.current === null) {
          rafIdRef.current = requestAnimationFrame(() => {
            rafIdRef.current = null;
            if (!draggingRef.current || isReadOnlyNow()) {
              if (draggingRef.current && isReadOnlyNow()) finishDrag(false);
              return;
            }
            setPreviewOffset(Math.round(draftOffsetRef.current));
          });
        }
      };

      const finishDrag = (shouldCommit: boolean) => {
        if (!draggingRef.current) return;
        draggingRef.current = false;
        cancelPendingRaf();
        if (handleElement) {
          handleElement.style.transform = originalTransform;
        }
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        window.removeEventListener('blur', onWindowBlur);
        cleanupDragRef.current = null;

        const finalOffset = Math.round(draftOffsetRef.current);
        const moved = Math.abs(finalOffset - startOffsetRef.current) > 0.5;
        draftOffsetRef.current = startOffsetRef.current;
        setPreviewOffset(null);

        if (!shouldCommit || !moved || isReadOnlyNow()) {
          return;
        }

        if (edgeActionsRef.current) {
          edgeActionsRef.current.commitEdgeOffset(id, finalOffset);
        } else {
          setEdges((edges) =>
            edges.map((e) => (e.id === id ? { ...e, data: { ...e.data, offset: finalOffset } } : e)),
          );
        }
      };

      const onMouseUp = () => finishDrag(true);
      const onWindowBlur = () => finishDrag(false);

      cleanupDragRef.current = () => finishDrag(false);
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
      window.addEventListener('blur', onWindowBlur);
    },
    [id, setEdges, getZoom, isHorizontalFlow, committedOffset, isReadOnlyNow],
  );

  // 判断箭头方向，用于反转动画
  const hasOnlyStartMarker = markerStart && !markerEnd;

  // 悬停或选中时加粗线条并改变颜色
  // 如果未实现，使用虚线样式
  const edgeStyle = {
    ...style,
    ...(hasOnlyStartMarker ? { animationDirection: 'reverse' as const } : {}),
    strokeWidth: isSelected
      ? ((style.strokeWidth as number) || 1) * 2
      : isHovered
        ? ((style.strokeWidth as number) || 1) * 1.5
        : style.strokeWidth || 1,
    stroke: isSelected ? '#3b82f6' : isHovered ? '#60a5fa' : style.stroke || '#64748b',
    strokeDasharray: style.strokeDasharray,
    transition: 'stroke 0.2s, stroke-width 0.2s, opacity 0.2s',
    // P3C 取舍 4：边连接到/从已废弃节点 → 半透明
    // 选中/hover 时提高可见度（codex 建议项 6）
    ...(hasDeprecatedEndpoint && !isSelected && !isHovered ? { opacity: 0.4 } : {}),
    ...(hasDeprecatedEndpoint && (isSelected || isHovered) ? { opacity: 0.75 } : {}),
  };

  const edgeGroupClassName = [
    hasOnlyStartMarker ? 'edge-reverse-animation' : '',
    isDimmedByStatusFilter ? 'status-filter-edge-dim' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <g
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onMouseDown={onMouseDown}
      className={edgeGroupClassName}
    >
      {/* 实际显示的连线，传入 markerStart 和 markerEnd */}
      <BaseEdge path={edgePath} markerEnd={markerEnd} markerStart={markerStart} style={edgeStyle} />

      {/* S1 R6：交叉线高亮独立无交互叠加图层，不污染 BaseEdge 内联 style，PNG 导出期 display:none 彻底隔离 */}
      {isCrossingHighlighted && (
        <path
          d={edgePath}
          fill="none"
          className="edge-crossing-overlay"
          pointerEvents="none"
          data-crossing-edge-id={id}
        />
      )}

      <EdgeLabelRenderer>
        {/* 连线文字 (如果存在) - 放在拖拽手柄前面，确保文字在上层 */}
        {label && (
          <div
            style={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
              ...labelStyles,
              pointerEvents: 'all',
              zIndex: 20, // 确保标签在拖拽手柄之上
              // P3C codex 二审 minor 修复：EdgeLabelRenderer 是 portal，
              // CSS .edge-has-deprecated-endpoint .edge-label 选择器匹配不到 portal DOM。
              // 改为 inline style 派生 opacity（与边线一致）
              ...(hasDeprecatedEndpoint && !isSelected && !isHovered ? { opacity: 0.45 } : {}),
              ...(hasDeprecatedEndpoint && (isSelected || isHovered) ? { opacity: 0.85 } : {}),
            }}
            className={`nodrag nopan edge-label${isDimmedByStatusFilter ? ' status-filter-edge-dim' : ''}`}
          >
            {label}
          </div>
        )}
      </EdgeLabelRenderer>
    </g>
  );
}
