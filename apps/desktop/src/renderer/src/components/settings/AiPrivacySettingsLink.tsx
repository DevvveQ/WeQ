import { useContext } from 'react';
import { ChevronRight } from 'lucide-react';
import { SettingsNavigateContext } from './controls.shared';

export function AiPrivacySettingsLink({
  settingId = 'ai-privacy-names',
  children = '在「AI 隐私」中设置',
}: {
  settingId?: string;
  children?: string;
}) {
  const navigate = useContext(SettingsNavigateContext);
  if (!navigate) return null;
  return (
    <button
      type="button"
      className="weq-set-btn weq-set-btn-soft"
      onClick={() => navigate('ai-privacy', settingId)}
    >
      {children}
      <ChevronRight size={14} aria-hidden />
    </button>
  );
}
