import { ChevronRight } from 'lucide-react';
import { settingFeatureAllowed, type SettingsClient } from '../../../../shared/feature_access';
import { searchAppEntries } from '../search/appSearchCatalog';
import {
  resolveSettingsTarget,
  SETTINGS_PAGE_LABELS,
  type ResolvedSettingsTarget,
} from './navigation';
import { SettingsPageIcon } from './pageIcons';

export default function SettingsSearchResults({
  keyword,
  surface,
  onSelect,
}: {
  keyword: string;
  surface: SettingsClient;
  onSelect: (target: ResolvedSettingsTarget) => void;
}) {
  const results = searchAppEntries(keyword).flatMap(({ id, title, target }) =>
    target.kind === 'setting' && settingFeatureAllowed(target, surface)
      ? [{ id, title, result: resolveSettingsTarget(target) }]
      : [],
  );
  if (!results.length) return <p role="status">未找到相关设置</p>;
  return (
    <div className="weq-settings-nav-group">
      <ul aria-label="搜索结果">
        {results.map(({ id, title, result }) => (
          <li key={id}>
            <button
              type="button"
              className="weq-settings-nav-item"
              onClick={() => onSelect(result)}
            >
              <span className="weq-settings-nav-icon weq-set-head-icon" aria-hidden="true">
                <SettingsPageIcon page={result.section} />
              </span>
              <span className="weq-settings-result-label">
                {title}
                {result.item && <small>{SETTINGS_PAGE_LABELS[result.section]}</small>}
              </span>
              <ChevronRight className="weq-mobile-settings-chevron" size={18} aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
