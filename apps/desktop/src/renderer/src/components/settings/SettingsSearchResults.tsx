import { Fragment, useContext, type ReactElement } from 'react';
import { ChevronRight } from 'lucide-react';
import { settingFeatureAllowed, type SettingsClient } from '../../../../shared/feature_access';
import { createSearchHighlighter } from '../search/SearchResultCard.shared';
import { matchedAppEntryHint, searchAppEntries } from '../search/appSearchCatalog';
import { BeforeLoginSettingsContext } from './controls.shared';
import {
  resolveSettingsTarget,
  SETTINGS_PAGE_LABELS,
  settingsGroupFor,
  type ResolvedSettingsTarget,
  type SettingsPageId,
} from './navigation';
import { SettingsPageIcon } from './pageIcons';
import { ACCOUNT_ONLY_PAGE_DETAILS } from './pageHeader';

const ACCOUNT_ONLY_PAGES = new Set<SettingsPageId>(
  Object.keys(ACCOUNT_ONLY_PAGE_DETAILS) as SettingsPageId[],
);

function createSettingsHighlighter(keyword: string) {
  const full = createSearchHighlighter(keyword, true);
  const tokens = keyword.trim().split(/\s+/).filter(Boolean);
  const tokenHighlighters =
    tokens.length >= 2 ? tokens.map((token) => createSearchHighlighter(token, true)) : [];
  return (text: string): ReactElement => {
    if (!tokenHighlighters.length || full.findRanges(text).length > 0) return full.render(text);
    const merged: Array<[number, number]> = [];
    for (const range of tokenHighlighters
      .flatMap((highlighter) => highlighter.findRanges(text))
      .sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
      const prev = merged.at(-1);
      if (prev && range[0] <= prev[1]) prev[1] = Math.max(prev[1], range[1]);
      else merged.push([range[0], range[1]]);
    }
    if (!merged.length) return <>{text}</>;
    return (
      <>
        {merged.map(([start, end], index) => (
          <Fragment key={start}>
            {text.slice(merged[index - 1]?.[1] ?? 0, start)}
            <mark className="weq-search-hl">{text.slice(start, end)}</mark>
          </Fragment>
        ))}
        {text.slice(merged.at(-1)?.[1] ?? 0)}
      </>
    );
  };
}

export default function SettingsSearchResults({
  keyword,
  surface,
  onSelect,
}: {
  keyword: string;
  surface: SettingsClient;
  onSelect: (target: ResolvedSettingsTarget) => void;
}) {
  const beforeLogin = useContext(BeforeLoginSettingsContext);
  const results = searchAppEntries(keyword, false, true, surface).flatMap((entry) =>
    entry.target.kind === 'setting' && settingFeatureAllowed(entry.target, surface)
      ? [{ entry, id: entry.id, title: entry.title, result: resolveSettingsTarget(entry.target) }]
      : [],
  );
  if (!results.length) return <p role="status">未找到相关设置</p>;
  const titleCounts = new Map<string, number>();
  for (const { title } of results) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  const highlight = createSettingsHighlighter(keyword);
  return (
    <div className="weq-settings-nav-group">
      <ul aria-label="搜索结果">
        {results.map(({ entry, id, title, result }) => {
          const pageLabel = SETTINGS_PAGE_LABELS[result.section];
          const groupLabel = settingsGroupFor(result.section).label;
          const needsAccount = beforeLogin && ACCOUNT_ONLY_PAGES.has(result.section);
          const duplicateTitle = (titleCounts.get(title) ?? 0) > 1;
          const location = result.item
            ? duplicateTitle
              ? `${groupLabel} / ${pageLabel}`
              : pageLabel
            : duplicateTitle
              ? groupLabel
              : null;
          const excludedTexts = result.item
            ? duplicateTitle
              ? [pageLabel, groupLabel]
              : [pageLabel]
            : duplicateTitle
              ? [groupLabel]
              : [];
          const matchedAlias = matchedAppEntryHint(entry, keyword, excludedTexts);
          return (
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
                  {highlight(title)}
                  {location && <small>{highlight(location)}</small>}
                  {matchedAlias && (
                    <small className="weq-settings-result-match">
                      匹配：{highlight(matchedAlias)}
                    </small>
                  )}
                  {needsAccount && (
                    <small className="weq-settings-result-match">需先打开 QQ 账号</small>
                  )}
                </span>
                <ChevronRight className="weq-mobile-settings-chevron" size={18} aria-hidden />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
