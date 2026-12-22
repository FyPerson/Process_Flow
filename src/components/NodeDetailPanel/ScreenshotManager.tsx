import { memo } from 'react';
import { Card } from '../ui';

export interface Screenshot {
  id: string;
  title?: string;
  description?: string;
  url: string;
  pageName?: string;
  isComponent?: boolean;
  locked?: boolean;
}

interface ScreenshotManagerProps {
  screenshots: Screenshot[];
  onScreenshotsChange: (screenshots: Screenshot[]) => void;
  onViewScreenshot: (screenshot: Screenshot) => void;
  onOpenPageSelector?: () => void;
  getComponentUrl?: (componentId: string) => string;
}

export const ScreenshotManager = memo(function ScreenshotManager({
  screenshots,
  onScreenshotsChange,
  onViewScreenshot,
  onOpenPageSelector,
  getComponentUrl,
}: ScreenshotManagerProps) {
  const handleAddScreenshot = () => {
    const newScreenshot: Screenshot = {
      id: `screenshot_${Date.now()}`,
      title: '',
      description: '',
      url: '',
      pageName: '',
    };
    onScreenshotsChange([...screenshots, newScreenshot]);
  };

  const handleRemoveScreenshot = (index: number) => {
    if (screenshots[index].locked) {
      alert('此截图已锁定，无法删除');
      return;
    }
    if (!window.confirm('确认删除此截图吗？')) return;
    onScreenshotsChange(screenshots.filter((_, i) => i !== index));
  };

  const handleUpdateScreenshot = (
    index: number,
    field: keyof Screenshot,
    value: string | boolean,
  ) => {
    if (screenshots[index].locked && field !== 'locked') return;
    const newScreenshots = [...screenshots];
    newScreenshots[index] = { ...newScreenshots[index], [field]: value };
    onScreenshotsChange(newScreenshots);
  };

  const toggleLock = (index: number, e: React.MouseEvent) => {
    e.stopPropagation();
    handleUpdateScreenshot(index, 'locked', !screenshots[index].locked);
  };

  const getPreviewSrc = (screenshot: Screenshot) => {
    if (screenshot.url.startsWith('component:') && getComponentUrl) {
      return getComponentUrl(screenshot.url);
    }
    return screenshot.url;
  };

  return (
    <Card
      title="关联页面截图"
      extra={
        <div style={{ display: 'flex', gap: 6 }}>
          {onOpenPageSelector && (
            <button
              type="button"
              className="panel-btn-soft-sm"
              onClick={onOpenPageSelector}
              title="从系统页面库中选择"
            >
              选择页面
            </button>
          )}
          <button
            type="button"
            className="panel-btn-primary-sm"
            onClick={handleAddScreenshot}
            title="手动添加截图 URL"
          >
            + 截图
          </button>
        </div>
      }
    >
      {screenshots.length === 0 ? (
        <div className="empty-hint">
          <div className="hint-text">暂无关联的页面截图</div>
        </div>
      ) : (
        <div className="screenshots-grid">
          {screenshots.map((screenshot, index) => {
            const isLocked = screenshot.locked;
            return (
              <div
                key={screenshot.id}
                className={`screenshot-item ${isLocked ? 'locked' : ''}`}
                onClick={(e) => {
                  if ((e.target as HTMLElement).tagName.match(/INPUT|TEXTAREA|BUTTON/)) return;
                  onViewScreenshot(screenshot);
                }}
              >
                <div className="screenshot-actions">
                  <button
                    type="button"
                    onClick={(e) => toggleLock(index, e)}
                    className="screenshot-action-btn"
                    title={isLocked ? '解锁' : '锁定'}
                  >
                    {isLocked ? '🔒' : '🔓'}
                  </button>
                  {!isLocked && (
                    <button
                      type="button"
                      className="screenshot-action-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveScreenshot(index);
                      }}
                      title="删除截图"
                    >
                      ×
                    </button>
                  )}
                </div>

                <div className="screenshot-preview">
                  {screenshot.url ? (
                    screenshot.url.startsWith('component:') || screenshot.isComponent ? (
                      <div className="screenshot-thumbnail-page" style={{ width: '100%', height: '100%' }}>
                        <iframe
                          src={getPreviewSrc(screenshot)}
                          className="screenshot-thumbnail-iframe"
                          style={{
                            width: '400%',
                            height: '400%',
                            transform: 'scale(0.25)',
                            transformOrigin: '0 0',
                            border: 'none',
                            pointerEvents: 'none',
                          }}
                          title="Preview"
                          scrolling="no"
                        />
                        <div style={{ position: 'absolute', inset: 0, zIndex: 10 }} />
                      </div>
                    ) : (
                      <img
                        src={screenshot.url}
                        alt={screenshot.title || '截图'}
                        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                        onError={(e) => {
                          (e.target as HTMLImageElement).src =
                            'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="150"><rect fill="%23f0f0f0" width="200" height="150"/><text x="50%" y="50%" text-anchor="middle" fill="%23999">图片加载失败</text></svg>';
                        }}
                      />
                    )
                  ) : (
                    <div className="screenshot-placeholder">
                      <span>📷</span>
                      <p>暂无图片</p>
                    </div>
                  )}
                </div>

                <div className="screenshot-info">
                  {screenshot.pageName && (
                    <div className="screenshot-page-name">📄 {screenshot.pageName}</div>
                  )}
                  <input
                    type="text"
                    className="screenshot-title"
                    value={screenshot.title || ''}
                    onChange={(e) => handleUpdateScreenshot(index, 'title', e.target.value)}
                    placeholder="截图标题"
                    disabled={isLocked}
                  />
                  {!screenshot.url.startsWith('component:') && (
                    <input
                      type="text"
                      className="screenshot-url"
                      value={screenshot.url}
                      onChange={(e) => handleUpdateScreenshot(index, 'url', e.target.value)}
                      placeholder="图片 URL"
                      disabled={isLocked}
                    />
                  )}
                  <textarea
                    className="screenshot-description"
                    value={screenshot.description || ''}
                    onChange={(e) => handleUpdateScreenshot(index, 'description', e.target.value)}
                    placeholder="添加描述…"
                    rows={2}
                    disabled={isLocked}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
});
