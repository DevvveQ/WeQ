import { lazy, Suspense, useState, useEffect } from 'react';
import { ChevronRight } from 'lucide-react';
import type { ContactCardSettings } from '@weq/service/contact-card';
import type { ProfilePerson } from '../../hooks/useContactCard';
import type { HistoryTarget } from '../../../../shared/person_history';
import { ContactSection } from './ContactRow';

const HistoryDialog = lazy(() => import('./PersonHistoryDialog'));
const fields = { senderNameHistory: '历史称呼', clientHistory: '使用过的客户端' } as const;

export function PersonHistory({
  person,
  groupCode,
  settings,
  onNavigate,
}: {
  person: ProfilePerson;
  groupCode?: string;
  settings?: ContactCardSettings;
  onNavigate?: () => void;
}) {
  const [target, setTarget] = useState<HistoryTarget>();
  const uid = person.uid || person.id;
  if (person.clone || !/^u_[\w-]+$/.test(uid)) return null;
  const entries = (settings?.order ?? ['senderNameHistory', 'clientHistory']).filter(
    (field): field is keyof typeof fields =>
      (field === 'senderNameHistory' || field === 'clientHistory') &&
      (!settings || settings.visible[field]) &&
      (field !== 'clientHistory' || (person.kind !== 'bot' && !person.extInfo?.isEnterprise)),
  );
  if (!entries.length) return null;
  return (
    <ContactSection title="聊天记录" hideTitle={!!settings}>
      {entries.map((key) => (
        <button
          key={key}
          type="button"
          aria-haspopup="dialog"
          className="weq-profile-disclosure-trigger"
          onClick={() =>
            setTarget({
              uid,
              name: person.remark || person.nick || person.displayName || uid,
              nickname: person.nick || undefined,
              tab: key === 'senderNameHistory' ? 'names' : 'devices',
              scope: groupCode ? 'current' : 'all',
              groupCode,
              groupName: groupCode ? person.profileContext?.groupName : undefined,
            })
          }
        >
          {fields[key]}
          <ChevronRight size={16} aria-hidden />
        </button>
      ))}
      {target ? (
        <Suspense fallback={null}>
          <HistoryDialog
            initial={target}
            onClose={() => setTarget(undefined)}
            onNavigate={onNavigate}
            namesOnly={person.kind === 'bot' || person.extInfo?.isEnterprise}
          />
        </Suspense>
      ) : null}
    </ContactSection>
  );
}

export function HistoryTaskResult() {
  const [target, setTarget] = useState<HistoryTarget>();
  useEffect(() => {
    const open = (event: Event) => setTarget((event as CustomEvent<HistoryTarget>).detail);
    window.addEventListener('weq:open-person-history', open);
    return () => window.removeEventListener('weq:open-person-history', open);
  }, []);
  return target ? (
    <Suspense fallback={null}>
      <HistoryDialog
        key={JSON.stringify(target)}
        initial={target}
        onClose={() => setTarget(undefined)}
      />
    </Suspense>
  ) : null;
}
