import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext.tsx';
import { patchSelfNickname, type ApiError } from '../../auth/api.ts';
import { useBackdropClickClose } from '../useBackdropClickClose';
import { Popover } from '../ui';
import { useHeaderSlots } from './HeaderSlotContext';
import './styles.css';

interface PageLink {
  path: string;
  title: string;
  category: string;
}

const SYSTEM_PAGES: PageLink[] = [
  { path: '/construction-team-add', title: '施工班组新增', category: '施工班组' },
  { path: '/contract-tight', title: '(紧密型单项)收入合同起拟', category: '紧密型' },
  { path: '/tight-handover-list', title: '紧密型项目交接清单', category: '紧密型' },
  { path: '/tight-project-apply', title: '紧密型项目申请', category: '紧密型' },
  { path: '/foreign-tax-reimbursement', title: '外经证税款报销', category: '财务' },
  { path: '/invoice-apply', title: '开票申请', category: '财务' },
  { path: '/payment-offset-settlement', title: '回款冲销结算单申请', category: '财务' },
  { path: '/settlement-apply', title: '结算单申请', category: '财务' },
  { path: '/contract-draft', title: '收入合同起拟', category: '收入合同' },
];

export function Navigation() {
  const location = useLocation();
  const { setCenterEl, setRightEl } = useHeaderSlots();
  const [sysMenuOpen, setSysMenuOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const sysSearchInputRef = useRef<HTMLInputElement | null>(null);
  const { status, user, isGuest, logout, applyUserUpdate } = useAuth();

  // 顶栏头像下拉（2026-05-08：自助改昵称入口）
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [nickDialog, setNickDialog] = useState<{ value: string } | null>(null);
  const [nickSubmitting, setNickSubmitting] = useState(false);
  const [nickError, setNickError] = useState<string | null>(null);

  // 2026-05-08：backdrop drag-select close 修复
  const nickBackdropHandlers = useBackdropClickClose(() => {
    if (!nickSubmitting) setNickDialog(null);
  });

  // 打开系统示例页菜单时自动聚焦搜索框；关闭时清空检索词
  useEffect(() => {
    if (sysMenuOpen) {
      const id = requestAnimationFrame(() => {
        sysSearchInputRef.current?.focus();
      });
      return () => cancelAnimationFrame(id);
    }
    setSearchTerm('');
    return undefined;
  }, [sysMenuOpen]);

  // 昵称弹窗按 Escape 关闭（R4：中文输入法组合态放行）
  useEffect(() => {
    if (!nickDialog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !nickSubmitting) {
        e.stopPropagation();
        setNickDialog(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [nickDialog, nickSubmitting]);

  const handleSubmitNickname = useCallback(async () => {
    if (!nickDialog) return;
    if (nickSubmitting) return;
    const trimmed = nickDialog.value.trim();
    if (trimmed.length < 1 || trimmed.length > 30) {
      setNickError('昵称需 1-30 字符（trim 后非空）');
      return;
    }
    setNickSubmitting(true);
    setNickError(null);
    try {
      const updated = await patchSelfNickname(trimmed);
      applyUserUpdate(updated);
      setNickDialog(null);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        setNickError('登录已失效，请重新登录');
      } else if (apiErr.error === 'invalid_input') {
        setNickError('昵称需 1-30 字符（trim 后非空）');
      } else {
        setNickError(apiErr.message || `修改失败（${apiErr.error || apiErr.status}）`);
      }
    } finally {
      setNickSubmitting(false);
    }
  }, [nickDialog, nickSubmitting, applyUserUpdate]);

  const isActive = (path: string) => location.pathname === path;

  const isSystemPageActive = () => {
    return SYSTEM_PAGES.some((page) => page.path === location.pathname);
  };

  const filteredPages = useMemo(() => {
    if (!searchTerm.trim()) return SYSTEM_PAGES;
    const lowerTerm = searchTerm.trim().toLowerCase();
    return SYSTEM_PAGES.filter(
      (page) =>
        page.title.toLowerCase().includes(lowerTerm) ||
        page.category.toLowerCase().includes(lowerTerm),
    );
  }, [searchTerm]);

  return (
    <header className="navigation-header">
      <div className="nav-left">
        <Link to="/" className="app-brand" title="业务流程可视化平台">
          <span className="app-brand-mark" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3">
              <rect x="3" y="4" width="7" height="6" rx="1.5" />
              <rect x="14" y="14" width="7" height="6" rx="1.5" />
              <path d="M10 7h3a2 2 0 0 1 2 2v5" strokeLinecap="round" />
            </svg>
          </span>
          <span className="app-title">业务全景图</span>
        </Link>

        <nav className="nav-links" aria-label="主导航">
          <Link to="/" className={`nav-link ${isActive('/') ? 'active' : ''}`}>
            流程图
          </Link>

          <Link to="/sketch" className={`nav-link ${isActive('/sketch') ? 'active' : ''}`}>
            手绘白板
          </Link>

          {user?.role === 'admin' && (
            <Link to="/admin" className={`nav-link ${isActive('/admin') ? 'active' : ''}`}>
              管理后台
            </Link>
          )}

          <a
            href="/manual.html"
            target="_blank"
            rel="noopener noreferrer"
            className="nav-link"
            title="新窗口打开使用手册"
          >
            使用手册
          </a>

          <Popover
            open={sysMenuOpen}
            onOpenChange={setSysMenuOpen}
            align="start"
            group="topbar"
            contentClassName="nav-sys-popover"
            trigger={
              <button
                type="button"
                className={`nav-link dropdown-trigger ${
                  isSystemPageActive() || sysMenuOpen ? 'active' : ''
                }`}
                onClick={() => setSysMenuOpen((v) => !v)}
                aria-expanded={sysMenuOpen}
                aria-haspopup="menu"
              >
                <span>示例页</span>
                <span className="nav-caret" aria-hidden="true">
                  ▾
                </span>
              </button>
            }
          >
            <div className="search-container">
              <input
                ref={sysSearchInputRef}
                type="text"
                className="search-input"
                placeholder="搜索系统示例页…"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
            </div>
            <div className="menu-items-container" role="menu">
              {filteredPages.length > 0 ? (
                filteredPages.map((page) => (
                  <Link
                    key={page.path}
                    to={page.path}
                    className={`dropdown-item ${isActive(page.path) ? 'active' : ''}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    role="menuitem"
                    onClick={() => setSysMenuOpen(false)}
                  >
                    <span className="page-title">{page.title}</span>
                    <span className="page-category">{page.category}</span>
                  </Link>
                ))
              ) : (
                <div className="no-results">未找到相关页面</div>
              )}
            </div>
          </Popover>
        </nav>
      </div>

      {/* 中段动态插槽：由 BusinessFlowVisualization 经 Portal 投射 CanvasSwitcher */}
      <div className="nav-center-slot" ref={setCenterEl} />

      <div className="nav-right-group">
        {/* 右段动态插槽：由 BusinessFlowVisualization 经 Portal 投射 OtherEditorsBadge / SaveStatus / 冲突重开按钮 */}
        <div className="nav-right-slot" ref={setRightEl} />

        <div className="account-bar">
          {status === 'authenticated' && user ? (
            <Popover
              open={accountMenuOpen}
              onOpenChange={setAccountMenuOpen}
              align="end"
              group="topbar"
              contentClassName="account-menu-popover"
              trigger={
                <button
                  type="button"
                  className={`account-menu-trigger ${accountMenuOpen ? 'open' : ''}`}
                  onClick={() => setAccountMenuOpen((v) => !v)}
                  title={`${user.nickname} · ${user.username} (${user.role})`}
                  aria-expanded={accountMenuOpen}
                  aria-haspopup="menu"
                >
                  <span className="account-avatar" aria-hidden="true">
                    {(user.nickname || user.username || '?').slice(0, 1).toUpperCase()}
                  </span>
                  <span className="account-username">{user.nickname}</span>
                  {user.role === 'admin' && <span className="account-role-tag">admin</span>}
                  <span className="account-menu-arrow" aria-hidden="true">
                    ▾
                  </span>
                </button>
              }
            >
              <div className="account-menu" role="menu">
                <div className="account-menu-info">
                  <div className="account-menu-info-line">
                    昵称：<span className="account-menu-info-value">{user.nickname}</span>
                  </div>
                  <div className="account-menu-info-line account-menu-info-sub">
                    登录用户名：{user.username}
                  </div>
                </div>
                <div className="account-menu-divider" />
                <button
                  type="button"
                  className="account-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setNickError(null);
                    setNickDialog({ value: user.nickname });
                    setAccountMenuOpen(false);
                  }}
                >
                  修改昵称
                </button>
                <button
                  type="button"
                  className="account-menu-item account-menu-item-danger"
                  role="menuitem"
                  onClick={() => {
                    setAccountMenuOpen(false);
                    logout();
                  }}
                >
                  退出登录
                </button>
              </div>
            </Popover>
          ) : isGuest ? (
            <>
              <span className="account-guest">游客只读</span>
              <button type="button" className="account-action" onClick={logout}>
                登录
              </button>
            </>
          ) : null}
        </div>
      </div>

      {/* S0 R2 + R3：昵称弹窗挂 document.body（z-index: 1500）并补全 role="dialog" aria-modal="true" */}
      {nickDialog &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="account-nick-backdrop"
            onMouseDown={nickBackdropHandlers.onMouseDown}
            onMouseUp={nickBackdropHandlers.onMouseUp}
          >
            <div
              className="account-nick-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="account-nick-dialog-title"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 id="account-nick-dialog-title">修改昵称</h3>
              <input
                type="text"
                placeholder="昵称（1-30 字符，trim 后非空）"
                value={nickDialog.value}
                onChange={(e) =>
                  setNickDialog((d) => (d ? { ...d, value: e.target.value } : d))
                }
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter' && !nickSubmitting && nickDialog.value.trim().length >= 1) {
                    void handleSubmitNickname();
                  }
                }}
                maxLength={30}
                autoFocus
                disabled={nickSubmitting}
                autoComplete="off"
              />
              {nickError && <div className="account-nick-error">{nickError}</div>}
              <div className="account-nick-actions">
                <button
                  type="button"
                  className="account-nick-btn"
                  onClick={() => setNickDialog(null)}
                  disabled={nickSubmitting}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="account-nick-btn account-nick-btn--primary"
                  onClick={() => void handleSubmitNickname()}
                  disabled={nickSubmitting || nickDialog.value.trim().length < 1}
                >
                  {nickSubmitting ? '提交中…' : '确认修改'}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </header>
  );
}
