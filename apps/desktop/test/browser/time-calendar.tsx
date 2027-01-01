import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import type { CalendarPreviewContext } from '../../src/renderer/src/components/CalendarDayPreview.shared';
import { CalendarWorkspacePage } from '../../src/renderer/src/views/calendar/CalendarWorkspacePage';
import '../../src/renderer/src/styles/index.css';
import '../../src/renderer/src/views/calendar/calendar-workspace.css';

const params = new URLSearchParams(location.search);
const previewMode = params.get('preview') === '1';
const year = Number(params.get('year') ?? 2025);
const month = Number(params.get('month') ?? 5);
const day = Number(params.get('day') ?? 20);

const context: CalendarPreviewContext = {
  user: {
    id: 'u_self',
    uid: 'u_self',
    uin: '10001',
    identityLabel: 'UID',
    identityValue: 'u_self',
    username: '我',
    displayName: '我',
    avatarUrl: null,
  },
  renderers: [],
  conversations: [],
  virtual: [],
  profileByUid: new Map(),
  botUids: new Set(),
  resolveProfiles: () => {},
  groupMembers: () => new Map(),
  resolveGroupMembers: () => {},
};

const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };

if (previewMode) {
  sessionStorage.setItem(
    'weq.onThisDay.pendingAnchor',
    JSON.stringify({
      year,
      month,
      day,
      source: 'chat_highlight',
      anchorId: `highlight-${year}-205`,
      convKind: 'group',
      conv: '88888',
      msgId: '205',
      msgSeq: '25',
      collapseCalendar: params.get('collapsed') === '1',
    }),
  );
}

document.body.style.cssText =
  'margin:0;min-height:100vh;background:var(--weq-bg-surface);color:var(--weq-fg-primary);';

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CalendarWorkspacePage
      knownTargets={[]}
      binding={binding}
      preview={context}
      initialMode={params.get('mode') === 'single' ? 'overview' : 'on-this-day'}
      onLocate={() => {}}
    />
  </QueryClientProvider>,
);
