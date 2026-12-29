import { useCallback, useState, useEffect, useLayoutEffect, useRef, memo, useMemo } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  MiniMap,
  Panel,
  Background,
  useNodesState,
  useEdgesState,
  useReactFlow,
  Node,
  Edge,
  BackgroundVariant,
  ConnectionMode,
  MarkerType,
  NodeChange,
  EdgeChange,
  SelectionMode,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';

import { FlowNodeData, NodeUpdateParams, EdgeUpdateParams, MultiCanvasProject, CanvasSheet, SystemStatus } from '../../types/flow';
import type { UserPublic } from '../../auth/api';
import { canEditNodeData, canDeleteNodeData } from '../../auth/canEditNode';
import {
  applyBatchSystemStatus,
  canBatchSetSystemStatus,
  countSystemStatus,
  getBatchSystemStatusEligibleNodes,
  type SystemStatusFilter,
} from '../../utils/systemStatus';
import { SystemStatusFilterContext } from './systemStatusFilterContext';
import { EdgeActionsContext, EdgeCrossingContext } from './edgeActionsContext';
import { CanvasDiffOverlayContext, EMPTY_DIFF_OVERLAY } from './canvasDiffContext';
import { detectEdgeCrossings } from '../../utils/edgeCrossings';
import { diffSheetNodes, type BaselineProject } from '../../utils/canvasDiff';
import { StructuredFlowModal } from './StructuredFlowModal';
import { CanvasDiffModal } from './CanvasDiffModal';
import { InventorySummaryDrawer } from './InventorySummaryDrawer';
import { CustomNode } from '../CustomNode';
import { GroupNode } from '../GroupNode';
import { TextNode } from '../TextNode';
import { canLayoutNodes } from '../../utils/layout';
import { pickNodesForNewGroup } from '../../hooks/groupMembership';
import { LaneNode } from '../LaneNode';
import { renderOrder } from '../../hooks/laneInteractions';
import DraggableEdge from '../DraggableEdge';
import { NodeDetailPanel, SelectedElement, type AnnotationsBundle } from '../NodeDetailPanel';
import { AnnotationBadgeContext } from '../NodeDetailPanel/annotationBadgeContext';
import { useFlowHistory } from '../../hooks/useFlowHistory';
import { useFlowClipboard } from '../../hooks/useFlowClipboard';
import { useAutoSave } from '../../hooks/useAutoSave';
import { useFlowHandlers } from '../../hooks/useFlowHandlers';
import { useFlowOperations } from '../../hooks/useFlowOperations';
import { canAlignNodes, useNodeAlignment } from '../../hooks/useNodeAlignment';
import { AlignmentToolbar } from './AlignmentToolbar';
import { CanvasTabBar } from '../CanvasTabBar';
import './styles.css';

// 自定义节点类型
const nodeTypes = {
  custom: CustomNode,
  group: GroupNode,
  text: TextNode,
  lane: LaneNode,
};

// 自定义边类型
const edgeTypes = {
  draggable: DraggableEdge,
};

interface FlowCanvasProps {
  sheetId?: string;
  nodes: Node<FlowNodeData>[];
  edges: Edge[];
  onNodesChange?: (changes: NodeChange[]) => void;
  onEdgesChange?: (changes: EdgeChange[]) => void;
  onDataChange?: (sheetId: string, nodes: Node<FlowNodeData>[], edges: Edge[]) => void;
  getProjectData?: () => MultiCanvasProject;
  // 多画布标签栏相关
  sheets?: CanvasSheet[];
  activeSheetId?: string;
  onSheetChange?: (sheetId: string) => void;
  onAddSheet?: () => void;
  /** S2：结构化生成追加新页签（提交点复核最新写权限与 20 页上限） */
  onAppendGeneratedSheet?: (sheet: CanvasSheet) => { ok: boolean; error?: string };
  onDeleteSheet?: (sheetId: string) => void;
  onRenameSheet?: (sheetId: string, newName: string) => void;
  onDuplicateSheet?: (sheetId: string) => void;
  /** 只读模式（游客 / 无写权限）—— 禁拖拽/连线/删除/sheet 增删改，但允许平移缩放选中查看 */
  readOnly?: boolean;
  /** P3D-2 step 3：当前登录用户。给 mutation gate（onNodeUpdate / handleGroupChange /
   *  wrappedOnNodesChange）算 canEditNodeData 用 —— 中心防漏层。
   *  null = 游客（与 readOnly=true 协同；按 readOnly 分支兜底）。
   *  P3D-2 step 3 codex 七审 H2：必传 prop（不允许 default null）。
   *  调用方必须显式传 user，避免登录用户被静默当游客而无法编辑自己的节点。
   *  游客场景显式传 null。 */
  user: UserPublic | null;
  /** v1.16.2：当前画布可见性。给 canDeleteNodeData 用——公共画布上普通用户不能删已保存节点。
   *  默认 'private' 向后兼容（本地草稿 / 私有画布走原有删节点行为）。
   *  caller 应该按 canvasMetaState.kind === 'server' ? meta.visibility : 'private' 传。 */
  canvasVisibility?: 'public' | 'private';
  /** v1.16.3：节点删除被前端拦下时调用，caller 通常用此发 Toast 解释"为什么按键无效"。
   *  覆盖节点本身被拦 + 联动 edge remove 被拦两个场景（仅触发一次 toast 不重复）。 */
  onForbiddenRemove?: () => void;
  /** P2I：从 JSON 文件导入为新画布。caller 实现文件选择 + apiImport + URL 跳新 canvasId */
  onImport?: () => void;
  /** P3E-3 批注 bundle（透传给 NodeDetailPanel） */
  annotationsBundle?: AnnotationsBundle | null;
  /** v1.18.5：mount 时回传 fitView 函数给 caller，用于导出图片前框入全部节点。
   *  仅暴露 fitView（最小面），不暴露整个 ReactFlowInstance 以避免 caller 滥用内部 state。 */
  onFitViewReady?: (fitView: () => void) => void;
  /** v1.22.0：批量系统现状标注完成后的轻提示回调（交给上层 Toast） */
  onBatchSystemStatusFeedback?: (info: {
    status: SystemStatus | undefined;
    updatedCount: number;
    skippedCount: number;
    eligibleCount: number;
  }) => void;
}

import { OffscreenIndicators } from './OffscreenIndicators';
import { SystemStatusLegend } from './SystemStatusLegend';
import { CanvasControlBar } from './CanvasControlBar';
import { CanvasQuickSearch } from './CanvasQuickSearch';
import { shouldInterceptQuickSearchShortcut } from './quickSearchUtils';

function getMiniMapNodeColor(node: Node): string {
  if (node.type === 'lane') return 'rgba(15, 127, 141, 0.16)';
  if (node.type === 'group') return 'rgba(100, 116, 139, 0.18)';
  if (node.type === 'text') return '#94a3b8';
  const subType = (node.data as FlowNodeData | undefined)?.type;
  if (subType === 'decision') return '#f59e0b';
  if (subType === 'data') return '#0f7f8d';
  if (subType === 'terminator') return '#15803d';
  return '#3b82f6';
}

