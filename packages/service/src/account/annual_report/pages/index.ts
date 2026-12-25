import type { ReportPageDefinition, ReportPageManifest } from '../types';
import { overviewPage } from './overview/compute';
import { dressPage } from './dress/compute';
import { sparkPage } from './spark/compute';
import { friendsPage } from './friends/compute';
import { openersPage } from './openers/compute';
import { rhythmPage } from './rhythm/compute';
import { voicePage } from './voice/compute';
import { homePage } from './home/compute';
import { atPage } from './at/compute';
import { pokePage } from './poke/compute';
import { echoPage } from './echo/compute';
import { monthsPage } from './months/compute';
import { matePage } from './mate/compute';
import { endPage } from './end/compute';
import { qzonePage } from './qzone/compute';
import { devicesPage } from './devices/compute';

/** The only service-side registration point for official report pages. */
export const reportPages: ReadonlyArray<ReportPageDefinition> = [
  overviewPage,
  rhythmPage,
  sparkPage,
  friendsPage,
  monthsPage,
  openersPage,
  homePage,
  matePage,
  atPage,
  pokePage,
  echoPage,
  dressPage,
  voicePage,
  qzonePage,
  devicesPage,
  endPage,
];

export function findReportPage(pageId: string): ReportPageDefinition | undefined {
  return reportPages.find((page) => page.manifest.id === pageId);
}

/** 按口径（自然年 / 历史以来）解析单页 manifest，未声明覆盖的字段沿用静态定义。 */
export function resolveReportPageManifest(
  page: ReportPageDefinition,
  year: number,
): ReportPageManifest {
  const override = page.resolveManifest?.(year);
  return override ? { ...page.manifest, ...override } : page.manifest;
}

export {
  overviewPage,
  dressPage,
  sparkPage,
  friendsPage,
  openersPage,
  rhythmPage,
  voicePage,
  homePage,
  atPage,
  pokePage,
  echoPage,
  monthsPage,
  matePage,
  qzonePage,
  devicesPage,
  endPage,
};
