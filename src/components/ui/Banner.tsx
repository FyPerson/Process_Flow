import type { ReactNode } from 'react';
import './ui.css';

export type BannerTone = 'info' | 'success' | 'warning' | 'danger';

export interface BannerProps {
  tone?: BannerTone;
  title?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function Banner({ tone = 'info', title, children, action, className }: BannerProps) {
  const cls = ['ui-banner', `ui-banner-${tone}`, className || ''].filter(Boolean).join(' ');
  return (
    <div className={cls} role={tone === 'danger' || tone === 'warning' ? 'alert' : 'status'}>
      <div className="ui-banner-content">
        {title != null && <div className="ui-banner-title">{title}</div>}
        <div>{children}</div>
      </div>
      {action != null && <div className="ui-banner-action">{action}</div>}
    </div>
  );
}
