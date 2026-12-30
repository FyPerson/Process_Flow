// 登录页 + 游客入口
//
// 安全前提（v4.1 codex 复审强制）：
// - 用户输入用 React 文本节点渲染（{username} 而非 dangerouslySetInnerHTML）
// - 错误提示来自 server 的纯 JSON，不直接拼 HTML

import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ApiError } from './api.ts';
import { useAuth } from './AuthContext.tsx';
import './LoginPage.css';

export function LoginPage() {
  const { login, continueAsGuest } = useAuth();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await login(username.trim(), password);
      // 成功后 AuthContext 会自动切到 authenticated；App 路由会渲染主应用
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 429) {
        setErrorMsg('登录尝试过多，请 1 分钟后再试');
      } else if (apiErr.error === 'invalid_credentials') {
        setErrorMsg('用户名或密码错误');
      } else if (apiErr.error === 'invalid_input') {
        setErrorMsg(apiErr.message || '输入有误');
      } else {
        setErrorMsg('登录失败，请稍后重试');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-brand">
          <span className="login-brand-mark" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3">
              <rect x="3" y="4" width="7" height="6" rx="1.5" />
              <rect x="14" y="14" width="7" height="6" rx="1.5" />
              <path d="M10 7h3a2 2 0 0 1 2 2v5" strokeLinecap="round" />
            </svg>
          </span>
          <h1 className="login-title">业务全景图</h1>
        </div>
        <p className="login-subtitle">
          登录以参与协作；游客可只读查看公开画布
        </p>

        <form onSubmit={handleSubmit}>
          <label className="login-label">
            用户名
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoFocus
              required
              className="login-input"
              maxLength={20}
            />
          </label>

          <label className="login-label">
            密码
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
              className="login-input"
              maxLength={200}
            />
          </label>

          {errorMsg && (
            <div className="login-error" role="alert">
              {errorMsg}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || !username.trim() || !password}
            className="login-btn-primary"
          >
            {submitting ? '登录中…' : '登录'}
          </button>
        </form>

        <div className="login-divider">
          <div className="login-divider-line" />
          <span className="login-divider-text">或</span>
          <div className="login-divider-line" />
        </div>

        <button type="button" onClick={continueAsGuest} className="login-btn-secondary">
          以游客身份继续（只读）
        </button>

        <button
          type="button"
          onClick={() => navigate('/draft')}
          className="login-btn-secondary login-btn-draft"
          aria-label="我来画需求（无需登录，仅本地保存）"
          title="无账号也能画流程图，仅本地保存"
        >
          📝 我来画需求（无需登录）
        </button>
        <button
          type="button"
          onClick={() => navigate('/sketch')}
          className="login-btn-secondary login-btn-draft"
          aria-label="会议室手绘白板（无需登录，触控直画）"
          title="会议室大屏触控手绘草稿，散会可导出 PNG 或登录后转为正式画布"
        >
          ✏️ 会议室手绘白板（无需登录）
        </button>
        <p className="login-draft-hint">
          无账号也能画流程图；手绘白板散会可导出 PNG 或登录后转为正式画布
        </p>
      </div>
    </div>
  );
}
