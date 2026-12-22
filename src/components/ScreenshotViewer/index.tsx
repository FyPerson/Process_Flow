import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useBackdropClickClose } from '../useBackdropClickClose';
import { useModalFocusTrap } from '../ui';
import './styles.css';

interface ScreenshotViewerProps {
  screenshot: {
    id: string;
    title?: string;
    url?: string;
    componentType?: 'page' | 'image';
    description?: string;
  } | null;
  visible: boolean;
  onClose: () => void;
}

export function ScreenshotViewer({ screenshot, visible, onClose }: ScreenshotViewerProps) {
  const isOpen = visible && Boolean(screenshot);
  const backdropHandlers = useBackdropClickClose(onClose);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  // R3：渲染、滚动锁与焦点/Escape 监听统一绑定到 isOpen，并恢复原 overflow 值
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  useModalFocusTrap({
    active: isOpen,
    containerRef: dialogRef,
    initialFocusRef: closeBtnRef,
    onEscape: onClose,
  });

  if (!isOpen || !screenshot || typeof document === 'undefined') {
    return null;
  }

  const isPageComponent =
    screenshot.componentType === 'page' || screenshot.url?.startsWith('component:');

  const content = (
    <div
      className="screenshot-viewer-overlay"
      onMouseDown={backdropHandlers.onMouseDown}
      onMouseUp={backdropHandlers.onMouseUp}
    >
      <div
        ref={dialogRef}
        className="screenshot-viewer-content"
        role="dialog"
        aria-modal="true"
        aria-labelledby="screenshot-viewer-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="screenshot-viewer-header">
          <h3 id="screenshot-viewer-title">{screenshot.title || '页面预览'}</h3>
          <button
            ref={closeBtnRef}
            type="button"
            className="screenshot-viewer-close"
            onClick={onClose}
            aria-label="关闭预览"
          >
            ×
          </button>
        </div>
        <div className="screenshot-viewer-body">
          {isPageComponent ? (
            <div className="screenshot-page-container">
              <iframe
                src={
                  screenshot.url === 'component:ContractTightPage'
                    ? '/pages/紧密型/contract-tight.html'
                    : screenshot.url === 'component:ConstructionTeamAddPage'
                      ? '/pages/施工班组/construction-team-add.html'
                      : screenshot.url === 'component:TightProjectApplyPage'
                        ? '/pages/紧密型/tight-project-apply.html'
                        : screenshot.url === 'component:ForeignTaxReimbursementPage'
                          ? '/pages/财务/foreign-tax-reimbursement.html'
                          : screenshot.url === 'component:TightHandoverListPage'
                            ? '/pages/紧密型/tight-handover-list.html'
                            : screenshot.url === 'component:InvoiceApplyPage'
                              ? '/pages/财务/invoice-apply.html'
                              : screenshot.url === 'component:SettlementApplyPage'
                                ? '/pages/财务/settlement-apply.html'
                                : screenshot.url === 'component:PaymentOffsetSettlementPage'
                                  ? '/pages/财务/payment-offset-settlement.html'
                                  : '/pages/紧密型/tight-project-apply.html'
                }
                className="screenshot-page-iframe"
                title={screenshot.title}
                frameBorder="0"
              />
            </div>
          ) : (
            <img src={screenshot.url} alt={screenshot.title} className="screenshot-viewer-image" />
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