// 内部组件：使用 useReactFlow hook (使用 memo 优化性能)
const FlowCanvasContent = memo(function FlowCanvasContent({
  sheetId,
  initialNodes,
  initialEdges,
  // These props are received but not currently used - prefixed with _ to satisfy ESLint
  onDataChange,
  getProjectData: _getProjectData,
  // 多画布标签栏相关
  sheets,
  activeSheetId,
  onSheetChange,
  onAddSheet,
  onAppendGeneratedSheet,
  onDeleteSheet,
  onRenameSheet,
  onDuplicateSheet,
  readOnly = false,
  user,
  canvasVisibility = 'private',
  onForbiddenRemove,
  onImport,
  annotationsBundle,
  onFitViewReady,
  onBatchSystemStatusFeedback,
}: {
  sheetId?: string;
  initialNodes: Node<FlowNodeData>[];
  initialEdges: Edge[];
  onDataChange?: (sheetId: string, nodes: Node<FlowNodeData>[], edges: Edge[]) => void;
  getProjectData?: () => MultiCanvasProject;
  // 多画布标签栏相关
  sheets?: CanvasSheet[];
  activeSheetId?: string;
  onSheetChange?: (sheetId: string) => void;
  onAddSheet?: () => void;
  /** S2：结构化生成追加新页签（提交点复核最新写权限与 20 页上限） */
  onAppendGeneratedSheet?: (sheet: CanvasSheet) => { ok: boolean; error?: string };
  onDeleteSheet?: (sheetId: string) => void;
  onRenameSheet?: (sheetId: string, newName: string) => void;
  onDuplicateSheet?: (sheetId: string) => void;
  readOnly?: boolean;
  user: UserPublic | null;
  canvasVisibility?: 'public' | 'private';
  onForbiddenRemove?: () => void;
  onImport?: () => void;
  /** P3E-3 批注 bundle（由 BFV 接 useAnnotations + 派生）；不传 = 不显示批注 tab/徽章 */
  annotationsBundle?: AnnotationsBundle | null;
  /** v1.18.5：导出图片前框入全部节点用，仅暴露 fitView */
  onFitViewReady?: (fitView: () => void) => void;
  onBatchSystemStatusFeedback?: (info: {
    status: SystemStatus | undefined;
    updatedCount: number;
    skippedCount: number;
    eligibleCount: number;
  }) => void;
}) {
  // 迁移旧的 edge handle ID
  const migratedEdges = initialEdges.map((edge) => {
    let sourceHandle = edge.sourceHandle;
    let targetHandle = edge.targetHandle;

    // 将旧的 "top" handle ID 转换为正确的 ID
    if (sourceHandle === 'top') {
      sourceHandle = 'top-source'; // "top" 作为 source 应该使用 "top-source"
    }
    if (targetHandle === 'top') {
      targetHandle = 'top-target'; // "top" 作为 target 应该使用 "top-target"
    }

    // 批量更新：统一连线标签样式
    const labelBgStyle = edge.labelBgStyle || { fill: '#ffffff' };
    const newLabelBgStyle = {
      ...labelBgStyle,
      fillOpacity: 0.8,
    };

    // 确保 data 中也有对应的值
    const data = edge.data || {};
    const newData = {
      ...data,
    };

    return {
      ...edge,
      sourceHandle,
      targetHandle,
      labelBgStyle: newLabelBgStyle,
      data: newData,
    } as Edge;
  });
  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(migratedEdges);
  // Use shared type
  const [selectedElement, setSelectedElement] = useState<SelectedElement | null>(null);
  const [showPanel, setShowPanel] = useState(false);
  const { fitView, screenToFlowPosition, getNodes, getEdges, deleteElements } = useReactFlow<Node<FlowNodeData>, Edge>();

  // v1.18.5：把 fitView 提到 caller（BFV 顶栏导出图片用，截图前框入全部节点）
  // 仅 emit 一次（mount），fitView 引用在 React Flow 内部稳定
  useEffect(() => {
    if (onFitViewReady) {
      onFitViewReady(() => fitView({ padding: 0.2, duration: 0 }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 使用自定义 Hooks
  const {
    initHistory,
    saveHistory,
    undo: historyUndo,
    redo: historyRedo,
    isUndoRedoRef,
  } = useFlowHistory();

  // 用于节点拖动防抖保存历史的 ref
  const dragHistoryTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isDraggingRef = useRef(false);

  const { copyNodes: clipboardCopyNodes, pasteNodes: clipboardPasteNodes } = useFlowClipboard(nodes, edges, saveHistory);

  // 使用自动保存 Hook（2秒后自动保存）
  // 注意：disableLocalStorage=true，因为多画布模式下保存由 useMultiCanvas 处理
  const { triggerAutoSave, getFlowData } = useAutoSave(
    nodes,
    edges,
    () => isUndoRedoRef.current,
    'saved-flow-data',
    2000,  // 2秒延迟
    true   // 禁用 LocalStorage 保存，由多画布系统处理
  );

  // 使用节点对齐 Hook
  // P3D-2 step 3 codex 六审 high2：传 user/canvasWritable 让 alignNodes 同源调 canEditNodeData
  const { alignNodes } = useNodeAlignment({ nodes, edges, setNodes, saveHistory, user, canvasWritable: !readOnly });

  // 当 nodes/edges 变化时通知父组件（用于多画布数据同步）
  const onDataChangeRef = useRef(onDataChange);
  onDataChangeRef.current = onDataChange;

  // 保存当前组件的 sheetId，确保数据同步到正确的画布
  const currentSheetIdRef = useRef(sheetId);
  currentSheetIdRef.current = sheetId;

  // 数据同步：始终将当前画布的数据同步到父组件
  // 由于 onDataChange 接收 sheetId 参数，数据会保存到正确的画布
  useEffect(() => {
    if (onDataChangeRef.current && currentSheetIdRef.current) {
      onDataChangeRef.current(currentSheetIdRef.current, nodes, edges);
    }
  }, [nodes, edges]);

  // 初始化历史记录（仅在首次加载时）
  const historyInitialized = useRef(false);
  useEffect(() => {
    if (!historyInitialized.current) {
      initHistory(nodes, edges);
      historyInitialized.current = true;
    }
  }, [nodes, edges, initHistory]);

  // 动态更新子节点的 extent（边界限制）
  const nodesExtentKey = nodes
    .map(
      (n) =>
        `${n.id} -${n.measured?.width} -${n.measured?.height} -${n.style?.width} -${n.style?.height} -${n.parentId} `,
    )
    .join(',');

  useEffect(() => {
    if (!nodesExtentKey) return;

    setNodes((currentNodes) => {
      if (!currentNodes.some((n) => n.parentId)) return currentNodes;
      let hasChanges = false;
      const updatedNodes = currentNodes.map((node) => {
        if (!node.parentId) return node;

        const parentNode = currentNodes.find((n) => n.id === node.parentId);

        // 自愈机制：如果父节点不存在，清除 parentId
        if (!parentNode) {
          return { ...node, parentId: undefined, extent: undefined };
        }

        // 如果 extent 已经设置为 'parent'，保持不变
        if (node.extent === 'parent') {
          return node;
        }

        // 辅助函数：安全获取尺寸
        const getSize = (val: any) => {
          if (typeof val === 'number') return val;
          if (typeof val === 'string') return parseFloat(val);
          return undefined;
        };

        // 获取实际尺寸
        // 子节点优先使用 measured (自适应)，父节点优先使用 style (因为可能被 Resize)
        const nodeWidth = getSize(node.measured?.width) || getSize(node.style?.width) || 120;
        const nodeHeight = getSize(node.measured?.height) || getSize(node.style?.height) || 60;
        const parentWidth = getSize(parentNode.style?.width) || getSize(parentNode.measured?.width) || 200;
        const parentHeight = getSize(parentNode.style?.height) || getSize(parentNode.measured?.height) || 150;

        // 计算边界 - 减小 padding 允许节点更靠近边缘
        const padding = 5; // 减小到 5px
        const headerHeight = 40;
        const minX = padding;
        const minY = headerHeight + padding;
        const maxX = Math.max(minX, parentWidth - nodeWidth - padding);
        const maxY = Math.max(minY, parentHeight - nodeHeight - padding);

        const newExtent: [[number, number], [number, number]] = [
          [minX, minY],
          [maxX, maxY]
        ];

        // 检查是否需要更新
        const currentExtent = node.extent;
        const needsUpdate = !currentExtent ||
          !Array.isArray(currentExtent) ||
          currentExtent[0][0] !== newExtent[0][0] ||
          currentExtent[0][1] !== newExtent[0][1] ||
          currentExtent[1][0] !== newExtent[1][0] ||
          currentExtent[1][1] !== newExtent[1][1];

        if (needsUpdate) {
          hasChanges = true;
          return { ...node, extent: newExtent };
        }

        return node;
      });

      return hasChanges ? updatedNodes : currentNodes;
    });
  }, [nodesExtentKey, setNodes]);


  // 渲染层防御：在传递给 ReactFlow 之前，确保数据合法且有序
  // 1. 过滤无效 parentId
  // 2. 排序：父节点必须在子节点前面（React Flow 要求）
  const safeNodes = useMemo(() => {
    const parentIds = new Set(nodes.map(n => n.id));

    // 清洗数据：移除无效的 parentId
    const sanitizedNodes = nodes.map(node => {
      if (node.parentId && !parentIds.has(node.parentId)) {
        return { ...node, parentId: undefined, extent: undefined };
      }
      return node;
    });

    // 加载、粘贴、撤销后保持泳道在分组前、分组在子节点前。
    if (sanitizedNodes.some((n, i) => i > 0 && renderOrder(n) < renderOrder(sanitizedNodes[i - 1]))) {
      return sanitizedNodes.sort((a, b) => renderOrder(a) - renderOrder(b));
    }

    return sanitizedNodes;
  }, [nodes]);

  // Sync selectedElement when nodes or edges change (e.g. resize or data update from other sources)
  // 使用 setTimeout 延迟 setState，避免同步调用导致的级联渲染警告
  useEffect(() => {
    if (!selectedElement) return;

    // 比较当前选中的元素与 store 中的选中状态
    const selectedNode = nodes.find((n) => n.selected);
    const selectedEdge = edges.find((e) => e.selected);

    let newSelectedElement: SelectedElement | null = null;
    if (selectedNode) {
      newSelectedElement = {
        type: 'node',
        data: selectedNode.data,
        node: selectedNode,
      };
    } else if (selectedEdge) {
      newSelectedElement = {
        type: 'edge',
        data: selectedEdge,
      };
    }

    // 只有当选中的元素真正发生变化时才更新状态
    // 如果之前没有选中且现在也没有选中，不更新
    if (!selectedElement && !newSelectedElement) {
      return;
    }

    // 如果类型不同，或者 ID 不同，则更新
    const currentId = selectedElement?.type === 'node' ? selectedElement.node?.id : selectedElement?.data.id;
    const newId = newSelectedElement?.type === 'node' ? newSelectedElement.node?.id : newSelectedElement?.data.id;

    const isDifferentId = currentId !== newId;

    // 深度比较 data 是否变化（可选，但通常 ID 变化就足够了）
    // 这里我们主要关注 ID 和类型的变化
    if (
      isDifferentId ||
      selectedElement?.type !== newSelectedElement?.type ||
      (!selectedElement && newSelectedElement) ||
      (selectedElement && !newSelectedElement)
    ) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSelectedElement(newSelectedElement);
    }
  }, [nodes, edges, selectedElement]);

  // 监听选中节点变化，高亮关联节点（正向）和引用源节点（反向）
  useEffect(() => {
    // 辅助函数：清理高亮类名
    const removeHighlight = (cls: string = '') =>
      cls.replace('related-node-highlight', '').replace('source-node-highlight', '').trim();
    const removeEdgeHighlight = (cls: string = '') =>
      cls.replace('related-edge-highlight', '').replace('source-edge-highlight', '').trim();

    if (selectedElement?.type === 'node') {
      const selectedId = selectedElement.data.id;
      // 1. 正向关联
      const relatedIds = selectedElement.data.relatedNodeIds || [];

      // 2. 反向关联：使用 getNodes() 获取最新节点列表，避免依赖 nodes 导致循环引用
      const currentNodes = getNodes();
      const sourceIds = currentNodes
        .filter(n => n.data.relatedNodeIds?.includes(selectedId))
        .map(n => n.id);

      const hasRelated = relatedIds.length > 0;
      const hasSource = sourceIds.length > 0;

      if (hasRelated || hasSource) {
        // Highlight Nodes
        setNodes((nds) => {
          let hasChanges = false;
          const newNodes = nds.map(node => {
            const isRelated = relatedIds.includes(node.id);
            const isSource = sourceIds.includes(node.id);
            const originalClass = node.className || '';

            // Remove old highlights first to compare cleanly
            let newClass = removeHighlight(originalClass);

            if (isRelated) {
              newClass = `${newClass} related-node-highlight`;
            }
            if (isSource) {
              newClass = `${newClass} source-node-highlight`;
            }
            newClass = newClass.trim();

            if (newClass !== originalClass) {
              hasChanges = true;
              return { ...node, className: newClass };
            }
            return node;
          });
          return hasChanges ? newNodes : nds;
        });

        // Highlight Edges
        setEdges((eds) => {
          let hasChanges = false;
          const newEdges = eds.map(edge => {
            const isConnectedToRelated = (edge.source === selectedId && relatedIds.includes(edge.target)) ||
              (edge.target === selectedId && relatedIds.includes(edge.source));

            const isConnectedToSource = (edge.source === selectedId && sourceIds.includes(edge.target)) ||
              (edge.target === selectedId && sourceIds.includes(edge.source));

            const originalClass = edge.className || '';
            let newClass = removeEdgeHighlight(originalClass);
            let newAnimated = edge.animated;

            // Restore animated default if it was modified (we assume default is true or false? 
            // Actually existing logic assumed we set it to true if highlighted.
            // Let's preserve original animation state if not highlighted? 
            // Standard DraggableEdge isn't animated by default in some configs, but user asked to restore "flowing". 
            // Let's set animated=true if highlighted or restoring.

            if (isConnectedToRelated) {
              newClass = `${newClass} related-edge-highlight`;
              newAnimated = true;
            } else if (isConnectedToSource) {
              newClass = `${newClass} source-edge-highlight`;
              newAnimated = true;
            } else if ((edge.className || '').includes('related-edge-highlight') || (edge.className || '').includes('source-edge-highlight')) {
              // Was highlighted, now removing. Restore animation to true per user request
              newAnimated = true;
            }

            newClass = newClass.trim();

            if (newClass !== originalClass || newAnimated !== edge.animated) {
              hasChanges = true;
              return { ...edge, className: newClass, animated: newAnimated };
            }
            return edge;
          });
          return hasChanges ? newEdges : eds;
        });
      } else {
        // Clear if no relations found
        setNodes((nds) => {
          let hasChanges = false;
          const newNodes = nds.map(node => {
            // Only update if it HAS the class
            if (node.className?.includes('related-node-highlight') || node.className?.includes('source-node-highlight')) {
              hasChanges = true;
              return { ...node, className: removeHighlight(node.className) };
            }
            return node;
          });
          return hasChanges ? newNodes : nds;
        });

        setEdges((eds) => {
          let hasChanges = false;
          const newEdges = eds.map(edge => {
            if (edge.className?.includes('related-edge-highlight') || edge.className?.includes('source-edge-highlight')) {
              hasChanges = true;
              return { ...edge, className: removeEdgeHighlight(edge.className), animated: true };
            }
            return edge;
          });
          return hasChanges ? newEdges : eds;
        });
      }

    } else {
      // 没有任何选中节点，清除所有高亮
      setNodes((nds) => {
        let hasChanges = false;
        const newNodes = nds.map(node => {
          if (node.className?.includes('related-node-highlight') || node.className?.includes('source-node-highlight')) {
            hasChanges = true;
            return { ...node, className: removeHighlight(node.className) };
          }
          return node;
        });
        return hasChanges ? newNodes : nds;
      });

      setEdges((eds) => {
        let hasChanges = false;
        const newEdges = eds.map(edge => {
          if (edge.className?.includes('related-edge-highlight') || edge.className?.includes('source-edge-highlight')) {
            hasChanges = true;
            return { ...edge, className: removeEdgeHighlight(edge.className), animated: true };
          }
          return edge;
        });
        return hasChanges ? newEdges : eds;
      });
    }
  }, [selectedElement, setNodes, setEdges, getNodes]); // Removed 'nodes' dependency

  // 包装 undo/redo 函数以关闭详情面板
  // P3D-2 step 9：传 nodes/user/canvasWritable，让 useFlowHistory 内部按权限合并 snapshot
  // 防御 12-二审 必修 3：撤销/重做整份覆盖会绕过中心 gate
  const undo = useCallback(() => {
    historyUndo(setNodes, setEdges, nodes, edges, user, !readOnly);
    setSelectedElement(null);
    setShowPanel(false);
  }, [historyUndo, setNodes, setEdges, nodes, edges, user, readOnly]);

  const redo = useCallback(() => {
    historyRedo(setNodes, setEdges, nodes, edges, user, !readOnly);
    setSelectedElement(null);
    setShowPanel(false);
  }, [historyRedo, setNodes, setEdges, nodes, edges, user, readOnly]);

  // 包装 copyNodes 以获取选中的节点
  const copyNodes = useCallback(() => {
    const selectedNodes = getNodes().filter((node) => node.selected);
    clipboardCopyNodes(selectedNodes);
  }, [getNodes, clipboardCopyNodes]);

  // 包装 pasteNodes 以传入需要的参数
  const pasteNodes = useCallback(() => {
    clipboardPasteNodes(setNodes, user, !readOnly);
  }, [clipboardPasteNodes, setNodes, user, readOnly]);

  // 使用 useFlowHandlers Hook
  const {
    wrappedOnNodesChange,
    onNodeDragStart,
    onNodeDragStop,
    onSelectionStart,
    onSelectionEnd,
    wrappedOnEdgesChange,
    onNodeClick,
    onEdgeClick,
    closePanel,
    onPaneClick,
    isValidConnection,
    onConnect,
    onNodeUpdate,
    onEdgeUpdate,
    onEdgeDoubleClick,
  } = useFlowHandlers({
    nodes,
    edges,
    setNodes,
    setEdges,
    onNodesChange,
    onEdgesChange,
    selectedElement,
    setSelectedElement,
    showPanel,
    setShowPanel,
    saveHistory,
    triggerAutoSave,
    isUndoRedoRef,
    isDraggingRef,
    dragHistoryTimerRef,
    readOnly,
    user,
    canvasVisibility,
    onForbiddenRemove,
  });

  // 使用 useFlowOperations Hook
  // 注意：onSave/onExport/onImport 阶段 2 P2H 起不再使用（左侧旧按钮已删）
  const {
    onAddNode,
    onAddLane,
    onLayout,
    onCreateGroup,
    onUngroup,
    onRemoveFromGroup,
    onUpdateGroupLabel,
  } = useFlowOperations({
    nodes,
    edges,
    setNodes,
    setEdges,
    screenToFlowPosition,
    saveHistory,
    triggerAutoSave,
    getFlowData,
    fitView,
    user,
    canvasWritable: !readOnly,
  });

  // 监听标签更改事件（分组和普通节点）
  // P3D-2 step 3 codex 二审 Blocker 1：事件层 gate
  // - readOnly = !canvasWritable，作为粗粒度第一层
  // - __canEdit === false 作为节点级第二层（非 creator 也要拦）
  // onUpdateGroupLabel / onNodeUpdate 内部已有兜底 gate，这里早退避免 setNodes 抖动
  useEffect(() => {
    const handleGroupLabelChange = (e: CustomEvent<{ id: string; label: string }>) => {
      if (readOnly) return;
      const target = getNodes().find((n) => n.id === e.detail.id);
      if (!target) return;
      if ((target.data as { __canEdit?: boolean }).__canEdit === false) return;
      onUpdateGroupLabel(e.detail.id, e.detail.label);
    };

    const handleNodeLabelChange = (e: CustomEvent<{ id: string; label: string }>) => {
      if (readOnly) return;
      const target = getNodes().find((n) => n.id === e.detail.id);
      if (!target) return;
      if ((target.data as { __canEdit?: boolean }).__canEdit === false) return;
      onNodeUpdate(e.detail.id, { name: e.detail.label });
    };

    window.addEventListener('groupLabelChange', handleGroupLabelChange as EventListener);
    window.addEventListener('nodeLabelChange', handleNodeLabelChange as EventListener);

    return () => {
      window.removeEventListener('groupLabelChange', handleGroupLabelChange as EventListener);
      window.removeEventListener('nodeLabelChange', handleNodeLabelChange as EventListener);
    };
  }, [readOnly, onUpdateGroupLabel, onNodeUpdate, getNodes]);



  // 适配 NodeDetailPanel 的更新回调
  const handleNodeDetailChange: (id: string, updates: NodeUpdateParams) => void = useCallback(
    (id: string, updates: NodeUpdateParams) => {
      // Direct pass-through of ID and updates to onNodeUpdate which now handles merging atomically
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onNodeUpdate(id, (updates.data || {}) as any, updates.style);
    },
    [onNodeUpdate]
  );

  const handleEdgeDetailChange: (id: string, updates: EdgeUpdateParams) => void = useCallback(
    (id: string, updates: EdgeUpdateParams) => {
      const edge = edges.find((e) => e.id === id);
      if (!edge) return;

      const newEdge = { ...edge, ...updates } as Edge;
      onEdgeUpdate(newEdge);
    },
    [edges, onEdgeUpdate]
  );

  // 分组属性更新回调
  // P3D-2 step 3 codex 二审必修 1：拒绝路径必须在所有 setState 之前（与 onNodeUpdate 同模式）
  // 否则 triggerAutoSave 会被触发，导致空白保存。
  //
  // 标废弃路径不走这里（DeprecateNodeSection 通过 onNodeUpdate 直接改 is_deprecated），
  // 所以这里**不需要** is_deprecated 例外，全程按 canEditNodeData 判定。
  const handleGroupChange = useCallback(
    (id: string, updates: { label?: string; color?: string; relatedNodeIds?: string[] }) => {
      if (readOnly) return;
      // 提前从 React Flow 实例拿当前 nodes（拒绝路径不能进 setNodes）
      const currentNodes = getNodes();
      const targetNode = currentNodes.find((n) => n.id === id && n.type === 'group');
      // target 不存在 → 无效 id，直接早退（避免无意义 setNodes + triggerAutoSave）
      if (!targetNode) return;
      // target 存在但无权 → 默默吞掉，不进 setNodes 也不 triggerAutoSave
      if (!canEditNodeData(
        targetNode.data as unknown as FlowNodeData,
        user,
        !readOnly,
      )) {
        return;
      }
      setNodes((nds) => nds.map((node) => {
        if (node.id === id && node.type === 'group') {
          const newData = { ...node.data };
          if (updates.label !== undefined) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (newData as any).label = updates.label;
          }
          if (updates.color !== undefined) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (newData as any).color = updates.color;
          }
          if (updates.relatedNodeIds !== undefined) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (newData as any).relatedNodeIds = updates.relatedNodeIds;
          }
          return { ...node, data: newData };
        }
        return node;
      }));
      triggerAutoSave();
    },
    [setNodes, triggerAutoSave, readOnly, user, getNodes]
  );

  // 解散分组时关闭面板
  const handleUngroup = useCallback(
    (groupId: string) => {
      onUngroup(groupId);
      setSelectedElement(null);
      setShowPanel(false);
    },
    [onUngroup, setSelectedElement, setShowPanel]
  );

  // 从分组移除节点时更新面板
  const handleRemoveFromGroup = useCallback(
    (nodeId: string) => {
      onRemoveFromGroup(nodeId);
    },
    [onRemoveFromGroup]
  );

  // 删除处理函数
  const handleDelete = useCallback(() => {
    if (readOnly) return; // 只读模式下直接吞 Backspace 等触发的删除
    // 检查是否有选中的元素 - 使用 getter 获取最新状态，避免依赖变化导致重渲染
    const currentNodes = getNodes();
    const currentEdges = getEdges();
    const selectedNodes = currentNodes.filter((n) => n.selected);
    const selectedEdges = currentEdges.filter((e) => e.selected);

    if (selectedNodes.length === 0 && selectedEdges.length === 0) {
      return;
    }

    // P3D-2 step 3+7：节点级权限按"边/节点拆分"处理（06-范围审查必修 6）
    // - 边没有 creator 语义，按 canvasWritable 即可删（已通过 readOnly 早退）
    // - 节点必须 canDeleteNodeData（v1.16.3：比 canEditNodeData 更严，公共画布上仅 admin 能删已保存节点）
    //
    // v1.16.3 修正：原来用 canEditNodeData 让普通用户在公共画布能删自己加的已保存节点 → A 加 F1 + B 加 F2/F3 接 F1，
    // A 删 F1 让 B 节点悬空。改成 canDeleteNodeData 严格化：公共画布上普通用户仅能删 __localNew（保存前）节点。
    // 联动 edge：当节点不能删时，与该节点相连的 edge 也跟着不删（避免"节点保留 / 连线消失"）
    const deletableNodes = selectedNodes.filter((n) =>
      canDeleteNodeData(n.data, user, !readOnly, canvasVisibility),
    );
    const undeletableNodes = selectedNodes.filter((n) =>
      !canDeleteNodeData(n.data, user, !readOnly, canvasVisibility),
    );

    // 联动过滤 edges：与"不可删节点"相连的 edge 不删（A1 决策：节点保留则连线必保留）
    const undeletableNodeIds = new Set(undeletableNodes.map((n) => n.id));
    const deletableEdges = selectedEdges.filter(
      (e) => !undeletableNodeIds.has(e.source) && !undeletableNodeIds.has(e.target),
    );
    const undeletableEdgesCount = selectedEdges.length - deletableEdges.length;

    const reason = canvasVisibility === 'public'
      ? '公共画布上已保存的节点只能由管理员删除。'
      : '只有创建者或管理员可以删除这些节点。';
    const suggestion = undeletableNodes.every(n => n.type === 'custom')
      ? '如不再需要，可在详情面板中标记为已废弃。' : '';
    if (deletableNodes.length === 0 && deletableEdges.length === 0 && undeletableNodes.length > 0) {
      const msg = reason + suggestion;
      alert(msg);
      return;
    }

    // 部分不可删：只删可删的（节点 + 不联动到不可删节点的边），跳过不可删节点
    let confirmMessage: string;
    if (deletableNodes.length > 0 && deletableEdges.length > 0) {
      confirmMessage = `确定要删除选中的 ${deletableNodes.length} 个节点和 ${deletableEdges.length} 条连线吗？`;
    } else if (deletableNodes.length > 0) {
      confirmMessage = `确定要删除选中的 ${deletableNodes.length} 个节点吗？\n注意：删除节点也会删除相连的连线。`;
    } else {
      // 仅边
      confirmMessage = `确定要删除选中的 ${deletableEdges.length} 条连线吗？`;
    }
    if (undeletableNodes.length > 0) {
      confirmMessage += `\n\n${undeletableNodes.length} 个不可删除节点将被跳过。${reason}${suggestion}`;
      if (undeletableEdgesCount > 0) {
        confirmMessage += `\n${undeletableEdgesCount} 条与这些节点相连的连线也将被保留。`;
      }
    }

    if (window.confirm(confirmMessage)) {
      deleteElements({ nodes: deletableNodes, edges: deletableEdges });
      setSelectedElement(null);
      setShowPanel(false);
    }
  }, [getNodes, getEdges, deleteElements, setSelectedElement, setShowPanel, readOnly, user, canvasVisibility]);

  // 键盘快捷键支持
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 所有画布快捷键共用同一入口。在表单、编辑区及 IME 输入中始终交给浏览器。
      const target = e.target;
      if (e.isComposing || e.defaultPrevented ||
          (target instanceof Element && (target.closest('input, textarea, select, .nokey, [role="textbox"]') ||
              (target instanceof HTMLElement && target.isContentEditable)))) {
        return;
      }

      // Ctrl+C 或 Cmd+C (Mac) - 复制
      if ((e.ctrlKey || e.metaKey) && e.key === 'c') {
        e.preventDefault();
        copyNodes();
        return;
      }

      // Ctrl+V 或 Cmd+V (Mac) - 粘贴
      if ((e.ctrlKey || e.metaKey) && e.key === 'v') {
        if (readOnly) { e.preventDefault(); return; }
        e.preventDefault();
        pasteNodes();
        return;
      }

      // Ctrl+Z 或 Cmd+Z (Mac) - 撤销
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        if (readOnly) { e.preventDefault(); return; }
        e.preventDefault();
        undo();
        return;
      }

      // Ctrl+Y 或 Ctrl+Shift+Z 或 Cmd+Shift+Z (Mac) - 重做
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) {
        if (readOnly) { e.preventDefault(); return; }
        e.preventDefault();
        redo();
        return;
      }

      // Ctrl+G 或 Cmd+G (Mac) - 创建分组
      // P3D-2 step 6：所有选中节点必须可编辑才能创建分组（与 onCreateGroup 数据层 gate 同口径）
      // 一审 Low 1：UI 层同源调 canEditNodeData（不依赖 BFV 派生 __canEdit），与 handleDelete 同口径
      // 派生字段只是 fast path，真正可信边界是 canEditNodeData / 数据层 gate
      if ((e.ctrlKey || e.metaKey) && e.key === 'g' && !e.shiftKey) {
        if (readOnly) { e.preventDefault(); return; }
        e.preventDefault();
        const selectedNodes = pickNodesForNewGroup(getNodes());
        if (selectedNodes.length === 0) {
          alert('请先选择至少 1 个节点来创建分组');
          return;
        }
        const hasUneditable = selectedNodes.some(
          (n) => !canEditNodeData(n.data, user, !readOnly),
        );
        if (hasUneditable) {
          alert('选中的节点中包含不可编辑的节点（非作者创建），无法创建分组。\n请只选中你自己创建的节点重试。');
          return;
        }
        onCreateGroup();
        return;
      }

      // Ctrl+Shift+G 或 Cmd+Shift+G (Mac) - 解散分组
      // P3D-2 step 6 + 一审 H2：解散分组 admin-only（与 useFlowOperations.onUngroup 数据层 gate 同口径）
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'G') {
        if (readOnly) { e.preventDefault(); return; }
        e.preventDefault();
        // 如果选中的是分组节点，则解散该分组
        if (selectedElement?.type === 'node' && selectedElement.node?.type === 'group') {
          // 提前 admin-only 检查 + 友好提示
          if (!user || user.role !== 'admin') {
            alert('解散分组仅管理员可操作。\n如需调整分组成员，请使用详情面板的"移出分组"按钮。');
            return;
          }
          // 使用 handleUngroup 确保面板关闭
          handleUngroup(selectedElement.data.id as string);
        }
        return;
      }

      // Ctrl+Shift+D 或 Cmd+Shift+D (Mac) - 复制当前画布
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'D') {
        if (readOnly) { e.preventDefault(); return; }
        e.preventDefault();
        if (onDuplicateSheet && activeSheetId) {
          onDuplicateSheet(activeSheetId);
        }
        return;
      }

      // 输入框已在入口排除。两种删除键共用权限检查与二次确认。
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        if (!readOnly) handleDelete();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [readOnly, undo, redo, copyNodes, pasteNodes, onCreateGroup, handleUngroup, selectedElement, handleDelete, onDuplicateSheet, activeSheetId, getNodes, user]);

  // Determine alignment toolbar visibility (when more than 1 node is selected)
  const showAlignmentToolbar = canAlignNodes(nodes, user, !readOnly);

  // v1.22.0 3A：多选批量系统现状标注（与对齐条共享浮动栏，单次历史、严守权限）
  const batchEligibleNodes = useMemo(
    () => (readOnly ? [] : getBatchSystemStatusEligibleNodes(nodes, user, !readOnly)),
    [nodes, readOnly, user],
  );
  const canBatchStatus = useMemo(
    () => !readOnly && canBatchSetSystemStatus(nodes, user, !readOnly),
    [nodes, readOnly, user],
  );
  const [batchStatusRequest, markBatchStatusRequest] = useState<{ before: Node<FlowNodeData>[] } | null>(null);
  const batchStatusConsumed = useRef(batchStatusRequest);
  useLayoutEffect(() => {
    if (!batchStatusRequest || batchStatusConsumed.current === batchStatusRequest) return;
    batchStatusConsumed.current = batchStatusRequest;
    if (nodes !== batchStatusRequest.before) {
      saveHistory(nodes, edges, 'explicit');
    }
  }, [batchStatusRequest, nodes, edges, saveHistory]);

  const handleBatchSetSystemStatus = useCallback(
    (status: SystemStatus | undefined) => {
      if (readOnly) return;
      const preview = applyBatchSystemStatus(getNodes(), status, user, !readOnly);
      if (preview.updatedCount === 0) {
        if (preview.eligibleCount > 0) {
          onBatchSystemStatusFeedback?.({
            status,
            updatedCount: 0,
            skippedCount: preview.skippedCount,
            eligibleCount: preview.eligibleCount,
          });
        }
        return;
      }
      markBatchStatusRequest({ before: nodes });
      setNodes((current) => applyBatchSystemStatus(current, status, user, !readOnly).nodes);
      onBatchSystemStatusFeedback?.({
        status,
        updatedCount: preview.updatedCount,
        skippedCount: preview.skippedCount,
        eligibleCount: preview.eligibleCount,
      });
    },
    [readOnly, getNodes, user, nodes, setNodes, onBatchSystemStatusFeedback],
  );

  // v1.22.0 3B：按系统现状图例筛选/高亮（纯视图态，经 Context 下发给节点/边组件）
  // R1 根治：不改传给 ReactFlow 的 nodes/edges，彻底避免 useReactFlow().getNodes()/setNodes() 回写污染
  // R8：有效标注归零时同步重置 statusFilter，避免之后重新标注时旧筛选意外恢复
  const [statusFilter, setStatusFilter] = useState<SystemStatusFilter | null>(null);
  const hasStatusAnnotations = useMemo(() => countSystemStatus(nodes) !== null, [nodes]);
  const [prevHasStatusAnnotations, setPrevHasStatusAnnotations] = useState(hasStatusAnnotations);
  if (prevHasStatusAnnotations !== hasStatusAnnotations) {
    setPrevHasStatusAnnotations(hasStatusAnnotations);
    if (!hasStatusAnnotations && statusFilter !== null) {
      setStatusFilter(null);
    }
  }
  const activeStatusFilter = hasStatusAnnotations ? statusFilter : null;

  const canLayout = canLayoutNodes(nodes, user, !readOnly);
  // P2：悬浮左侧 Dock（默认 50px 图标条，点击首项切 164px 展开态；只读态整条不渲染）
  const [isDockExpanded, setIsDockExpanded] = useState(false);
  // v1.23.2：右下角缩略图与系统现状面板支持就地收起/还原，并在 localStorage 记住本机偏好（纯视图态，0 dirty）
  const [showMiniMap, setShowMiniMap] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('bf-ui-show-minimap');
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [showLegend, setShowLegend] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('bf-ui-show-legend');
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const toggleMiniMap = useCallback(() => {
    setShowMiniMap((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('bf-ui-show-minimap', next ? '1' : '0');
      } catch {
        // 忽略受限存储环境错误
      }
      return next;
    });
  }, []);
  const toggleLegend = useCallback(() => {
    setShowLegend((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('bf-ui-show-legend', next ? '1' : '0');
      } catch {
        // 忽略受限存储环境错误
      }
      return next;
    });
  }, []);
  const [showCrossings, setShowCrossings] = useState(false);
  const [structuredModalOpen, setStructuredModalOpen] = useState(false);
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  // S5 R4：只存已应用的基线与目标页签，由单一派生 activeDiff 驱动横幅、徽章与明细，避免两套统计漂移
  const [appliedDiffTarget, setAppliedDiffTarget] = useState<{
    project: BaselineProject;
    sheetId: string;
  } | null>(null);
  const [inventoryOpen, setInventoryOpen] = useState(false);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);

  const activeSheetName = useMemo(
    () => sheets?.find((s) => s.id === (activeSheetId || sheetId))?.name || '当前页签',
    [sheets, activeSheetId, sheetId],
  );
  const activeDiff = useMemo(() => {
    if (!appliedDiffTarget) return null;
    const sheet =
      appliedDiffTarget.project.sheets.find((s) => s.id === appliedDiffTarget.sheetId) ??
      appliedDiffTarget.project.sheets[0];
    if (!sheet) return null;
    return diffSheetNodes(appliedDiffTarget.project.name, sheet, nodes);
  }, [appliedDiffTarget, nodes]);
  const diffOverlayMap = activeDiff?.overlayByNodeId ?? EMPTY_DIFF_OVERLAY;
  const dockRef = useRef<HTMLDivElement | null>(null);
  const canvasAreaRef = useRef<HTMLDivElement | null>(null);

  // S1 R1/R2/R4 + S5 R1：实时只读 ref + 纯净状态更新（历史与自动保存在更新器外原子触发）
  const readOnlyRef = useRef(readOnly);
  useEffect(() => {
    readOnlyRef.current = readOnly;
  }, [readOnly]);

  const commitEdgeOffset = useCallback(
    (edgeId: string, finalOffset: number) => {
      if (readOnlyRef.current) return;
      const clamped = Math.max(-500, Math.min(500, Math.round(finalOffset)));
      const currentEdges = getEdges();
      const target = currentEdges.find((e) => e.id === edgeId);
      if (!target) return;
      const prevOffset = typeof target.data?.offset === 'number' ? Math.round(target.data.offset) : 0;
      if (prevOffset === clamped) return;
      const nextEdges = currentEdges.map((e) =>
        e.id === edgeId ? { ...e, data: { ...e.data, offset: clamped } } : e,
      );
      const currentNodes = getNodes();
      setEdges(nextEdges);
      saveHistory(currentNodes, nextEdges);
      triggerAutoSave(currentNodes, nextEdges);
    },
    [getEdges, getNodes, setEdges, saveHistory, triggerAutoSave],
  );

  const edgeActionsValue = useMemo(
    () => ({
      commitEdgeOffset,
      isReadOnly: () => readOnlyRef.current,
    }),
    [commitEdgeOffset],
  );

  // S1：仅在开启交叉线检查或选中连线时计算交叉边对，避免闲置开销
  const shouldComputeCrossings = showCrossings || selectedElement?.type === 'edge';
  const crossingResult = useMemo(
    () => (shouldComputeCrossings ? detectEdgeCrossings(nodes, edges) : null),
    [shouldComputeCrossings, nodes, edges],
  );

  const edgeCrossingContextValue = useMemo(
    () => ({
      enabled: showCrossings,
      crossingEdgeIds: crossingResult?.crossingEdgeIds ?? new Set<string>(),
    }),
    [showCrossings, crossingResult],
  );

  // S0 R6：添加泳道客户区坐标计算（去掉 closest('.flow-sidebar')! 硬依赖）
  const handleAddLaneClick = useCallback(() => {
    const dockRect = dockRef.current?.getBoundingClientRect();
    if (dockRect && (dockRect.width > 0 || dockRect.height > 0)) {
      onAddLane({ x: dockRect.right + 24, y: dockRect.top + 12 });
      return;
    }
    const areaRect = canvasAreaRef.current?.getBoundingClientRect();
    if (areaRect && (areaRect.width > 0 || areaRect.height > 0)) {
      onAddLane({ x: areaRect.left + 84, y: areaRect.top + 24 });
    }
  }, [onAddLane]);

  // S0 R2：Ctrl+F / Cmd+F 打开画布节点快速搜索（仅读操作，只读与编辑态均可用）
  useEffect(() => {
    const onQuickSearchKeyDown = (e: KeyboardEvent) => {
      const target = e.target;
      const isQuickSearchInput =
        target instanceof Element && target.matches('[data-quick-search="true"]');
      const isInOtherEditableTarget =
        !isQuickSearchInput &&
        target instanceof Element &&
        Boolean(
          target.closest('input, textarea, select, .nokey, [role="textbox"]') ||
            (target instanceof HTMLElement && target.isContentEditable),
        );
      const hasOpenModal = Boolean(document.querySelector('[aria-modal="true"]'));

      if (
        !shouldInterceptQuickSearchShortcut({
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          key: e.key,
          defaultPrevented: e.defaultPrevented,
          isComposing: e.isComposing,
          hasOpenModal,
          isInOtherEditableTarget,
        })
      ) {
        return;
      }

      e.preventDefault();
      if (isQuickSearchInput && target instanceof HTMLInputElement) {
        target.focus();
        target.select();
        return;
      }
      setQuickSearchOpen(true);
      const existing = document.querySelector<HTMLInputElement>('[data-quick-search="true"]');
      if (existing) {
        existing.focus();
        existing.select();
      }
    };
    window.addEventListener('keydown', onQuickSearchKeyDown);
    return () => window.removeEventListener('keydown', onQuickSearchKeyDown);
  }, []);

  // 搜索定位后仅更新 React Flow 选中态（绝不改 data / 绝不触发 dirty）
  const handleQuickSearchSelect = useCallback(
    (nodeId: string) => {
      const targetNode = nodes.find((n) => n.id === nodeId);
      if (!targetNode) return;
      setNodes((prev) =>
        prev.map((n) => (n.selected !== (n.id === nodeId) ? { ...n, selected: n.id === nodeId } : n)),
      );
      if (showPanel) {
        setSelectedElement({
          type: 'node',
          data: targetNode.data as FlowNodeData,
          node: targetNode,
        });
      }
    },
    [nodes, setNodes, showPanel],
  );

  const panelVisible = showPanel && !!selectedElement;

  // P3E-3 一审 high 1：徽章点击下沉到 FlowCanvas 内部实现
  // 显式选中目标节点（setNodes selected） + 打开详情面板（setSelectedElement + setShowPanel）
  // + 通过 annotationsBundle.requestPanelTab 通知 BFV 切到批注 tab
  // 这样无论用户点哪个节点的徽章（已选中 / 未选中 / 在另一个 sheet），都能正确导航到批注
  const onAnnotationBadgeClick = useCallback(
    (nodeId: string) => {
      const targetNode = nodes.find((n) => n.id === nodeId);
      if (!targetNode) return; // 节点不存在 fail-closed
      // 1. 标记 React Flow 选中态（其他节点取消选中）
      setNodes((prev) =>
        prev.map((n) => (n.selected !== (n.id === nodeId) ? { ...n, selected: n.id === nodeId } : n)),
      );
      // 2. 同步 NodeDetailPanel 选中
      setSelectedElement({
        type: 'node',
        data: targetNode.data as FlowNodeData,
        node: targetNode,
      });
      setShowPanel(true);
      // 3. 通知 BFV 切到批注 tab（NodeDetailPanel pendingPanelTab effect 消费时校验 nodeId 匹配）
      annotationsBundle?.requestPanelTab(nodeId, 'annotations');
    },
    [nodes, setNodes, annotationsBundle],
  );

  // 修法：getUnresolvedCount + activeSheetId 也通过 Context 注入（避免 node.data 锁状态）
  // 详见 annotationBadgeContext.ts 注释：FlowCanvas useNodesState(initialNodes) 锁内部 state，
  // 外部 BFV 派生 data.__annotationUnresolvedCount 不会同步进 React Flow 内部
  const getUnresolvedCount = useCallback(
    (sheetId: string, nodeId: string): number => {
      if (!annotationsBundle) return 0;
      // bundle.getAnnotationsForNode 已派生（依赖 annotations.annotationsByNodeKey 响应式）
      const list = annotationsBundle.getAnnotationsForNode(sheetId, nodeId);
      return list.filter((a) => a.status === 'unresolved').length;
    },
    [annotationsBundle],
  );

  const annotationBadgeContextValue = useMemo(
    () => ({
      onBadgeClick: onAnnotationBadgeClick,
      getUnresolvedCount,
      activeSheetId: activeSheetId ?? null,
    }),
    [onAnnotationBadgeClick, getUnresolvedCount, activeSheetId],
  );

  return (
    <AnnotationBadgeContext.Provider value={annotationBadgeContextValue}>
    <SystemStatusFilterContext.Provider value={activeStatusFilter}>
    <EdgeCrossingContext.Provider value={edgeCrossingContextValue}>
    <EdgeActionsContext.Provider value={edgeActionsValue}>
    <CanvasDiffOverlayContext.Provider value={diffOverlayMap}>
    <div className="flow-canvas-container">
      {/* Main Canvas Area */}
      <div className="canvas-area" ref={canvasAreaRef}>
        {/* P2：悬浮左侧工具 Dock —— 只读态整条不渲染；默认 50px 图标条，点击首项展开 164px */}
        {!readOnly && (
          <aside
            ref={dockRef}
            className={`flow-dock ${isDockExpanded ? 'expanded' : 'collapsed'}`}
            aria-label="画布工具栏"
          >
            <div className="dock-header">
              <button
                type="button"
                className="dock-toggle-btn"
                onClick={() => setIsDockExpanded((v) => !v)}
                title={isDockExpanded ? '收起工具栏' : '展开工具栏'}
                aria-label={isDockExpanded ? '收起工具栏' : '展开工具栏'}
                aria-expanded={isDockExpanded}
              >
                <span className="dock-btn-icon" aria-hidden="true">
                  {isDockExpanded ? '◀' : '▶'}
                </span>
                {isDockExpanded && <span className="dock-header-title">工具栏</span>}
              </button>
            </div>

            <div className="dock-body">
              <div className="dock-section">
                {isDockExpanded && <div className="dock-section-title">添加</div>}
                <button
                  type="button"
                  className="dock-btn dock-btn-node"
                  onClick={() => onAddNode('process')}
                  title="添加流程节点"
                  aria-label="流程节点"
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <rect x="3" y="6" width="18" height="12" rx="2" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">流程节点</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn dock-btn-node"
                  onClick={() => onAddNode('decision')}
                  title="添加判断节点"
                  aria-label="判断节点"
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <path d="M12 3L21 12L12 21L3 12L12 3Z" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">判断节点</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn dock-btn-node"
                  onClick={() => onAddNode('data')}
                  title="添加审批节点"
                  aria-label="审批节点"
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <path d="M5 19H19L21 5H7L5 19Z" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">审批节点</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn dock-btn-node"
                  onClick={() => onAddNode('terminator')}
                  title="添加起止节点"
                  aria-label="起止节点"
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <rect x="3" y="6" width="18" height="12" rx="6" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">起止节点</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn dock-btn-node"
                  onClick={() => onAddNode('text')}
                  title="添加文本框（说明文字 / 标题）"
                  aria-label="文本框"
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <path d="M4 7V5h16v2" />
                      <path d="M9 5v14" />
                      <path d="M15 5v14" />
                      <path d="M7 19h10" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">文本框</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn dock-btn-lane"
                  title="添加泳道"
                  aria-label="添加泳道"
                  onClick={handleAddLaneClick}
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="2" y="3" width="20" height="18" rx="2" />
                      <path d="M2 8h20M9 8v13M15 8v13" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">添加泳道</span>}
                </button>
              </div>

              <div className="dock-divider" />

              <div className="dock-section">
                {isDockExpanded && <div className="dock-section-title">编排</div>}
                <button
                  type="button"
                  className="dock-btn dock-btn-group"
                  onClick={onCreateGroup}
                  title="将选中节点创建为分组 (Ctrl+G)"
                  aria-label="创建分组"
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="3" y="4" width="18" height="16" rx="2" strokeDasharray="3 2" />
                      <rect x="7" y="9" width="10" height="6" rx="1" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">创建分组</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn"
                  aria-label="自动布局"
                  disabled={!canLayout}
                  onClick={() => onLayout()}
                  title={
                    canLayout
                      ? '自动布局不考虑泳道，可能改变节点归属'
                      : '需要可编辑的顶层节点和完整编辑权限'
                  }
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="8" y="2" width="8" height="5" rx="1" />
                      <path d="M12 7v5M5 17v-5h14v5" />
                      <rect x="2" y="17" width="6" height="5" rx="1" />
                      <rect x="16" y="17" width="6" height="5" rx="1" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">自动布局</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn"
                  onClick={undo}
                  title="撤销 (Ctrl+Z)"
                  aria-label="撤销"
                >
                  <span className="dock-btn-icon" aria-hidden="true">↶</span>
                  {isDockExpanded && <span className="dock-btn-text">撤销</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn"
                  onClick={redo}
                  title="重做 (Ctrl+Y)"
                  aria-label="重做"
                >
                  <span className="dock-btn-icon" aria-hidden="true">↷</span>
                  {isDockExpanded && <span className="dock-btn-text">重做</span>}
                </button>
                <button
                  type="button"
                  className="dock-btn dock-btn-danger"
                  onClick={handleDelete}
                  title="删除选中元素 (Delete / Backspace)，无删除权限的节点会被跳过"
                  aria-label="删除"
                >
                  <span className="dock-btn-icon" aria-hidden="true">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <path d="M3 6H5H21" strokeLinecap="round" strokeLinejoin="round" />
                      <path d="M8 6V4C8 2.89543 8.89543 2 10 2H14C15.1046 2 16 2.89543 16 4V6M19 6V20C19 21.1046 18.1046 22 17 22H7C5.89543 22 5 21.1046 5 20V6H19Z" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                  {isDockExpanded && <span className="dock-btn-text">删除</span>}
                </button>
              </div>

              {(onImport || onAppendGeneratedSheet) && (
                <>
                  <div className="dock-divider" />
                  <div className="dock-section">
                    {isDockExpanded && <div className="dock-section-title">文件</div>}
                    {onImport && (
                      <button
                        type="button"
                        className="dock-btn dock-btn-import"
                        onClick={onImport}
                        title="从 JSON 文件导入为新画布（创建一份私有副本）"
                        aria-label="导入 JSON"
                      >
                        <span className="dock-btn-icon" aria-hidden="true">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1">
                            <path d="M12 3v12m0 0l-4-4m4 4l4-4" strokeLinecap="round" strokeLinejoin="round" />
                            <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" strokeLinecap="round" />
                          </svg>
                        </span>
                        {isDockExpanded && <span className="dock-btn-text">导入 JSON</span>}
                      </button>
                    )}
                    {onAppendGeneratedSheet && (
                      <button
                        type="button"
                        className="dock-btn"
                        onClick={() => setStructuredModalOpen(true)}
                        title="粘贴结构化 JSON 清单一键生成竖向泳道页签"
                        aria-label="结构化生成"
                        data-testid="dock-structured-generate"
                      >
                        <span className="dock-btn-icon" aria-hidden="true">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <rect x="3" y="4" width="18" height="16" rx="2" />
                            <path d="M9 4v16M15 4v16M3 10h18" />
                          </svg>
                        </span>
                        {isDockExpanded && <span className="dock-btn-text">结构化生成</span>}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          </aside>
        )}

        <AlignmentToolbar
          visible={!readOnly && (showAlignmentToolbar || canBatchStatus)}
          showAlignControls={showAlignmentToolbar}
          onAlign={alignNodes}
          batchStatusCount={canBatchStatus ? batchEligibleNodes.length : 0}
          onBatchSetSystemStatus={handleBatchSetSystemStatus}
        />

        {/* P2：Ctrl+F 节点快速搜索浮窗（位于 viewport 外，不进 PNG） */}
        <CanvasQuickSearch
          open={quickSearchOpen}
          onClose={() => setQuickSearchOpen(false)}
          nodes={safeNodes}
          panelVisible={panelVisible}
          willPanelBeVisibleAfterSelect={showPanel}
          onSelectNode={handleQuickSearchSelect}
        />

        <ReactFlow
          nodes={safeNodes}
          edges={edges}
          onNodesChange={wrappedOnNodesChange}
          onNodeDragStart={onNodeDragStart}
          onNodeDragStop={onNodeDragStop}
          onSelectionDragStart={onNodeDragStop}
          onSelectionStart={onSelectionStart}
          onSelectionEnd={onSelectionEnd}
          onPointerCancel={onSelectionEnd}
          onEdgesChange={wrappedOnEdgesChange}
          onConnect={onConnect}
          isValidConnection={isValidConnection}
          connectionMode={ConnectionMode.Loose}
          onNodeClick={onNodeClick}
          onEdgeClick={onEdgeClick}
          onEdgeDoubleClick={onEdgeDoubleClick}
          onPaneClick={onPaneClick}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={{ padding: 0.3, maxZoom: 1.2 }}
          minZoom={0.2}
          maxZoom={2}
          defaultEdgeOptions={{
            type: 'draggable', // 默认使用可拖拽 Edge
            animated: true,
            style: { stroke: '#64748b', strokeWidth: 1 },
            // 默认箭头指向目标节点（target）
            markerEnd: {
              type: MarkerType.ArrowClosed,
              color: '#64748b',
              width: 16,
              height: 16,
            },
            // 确保不设置 markerStart，避免箭头指向错误的方向
            markerStart: undefined,
          }}
          nodesDraggable={!readOnly}
          nodesConnectable={!readOnly}
          elementsSelectable={true}
          edgesReconnectable={!readOnly}
          selectionOnDrag={false}
          selectionMode={SelectionMode.Partial}
          selectionKeyCode="Shift" // 按住 Shift + 左键框选
          deleteKeyCode={null} // 统一用 handleDelete 处理 Backspace / Delete
          panOnDrag={true} // 平移和缩放只读用户也可用
          zoomOnScroll={true}
          style={{ width: '100%', height: '100%' }}
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={20}
            size={1.2}
            color="#cbd5e1"
            style={{ opacity: 0.9 }}
          />

          <CanvasControlBar
            onOpenSearch={() => setQuickSearchOpen(true)}
            showMiniMap={showMiniMap}
            onToggleMiniMap={toggleMiniMap}
            showCrossings={showCrossings}
            crossingPairCount={crossingResult?.crossingPairCount ?? 0}
            onToggleCrossings={() => setShowCrossings((v) => !v)}
            onOpenInventory={() => setInventoryOpen(true)}
            hasActiveDiff={Boolean(activeDiff)}
            onOpenDiff={() => setDiffModalOpen(true)}
          />

          {activeDiff && (
            <Panel position="top-center" className="canvas-diff-banner" data-testid="canvas-diff-banner">
              <span>
                正在对比基线：<strong>{activeDiff.baselineProjectName}</strong>（新增 {activeDiff.added.length} / 修改{' '}
                {activeDiff.modified.length} / 删除 {activeDiff.removed.length}）
              </span>
              <button
                type="button"
                className="canvas-diff-banner__btn"
                onClick={() => setDiffModalOpen(true)}
              >
                查看明细
              </button>
              <button
                type="button"
                className="canvas-diff-banner__btn is-clear"
                onClick={() => setAppliedDiffTarget(null)}
                data-testid="banner-clear-diff"
              >
                退出对比
              </button>
            </Panel>
          )}

          {/* S0 R4 + v1.23.2：右下角唯一外层堆叠 Panel，支持系统现状卡与缩略图各自就地收起与紧凑胶囊还原 */}
          <Panel
            position="bottom-right"
            className={`canvas-bottom-right-stack${panelVisible ? ' with-detail-panel' : ''}`}
          >
            {showLegend && (
              <SystemStatusLegend
                nodes={nodes}
                panelVisible={panelVisible}
                embedded
                activeFilter={activeStatusFilter}
                onToggleFilter={setStatusFilter}
                onOpenSummary={() => setInventoryOpen(true)}
                onCollapse={toggleLegend}
              />
            )}
            {showMiniMap && (
              <div className="canvas-minimap-wrap" data-testid="canvas-minimap-wrap">
                <button
                  type="button"
                  className="canvas-minimap-collapse-btn"
                  onClick={toggleMiniMap}
                  title="收起缩略图"
                  aria-label="收起缩略图"
                  data-testid="minimap-collapse-btn"
                >
                  −
                </button>
                <MiniMap
                  className="canvas-minimap"
                  pannable
                  zoomable
                  nodeColor={getMiniMapNodeColor}
                  maskColor="rgba(244, 247, 251, 0.72)"
                />
              </div>
            )}
            {((hasStatusAnnotations && !showLegend) || !showMiniMap) && (
              <div className="canvas-bottom-right-pills" data-testid="bottom-right-restore-pills">
                {hasStatusAnnotations && !showLegend && (
                  <button
                    type="button"
                    className={`canvas-br-pill${activeStatusFilter ? ' is-filtered' : ''}`}
                    onClick={toggleLegend}
                    title={activeStatusFilter ? '当前正处于系统现状筛选中，点击展开图例面板' : '展开系统现状面板'}
                    data-testid="legend-expand-pill"
                  >
                    {activeStatusFilter && <span className="canvas-br-pill__dot" aria-hidden="true" />}
                    <span>{activeStatusFilter ? '系统现状 · 筛选中' : '系统现状'}</span>
                    <span className="canvas-br-pill__chev" aria-hidden="true">▸</span>
                  </button>
                )}
                {!showMiniMap && (
                  <button
                    type="button"
                    className="canvas-br-pill"
                    onClick={toggleMiniMap}
                    title="展开缩略图"
                    data-testid="minimap-expand-pill"
                  >
                    <span>缩略图</span>
                    <span className="canvas-br-pill__chev" aria-hidden="true">▸</span>
                  </button>
                )}
              </div>
            )}
          </Panel>
        </ReactFlow>

        {/* 指示器层 - 移到 ReactFlow 外部以避免随画布缩放平移 */}
        <OffscreenIndicators
          nodes={nodes}
          edges={edges}
          selectedNodeId={selectedElement?.type === 'node' ? selectedElement.data.id : null}
        />

        {/* S2 / S3 弹窗与汇总抽屉（Portal 挂 document.body，不进入 PNG 导出） */}
        {onAppendGeneratedSheet && (
          <StructuredFlowModal
            open={structuredModalOpen}
            readOnly={readOnly}
            currentSheetCount={sheets?.length ?? 1}
            onClose={() => setStructuredModalOpen(false)}
            onConfirmAppendSheet={onAppendGeneratedSheet}
          />
        )}
        <CanvasDiffModal
          open={diffModalOpen}
          currentSheetId={activeSheetId || sheetId}
          currentSheetName={activeSheetName}
          currentNodes={nodes}
          activeDiff={activeDiff}
          onClose={() => setDiffModalOpen(false)}
          onApplyDiff={(project, targetSheetId) => setAppliedDiffTarget({ project, sheetId: targetSheetId })}
          onClearDiff={() => setAppliedDiffTarget(null)}
        />
        <InventorySummaryDrawer
          open={inventoryOpen}
          sheetName={activeSheetName}
          nodes={nodes}
          activeFilter={activeStatusFilter}
          onSelectGlobalFilter={setStatusFilter}
          onClose={() => setInventoryOpen(false)}
        />

        {/* 节点详情面板 */}
        <NodeDetailPanel
          selectedElement={selectedElement}
          visible={showPanel}
          onClose={closePanel}
          onNodeChange={handleNodeDetailChange}
          onEdgeChange={handleEdgeDetailChange}
          onGroupChange={handleGroupChange}
          onUngroup={handleUngroup}
          onRemoveFromGroup={handleRemoveFromGroup}
          allNodes={nodes}
          readOnly={readOnly}
          user={user}
          annotationsBundle={annotationsBundle ?? null}
        />
      </div>

      {/* 底部标签栏 - 多画布切换（P1：全宽 38px 正常 flex 底栏 + 右侧统计） */}
      {sheets && sheets.length > 0 && onSheetChange && onAddSheet && onDeleteSheet && onRenameSheet && (
        <CanvasTabBar
          sheets={sheets}
          activeSheetId={activeSheetId || ''}
          onSheetChange={onSheetChange}
          onAddSheet={onAddSheet}
          onDeleteSheet={onDeleteSheet}
          onRenameSheet={onRenameSheet}
          onDuplicateSheet={onDuplicateSheet}
          readOnly={readOnly}
          stats={{
            sheets: sheets.length,
            nodes: nodes.length,
            edges: edges.length,
          }}
        />
      )}
    </div>
    </CanvasDiffOverlayContext.Provider>
    </EdgeActionsContext.Provider>
    </EdgeCrossingContext.Provider>
    </SystemStatusFilterContext.Provider>
    </AnnotationBadgeContext.Provider>
  );
});

// 外部组件：提供 ReactFlowProvider
export function FlowCanvas({
  sheetId,
  nodes: initialNodes,
  edges: initialEdges,
  onDataChange,
  getProjectData,
  sheets,
  activeSheetId,
  onSheetChange,
  onAddSheet,
  onAppendGeneratedSheet,
  onDeleteSheet,
  onRenameSheet,
  onDuplicateSheet,
  readOnly = false,
  user,
  canvasVisibility,
  onForbiddenRemove,
  onImport,
  annotationsBundle,
  onFitViewReady,
  onBatchSystemStatusFeedback,
}: FlowCanvasProps) {
  // 使用 sheetId 作为 key 确保 ReactFlowProvider 和 FlowCanvasContent 都重新挂载
  return (
    <ReactFlowProvider key={sheetId}>
      <FlowCanvasContent
        sheetId={sheetId}
        initialNodes={initialNodes}
        initialEdges={initialEdges}
        onDataChange={onDataChange}
        getProjectData={getProjectData}
        sheets={sheets}
        activeSheetId={activeSheetId}
        onSheetChange={onSheetChange}
        onAddSheet={onAddSheet}
        onAppendGeneratedSheet={onAppendGeneratedSheet}
        onDeleteSheet={onDeleteSheet}
        onRenameSheet={onRenameSheet}
        onDuplicateSheet={onDuplicateSheet}
        readOnly={readOnly}
        user={user}
        canvasVisibility={canvasVisibility}
        onForbiddenRemove={onForbiddenRemove}
        onImport={onImport}
        annotationsBundle={annotationsBundle}
        onFitViewReady={onFitViewReady}
        onBatchSystemStatusFeedback={onBatchSystemStatusFeedback}
      />
    </ReactFlowProvider>
  );
}
