import { lazy, Suspense, useState, useEffect } from 'react';
import { ChevronRight } from 'lucide-react';
import { contactCardFieldHint, type ContactCardSettings } from '@weq/service/contact-card';
import type { ProfilePerson } from '../../hooks/useContactCard';
import type { HistoryTarget } from '../../../../shared/person_history';
import { DeferredSurfaceLoading } from '../DeferredSurfaceLoading';
import { FieldHintIcon } from '../FieldHintIcon';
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
  const namesOnly = Boolean(person.kind === 'bot' || person.extInfo?.isEnterprise);
  const entries = (settings?.order ?? ['senderNameHistory', 'clientHistory']).filter(
    (field): field is keyof typeof fields =>
      (field === 'senderNameHistory' || field === 'clientHistory') &&
      (!settings || settings.visible[field]) &&
      (field !== 'clientHistory' || !namesOnly),
  );
  if (!entries.length) return null;
  return (
    <ContactSection title="历史记录">
      <div className="weq-profile-entry-list">
        {entries.map((key) => (
          <div key={key} className="weq-profile-entry-item">
            <button
              type="button"
              aria-haspopup="dialog"
              className="weq-profile-entry-row"
              onClick={() =>
                setTarget({
                  uid,
                  name: person.remark || person.nick || person.displayName || uid,
                  nickname: person.nick || undefined,
                  tab: key === 'senderNameHistory' ? 'names' : 'devices',
                  scope: groupCode ? 'current' : 'all',
                  groupCode,
                  groupName: groupCode ? person.profileContext?.groupName : undefined,
                  namesOnly: namesOnly || undefined,
                })
              }
            >
              <span>{fields[key]}</span>
            </button>
            <FieldHintIcon label={fields[key]} hint={contactCardFieldHint(key)} />
            <ChevronRight className="weq-profile-entry-chevron" size={15} aria-hidden />
          </div>
        ))}
      </div>
      {target ? (
        <Suspense
          fallback={
            <DeferredSurfaceLoading
              title={target.tab === 'names' ? '历史称呼' : '使用过的客户端'}
              width="min(920px, calc(100vw - 24px))"
              height="min(680px, calc(100dvh - 32px))"
              centered
              className="weq-person-history-modal"
              onClose={() => setTarget(undefined)}
            />
          }
        >
          <HistoryDialog
            initial={target}
            onClose={() => setTarget(undefined)}
            onNavigate={onNavigate}
            namesOnly={namesOnly}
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
    <Suspense
      fallback={
        <DeferredSurfaceLoading
          title={target.tab === 'names' || target.namesOnly ? '历史称呼' : '使用过的客户端'}
          width="min(920px, calc(100vw - 24px))"
          height="min(680px, calc(100dvh - 32px))"
          centered
          className="weq-person-history-modal"
          onClose={() => setTarget(undefined)}
        />
      }
    >
      <HistoryDialog
        key={JSON.stringify(target)}
        initial={target.namesOnly ? { ...target, tab: 'names' } : target}
        namesOnly={Boolean(target.namesOnly)}
        onClose={() => setTarget(undefined)}
      />
    </Suspense>
  ) : null;
}
