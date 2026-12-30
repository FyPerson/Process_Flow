import { lazy, Suspense } from 'react';
import {
  createBrowserRouter,
  Navigate,
  Outlet,
  Route,
  RouterProvider,
  Routes,
} from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthContext.tsx';
import { LoginPage } from './auth/LoginPage.tsx';
import { Navigation } from './components/Navigation';
import { HeaderSlotProvider } from './components/Navigation/HeaderSlotContext';
import { ToastProvider } from './components/Toast';
import { BusinessFlowVisualization } from './pages/BusinessFlowVisualization';

// S4：路由级懒加载拆包（压低主 bundle；/draft 仍留在 AuthProvider 外，严守反向隔离守门）
const AdminPage = lazy(() => import('./pages/Admin').then((m) => ({ default: m.AdminPage })));
const DraftSandbox = lazy(() =>
  import('./pages/DraftSandbox').then((m) => ({ default: m.DraftSandbox })),
);
const TouchSketchPage = lazy(() =>
  import('./pages/TouchSketch').then((m) => ({ default: m.TouchSketchPage })),
);

function RouteLoadingFallback() {
  return (
    <div
      style={{
        flex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--text-muted, #667085)',
        fontSize: 14,
      }}
    >
      正在加载页面…
    </div>
  );
}

/** 懒加载路由资源异常兜底（会议室大屏长开遇版本更新或断网时提供中文重试入口） */
function RouteErrorFallback() {
  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        padding: 24,
        color: 'var(--text-primary, #1f2937)',
        background: 'var(--bg-app, #f4f7fb)',
        fontSize: 15,
      }}
    >
      <div>页面资源加载失败（可能已发布新版本或网络波动），请刷新页面重试。</div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        style={{
          padding: '8px 18px',
          borderRadius: 8,
          border: '1px solid #0f766e',
          background: '#0f766e',
          color: '#ffffff',
          cursor: 'pointer',
          fontSize: 14,
        }}
      >
        刷新页面
      </button>
    </div>
  );
}

/** /admin 路由 guard：非 admin 重定向 / + alert（前端兜底，服务端 requireFreshAdmin 是真防护） */
function AdminRoute() {
  const { user } = useAuth();
  if (!user || user.role !== 'admin') {
    // 用 Navigate 而非 alert + redirect，避免 alert 阻塞渲染；alert 在 useEffect 里也可，但这里简单走重定向
    return <Navigate to="/" replace />;
  }
  return (
    <Suspense fallback={<RouteLoadingFallback />}>
      <AdminPage />
    </Suspense>
  );
}

function AppShell() {
  const { status } = useAuth();

  // 启动时正在用旧 token 验身份，简单 splash 避免闪 LoginPage
  if (status === 'loading') {
    return (
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--text-muted, #667085)',
          fontSize: 14,
        }}
      >
        正在加载…
      </div>
    );
  }

  if (status === 'unauthenticated') {
    return <LoginPage />;
  }

  // authenticated 或 guest：进入主应用（游客只读由各页面自行判断 useAuth().readOnly）
  // S0 R8：HeaderSlotProvider 位于 AppShell 内（绝不进入 /draft），包裹 Navigation 与 <main>
  return (
    <HeaderSlotProvider>
      <Navigation />
      <main style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <Routes>
          <Route
            path="/"
            element={
              <div style={{ flex: 1, position: 'relative' }}>
                <BusinessFlowVisualization />
              </div>
            }
          />
          <Route
            path="/construction-team-add"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/施工班组/construction-team-add.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="施工班组入库"
                />
              </div>
            }
          />
          <Route
            path="/contract-tight"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/紧密型/contract-tight.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="紧密型合同"
                />
              </div>
            }
          />
          <Route
            path="/tight-handover-list"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/紧密型/tight-handover-list.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="紧密型项目交接清单"
                />
              </div>
            }
          />
          <Route
            path="/tight-project-apply"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/紧密型/tight-project-apply.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="紧密型项目申请"
                />
              </div>
            }
          />
          <Route
            path="/foreign-tax-reimbursement"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/财务/foreign-tax-reimbursement.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="外经证税款报销"
                />
              </div>
            }
          />
          <Route
            path="/invoice-apply"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/财务/invoice-apply.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="开票申请"
                />
              </div>
            }
          />
          <Route
            path="/settlement-apply"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/财务/settlement-apply.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="结算单申请"
                />
              </div>
            }
          />
          <Route
            path="/payment-offset-settlement"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/财务/payment-offset-settlement.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="回款冲销结算单申请"
                />
              </div>
            }
          />
          <Route
            path="/contract-draft"
            element={
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <iframe
                  src="/pages/收入合同/收入合同起拟.html"
                  style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                  title="收入合同起拟"
                />
              </div>
            }
          />
          <Route
            path="/admin"
            element={<AdminRoute />}
          />
        </Routes>
      </main>
    </HeaderSlotProvider>
  );
}

const appRouter = createBrowserRouter([
  {
    // 把 /draft 提到 AuthProvider 外，完全独立的游客草稿沙箱（同时提供 Data Router 能力以支持 SPA 离页守卫 useBlocker）
    path: '/draft',
    element: (
      <Suspense fallback={<RouteLoadingFallback />}>
        <DraftSandbox />
      </Suspense>
    ),
  },
  {
    // 无路径共享父路由：保证 /sketch 与主应用 /* 共享 AuthProvider 与 ToastProvider（SPA 切页零重鉴权），
    // 同时让 /sketch 绕过 AppShell 登录拦截直接匿名手绘，并完整保留主应用纵向 flex 容器
    element: (
      <AuthProvider>
        {/* Day 4 F-8 + H2：ToastProvider 挂应用根，所有页面 useToast() 可用 */}
        <ToastProvider>
          <Outlet />
        </ToastProvider>
      </AuthProvider>
    ),
    children: [
      {
        path: '/sketch',
        errorElement: <RouteErrorFallback />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <TouchSketchPage />
          </Suspense>
        ),
      },
      {
        path: '/*',
        element: (
          <div
            style={{
              height: '100%',
              display: 'flex',
              flexDirection: 'column',
              background: 'var(--bg-app, #f4f7fb)',
            }}
          >
            <AppShell />
          </div>
        ),
      },
    ],
  },
]);

function App() {
  return <RouterProvider router={appRouter} />;
}

export default App;
