import { useContext } from 'react';
import { ShieldCheck } from 'lucide-react';
import { requestOpenSettings } from '../lib/callSettingsBridge';
import { SettingsNavigateContext } from './settings/controls.shared';

export function LongTermAuthorizationLink({
  beforeNavigate,
  className = 'weq-set-btn',
}: {
  beforeNavigate?: () => void;
  className?: string;
}) {
  const navigate = useContext(SettingsNavigateContext);
  if (!window.weq?.authorization) return null;
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        beforeNavigate?.();
        if (navigate) navigate('long-term-authorization', 'long-term-authorization');
        else requestOpenSettings('longTermAuthorization');
      }}
    >
      <ShieldCheck size={14} />
      管理长期授权
    </button>
  );
}
