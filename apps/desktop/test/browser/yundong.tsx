import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { YundongSection } from '../../src/renderer/src/components/YundongSection';
import { useToast } from '../../src/renderer/src/components/Toast.shared';
import { qa } from './contact-card.stub';
import '../../src/renderer/src/styles/index.css';
import '../../src/renderer/src/im-template/styles.css';
import '../../src/renderer/src/styles/yundong.css';

const params = new URLSearchParams(location.search);
const self = params.has('self');
Object.assign(window, {
  yundongQa: {
    qa,
    toasts: () =>
      useToast.getState().toasts.map((toast) => ({ ...toast, title: String(toast.title) })),
    clearToasts: () => useToast.setState({ toasts: [], leaving: [] }),
  },
});

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <style>
      {
        'html,body,#root{min-height:100%;margin:0}body{background:var(--weq-bg-app);color:var(--weq-fg-primary);font-family:system-ui,sans-serif}.yundong-qa{max-width:720px;margin:0 auto;padding:20px}.yundong-qa .weq-yundong{color:var(--weq-fg-primary)}'
      }
    </style>
    <main className="yundong-qa">
      <YundongSection uin={self ? '10001' : '10002'} self={self} />
    </main>
  </QueryClientProvider>,
);
