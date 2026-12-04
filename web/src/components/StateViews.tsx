import { AlertCircle, Inbox, LoaderCircle } from "lucide-react";

export function LoadingView({ label = "正在加载" }: { label?: string }) {
  return <div className="state-view" role="status"><LoaderCircle className="spin" size={22} aria-hidden="true" /><span>{label}</span></div>;
}

export function EmptyState({ title, description }: { title: string; description?: string }) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon"><Inbox size={22} aria-hidden="true" /></span>
      <strong>{title}</strong>
      {description && <span>{description}</span>}
    </div>
  );
}

export function ErrorNotice({ message }: { message: string }) {
  return <div className="error-notice" role="alert"><AlertCircle size={18} aria-hidden="true" /><span>{message}</span></div>;
}
