import { useEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow, type Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import {
  computeAbsoluteNodeCenter,
  computeCompensatedCenter,
  filterCanvasNodes,
} from './quickSearchUtils';

const MAX_VISIBLE_RESULTS = 40;

interface CanvasQuickSearchProps {
  open: boolean;
  onClose: () => void;
  nodes: Node<FlowNodeData>[];
  /** 当前右侧详情面板是否已显示（控制搜索浮窗避让定位，P1+P2 外审 R2） */
  panelVisible: boolean;
  /** 选中目标节点后右侧详情面板是否将显示（控制 setCenter 视觉居中补偿，P1+P2 外审 R1） */
  willPanelBeVisibleAfterSelect: boolean;
  onSelectNode: (nodeId: string) => void;
}

function readDetailPanelWidth(): number {
  if (typeof document === 'undefined') return 480;
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue('--detail-panel-width')
    .trim();
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 480;
}

export function CanvasQuickSearch({
  open,
  onClose,
  nodes,
  panelVisible,
  willPanelBeVisibleAfterSelect,
  onSelectNode,
}: CanvasQuickSearchProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const isComposingRef = useRef(false);
  const { setCenter, getZoom } = useReactFlow<Node<FlowNodeData>>();

  // R7：关闭态直接返回空数组，避免拖拽更新 nodes 时全量构建检索结果
  const results = useMemo(
    () => (open ? filterCanvasNodes(nodes, query) : []),
    [open, nodes, query],
  );

  // R3：统一渲染、键盘导航与回车定位使用的可见集合，避免超 40 条选中未渲染项
  const visibleResults = useMemo(
    () => results.slice(0, MAX_VISIBLE_RESULTS),
    [results],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  // R3：结果数减少时防止 activeIndex 越界
  useEffect(() => {
    if (visibleResults.length === 0) {
      if (activeIndex !== 0) setActiveIndex(0);
    } else if (activeIndex >= visibleResults.length) {
      setActiveIndex(visibleResults.length - 1);
    }
  }, [visibleResults.length, activeIndex]);

  // R3：键盘导航时保持高亮项滚动在列表可视区
  useEffect(() => {
    if (!open || visibleResults.length === 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex, visibleResults.length]);

  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [open]);

  // 点击浮窗外部关闭
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as globalThis.Node | null;
      if (target && containerRef.current && !containerRef.current.contains(target)) {
        onClose();
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, [open, onClose]);

  if (!open) return null;

  const jumpToNode = (nodeId: string) => {
    const targetNode = nodes.find((n) => n.id === nodeId);
    if (!targetNode) return;

    const currentZoom = getZoom();
    const targetZoom = Math.min(Math.max(currentZoom, 0.85), 1.25);
    const nodeCenter = computeAbsoluteNodeCenter(targetNode, nodes);
    // R1：按选中后实际面板可见状态计算居中补偿
    const compensated = computeCompensatedCenter({
      nodeCenter,
      targetZoom,
      panelVisible: willPanelBeVisibleAfterSelect,
      panelWidth: readDetailPanelWidth(),
    });

    onSelectNode(nodeId);
    setCenter(compensated.x, compensated.y, { zoom: targetZoom, duration: 280 });
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // R4：中文输入法（IME）选词组合期间放行方向键、Enter 与 Escape
    if (isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (visibleResults.length > 0) {
        setActiveIndex((prev) => (prev + 1) % visibleResults.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (visibleResults.length > 0) {
        setActiveIndex((prev) => (prev - 1 + visibleResults.length) % visibleResults.length);
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = visibleResults[activeIndex];
      if (target) jumpToNode(target.id);
    }
  };

  return (
    <div
      ref={containerRef}
      className={`canvas-quick-search${panelVisible ? ' with-detail-panel' : ''}`}
      role="search"
      aria-label="画布节点快速搜索"
    >
      <div className="canvas-quick-search__bar">
        <span className="canvas-quick-search__icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" strokeLinecap="round" />
          </svg>
        </span>
        <input
          ref={inputRef}
          type="text"
          className="canvas-quick-search__input"
          data-quick-search="true"
          placeholder="搜索当前画布节点（名称 / 类型 / 描述）…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleKeyDown}
        />
        <span className="canvas-quick-search__count">{results.length}</span>
        <button
          type="button"
          className="canvas-quick-search__close"
          onClick={onClose}
          title="关闭搜索 (Esc)"
          aria-label="关闭搜索"
        >
          ×
        </button>
      </div>

      <div ref={listRef} className="canvas-quick-search__list" role="listbox">
        {visibleResults.length === 0 ? (
          <div className="canvas-quick-search__empty">当前画布没有匹配的节点</div>
        ) : (
          <>
            {visibleResults.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`canvas-quick-search__item ${idx === activeIndex ? 'active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => jumpToNode(item.id)}
              >
                <span className="canvas-quick-search__item-main">
                  <span className="canvas-quick-search__item-title">{item.title}</span>
                  {item.parentTitle && (
                    <span className="canvas-quick-search__item-parent">· {item.parentTitle}</span>
                  )}
                </span>
                <span className="canvas-quick-search__item-type">{item.typeLabel}</span>
              </button>
            ))}
            {results.length > MAX_VISIBLE_RESULTS && (
              <div className="canvas-quick-search__more">
                仅展示前 {MAX_VISIBLE_RESULTS} 条（共 {results.length} 条），继续输入缩小范围
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
