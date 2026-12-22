import { useEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow, type Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import {
  computeAbsoluteNodeCenter,
  computeCompensatedCenter,
  filterCanvasNodes,
} from './quickSearchUtils';

interface CanvasQuickSearchProps {
  open: boolean;
  onClose: () => void;
  nodes: Node<FlowNodeData>[];
  panelVisible: boolean;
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
  onSelectNode,
}: CanvasQuickSearchProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const { setCenter, getZoom } = useReactFlow<Node<FlowNodeData>>();

  const results = useMemo(() => filterCanvasNodes(nodes, query), [nodes, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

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
    const compensated = computeCompensatedCenter({
      nodeCenter,
      targetZoom,
      panelVisible,
      panelWidth: readDetailPanelWidth(),
    });

    setCenter(compensated.x, compensated.y, { zoom: targetZoom, duration: 280 });
    onSelectNode(nodeId);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (results.length > 0) {
        setActiveIndex((prev) => (prev + 1) % results.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length > 0) {
        setActiveIndex((prev) => (prev - 1 + results.length) % results.length);
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = results[activeIndex];
      if (target) jumpToNode(target.id);
    }
  };

  return (
    <div
      ref={containerRef}
      className="canvas-quick-search"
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

      <div className="canvas-quick-search__list" role="listbox">
        {results.length === 0 ? (
          <div className="canvas-quick-search__empty">当前画布没有匹配的节点</div>
        ) : (
          results.slice(0, 40).map((item, idx) => (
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
          ))
        )}
      </div>
    </div>
  );
}
