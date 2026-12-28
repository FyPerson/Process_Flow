import { memo, useState } from 'react';
import type { SystemStatus } from '../../types/flow';
import { SYSTEM_STATUS_COLORS, SYSTEM_STATUS_OPTIONS } from '../../utils/systemStatus';
import { Popover } from '../ui';
import './AlignmentToolbar.css';

interface AlignmentToolbarProps {
  onAlign: (type: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom' | 'distribute-h' | 'distribute-v') => void;
  visible: boolean;
  showAlignControls?: boolean;
  batchStatusCount?: number;
  onBatchSetSystemStatus?: (status: SystemStatus | undefined) => void;
}

export const AlignmentToolbar = memo(function AlignmentToolbar({
  onAlign,
  visible,
  showAlignControls = true,
  batchStatusCount = 0,
  onBatchSetSystemStatus,
}: AlignmentToolbarProps) {
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);

  const canBatchStatus = batchStatusCount > 0 && Boolean(onBatchSetSystemStatus);
  const canShowMenu = visible && canBatchStatus;
  // R9：选区或工具条消失时重置菜单状态，避免下次多选时旧弹窗意外自动打开
  const [prevCanShowMenu, setPrevCanShowMenu] = useState(canShowMenu);
  if (prevCanShowMenu !== canShowMenu) {
    setPrevCanShowMenu(canShowMenu);
    if (!canShowMenu && statusMenuOpen) {
      setStatusMenuOpen(false);
    }
  }
  const menuOpen = statusMenuOpen && canShowMenu;

  if (!visible || (!showAlignControls && !canBatchStatus)) return null;

  return (
    <div className="alignment-toolbar" role="toolbar" aria-label="多选操作栏">
      {showAlignControls && (
        <>
          <div className="alignment-group">
            <button type="button" className="alignment-btn" onClick={() => onAlign('left')} title="左对齐">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h2v12H2V2zm4 2h8v2H6V4zm0 6h6v2H6v-2z" /></svg>
            </button>
            <button type="button" className="alignment-btn" onClick={() => onAlign('center')} title="水平居中">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M7 2h2v12H7V2zm-4 2h10v2H3V4zm2 6h6v2H5v-2z" /></svg>
            </button>
            <button type="button" className="alignment-btn" onClick={() => onAlign('right')} title="右对齐">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M12 2h2v12h-2V2zM2 4h8v2H2V4zm2 6h6v2H4v-2z" /></svg>
            </button>
          </div>
          <div className="alignment-divider" />
          <div className="alignment-group">
            <button type="button" className="alignment-btn" onClick={() => onAlign('top')} title="顶部对齐">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h12v2H2V2zm2 4h2v8H4V6zm6 0h2v6h-2V6z" /></svg>
            </button>
            <button type="button" className="alignment-btn" onClick={() => onAlign('middle')} title="垂直居中">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 7h12v2H2V7zm2-4h2v10H4V3zm6 2h2v6h-2V5z" /></svg>
            </button>
            <button type="button" className="alignment-btn" onClick={() => onAlign('bottom')} title="底部对齐">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 12h12v2H2v-2zm2-8h2v6H4V4zm6 2h2v4h-2V6z" /></svg>
            </button>
          </div>
          <div className="alignment-divider" />
          <div className="alignment-group">
            <button type="button" className="alignment-btn" onClick={() => onAlign('distribute-h')} title="水平均分">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h2v12H2V2zm10 0h2v12h-2V2zM6 6h4v4H6V6z" /></svg>
            </button>
            <button type="button" className="alignment-btn" onClick={() => onAlign('distribute-v')} title="垂直均分">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h12v2H2V2zm0 10h12v2H2v-2zM6 6h4v4H6V6z" /></svg>
            </button>
          </div>
        </>
      )}

      {showAlignControls && canBatchStatus && <div className="alignment-divider" />}

      {canBatchStatus && onBatchSetSystemStatus && (
        <Popover
          open={menuOpen}
          onOpenChange={setStatusMenuOpen}
          align="end"
          group="canvas-toolbar"
          contentClassName="alignment-status-popover"
          trigger={
            <button
              type="button"
              className={`alignment-status-trigger${menuOpen ? ' active' : ''}`}
              onClick={() => setStatusMenuOpen((v) => !v)}
              title={`批量标注已选中的 ${batchStatusCount} 个可编辑业务节点的系统现状`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-testid="batch-system-status-btn"
            >
              <span>现状标注</span>
              <span className="alignment-status-count">{batchStatusCount}</span>
              <span className="alignment-status-caret" aria-hidden="true">▾</span>
            </button>
          }
        >
          <div className="alignment-status-menu" role="menu" aria-label="批量设置系统现状">
            {SYSTEM_STATUS_OPTIONS.map(({ value, label }) => (
              <button
                key={label}
                type="button"
                role="menuitem"
                className="alignment-status-item"
                data-status={value ?? 'clear'}
                onClick={() => {
                  setStatusMenuOpen(false);
                  onBatchSetSystemStatus(value);
                }}
              >
                <i
                  className="alignment-status-swatch"
                  aria-hidden="true"
                  style={value ? SYSTEM_STATUS_COLORS[value] : undefined}
                />
                <span>{value === undefined ? '清除标注（恢复原色）' : label}</span>
              </button>
            ))}
          </div>
        </Popover>
      )}
    </div>
  );
});
