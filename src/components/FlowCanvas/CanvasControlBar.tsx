import { Panel, useReactFlow, useViewport } from '@xyflow/react';

interface CanvasControlBarProps {
  onOpenSearch: () => void;
  showMiniMap: boolean;
  onToggleMiniMap: () => void;
  showCrossings?: boolean;
  crossingPairCount?: number;
  onToggleCrossings?: () => void;
  onOpenInventory?: () => void;
  hasActiveDiff?: boolean;
  onOpenDiff?: () => void;
}

/**
 * 左下角亮洁控制条（P2）：
 * 独立消费 useViewport()，缩放平移仅局部重绘百分比，不拖累整个 FlowCanvas 重渲染。
 * 位于 React Flow <Panel>（.react-flow__viewport 外），不会进入 PNG 导出画面。
 */
export function CanvasControlBar({
  onOpenSearch,
  showMiniMap,
  onToggleMiniMap,
  showCrossings = false,
  crossingPairCount = 0,
  onToggleCrossings,
  onOpenInventory,
  hasActiveDiff = false,
  onOpenDiff,
}: CanvasControlBarProps) {
  const { zoomIn, zoomOut, zoomTo, fitView } = useReactFlow();
  const { zoom } = useViewport();
  const percent = Math.round(zoom * 100);

  return (
    <Panel position="bottom-left" className="canvas-control-bar" aria-label="画布视图控制">
      <button
        type="button"
        className="canvas-ctrl-btn"
        onClick={() => zoomOut({ duration: 150 })}
        title="缩小"
        aria-label="缩小"
      >
        −
      </button>
      <button
        type="button"
        className="canvas-ctrl-zoom"
        onClick={() => zoomTo(1, { duration: 180 })}
        title="点击重置为 100%"
        aria-label={`当前缩放 ${percent}%，点击重置为 100%`}
      >
        {percent}%
      </button>
      <button
        type="button"
        className="canvas-ctrl-btn"
        onClick={() => zoomIn({ duration: 150 })}
        title="放大"
        aria-label="放大"
      >
        +
      </button>
      <span className="canvas-ctrl-sep" aria-hidden="true" />
      <button
        type="button"
        className="canvas-ctrl-btn"
        onClick={() => fitView({ padding: 0.25, duration: 220 })}
        title="自适应全景"
        aria-label="自适应全景"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <button
        type="button"
        className="canvas-ctrl-btn"
        onClick={onOpenSearch}
        title="搜索节点 (Ctrl+F)"
        aria-label="搜索节点"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1">
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.5-3.5" strokeLinecap="round" />
        </svg>
      </button>
      <button
        type="button"
        className={`canvas-ctrl-btn ${showMiniMap ? 'active' : ''}`}
        onClick={onToggleMiniMap}
        title={showMiniMap ? '隐藏小地图' : '显示小地图'}
        aria-label={showMiniMap ? '隐藏小地图' : '显示小地图'}
        aria-pressed={showMiniMap}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <rect x="12" y="11" width="6" height="5" rx="1" />
        </svg>
      </button>
      {onToggleCrossings && (
        <>
          <span className="canvas-ctrl-sep" aria-hidden="true" />
          <button
            type="button"
            className={`canvas-ctrl-btn canvas-ctrl-crossing${showCrossings ? ' active' : ''}${showCrossings && crossingPairCount > 0 ? ' has-warning' : ''}`}
            onClick={onToggleCrossings}
            title={
              showCrossings
                ? crossingPairCount > 0
                  ? `交叉线检查已开启：发现 ${crossingPairCount} 处交叉边对（点击关闭）`
                  : '交叉线检查已开启：当前 0 处交叉边对（点击关闭）'
                : '开启交叉线实时检查'
            }
            aria-label="交叉线检查"
            aria-pressed={showCrossings}
            data-testid="toggle-edge-crossings"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M4 18L20 6M4 6l16 12" strokeLinecap="round" />
            </svg>
            {showCrossings && (
              <span
                className={`canvas-ctrl-badge${crossingPairCount > 0 ? ' is-warn' : ' is-ok'}`}
                data-testid="edge-crossing-count"
              >
                {crossingPairCount === 0 ? '0 交叉' : `${crossingPairCount} 处交叉`}
              </span>
            )}
          </button>
        </>
      )}
      {onOpenInventory && (
        <button
          type="button"
          className="canvas-ctrl-btn"
          onClick={onOpenInventory}
          title="查看按泳道汇总的系统现状盘点统计"
          aria-label="盘点汇总"
          data-testid="open-inventory-summary"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M4 19h16M7 15v-5M12 15V7M17 15v-3" strokeLinecap="round" />
          </svg>
        </button>
      )}
      {onOpenDiff && (
        <button
          type="button"
          className={`canvas-ctrl-btn${hasActiveDiff ? ' active' : ''}`}
          onClick={onOpenDiff}
          title={hasActiveDiff ? '查看或退出当前版本 JSON 对比' : '上传/粘贴基线 JSON 进行版本差异对比'}
          aria-label="版本对比"
          aria-pressed={hasActiveDiff}
          data-testid="open-canvas-diff"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="4" width="8" height="16" rx="1.5" />
            <rect x="13" y="4" width="8" height="16" rx="1.5" />
          </svg>
        </button>
      )}
    </Panel>
  );
}
