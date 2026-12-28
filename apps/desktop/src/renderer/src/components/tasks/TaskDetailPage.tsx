import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';
import { useMobileBack } from '../../hooks/useMobileNavigation';
import { useTabActive } from '../RetainedTabs.shared';
import { PageShell } from '../PageShell';

const workspaceDetailCounts = new WeakMap<Element, number>();

export function TaskDetailPage({
  title,
  backLabel,
  onBack,
  children,
}: {
  title: string;
  backLabel: string;
  onBack: () => void;
  children: ReactNode;
}) {
  const page = useRef<HTMLElement>(null);
  const tabActive = useTabActive();
  useMobileBack(true, onBack, 30, () => page.current);
  useLayoutEffect(() => {
    if (!tabActive) return;
    const shell = page.current?.closest('.weq-web-shell');
    if (!shell) return;
    const next = (workspaceDetailCounts.get(shell) ?? 0) + 1;
    workspaceDetailCounts.set(shell, next);
    shell.setAttribute('data-mobile-workspace-detail-open', '');
    return () => {
      const remaining = Math.max(0, (workspaceDetailCounts.get(shell) ?? 1) - 1);
      if (remaining === 0) {
        workspaceDetailCounts.delete(shell);
        shell.removeAttribute('data-mobile-workspace-detail-open');
      } else {
        workspaceDetailCounts.set(shell, remaining);
      }
    };
  }, [tabActive]);
  return (
    <section
      ref={page}
      className="weq-task-detail-page"
      data-mobile-workspace-detail
      aria-label={title}
    >
      <PageShell
        title={title}
        leading={
          <button type="button" className="weq-page-back" aria-label={backLabel} onClick={onBack}>
            <ChevronLeft size={22} aria-hidden />
          </button>
        }
      >
        <div className="weq-task-detail-page-body">{children}</div>
      </PageShell>
    </section>
  );
}
