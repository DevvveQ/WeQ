import type { MainView } from '../../im-template/template/types';
import type {
  FeatureExperienceViewProps,
  FeatureGapPreviewTarget,
  FeatureMessageLocateTarget,
} from '../FeatureExperiencesHost.shared';

/** 复用 `FeatureExperiencesHost.shared.ts` 的定位目标契约。 */
export type StarOrbitLocateTarget = FeatureMessageLocateTarget;

/** 复用 `FeatureExperiencesHost.shared.ts` 的只读预览目标契约。 */
export type StarOrbitGapPreviewTarget = FeatureGapPreviewTarget;

export type StarOrbitNavigableView = MainView;

/** 复用 `FeatureExperienceViewProps` 独立页 Props 契约。 */
export type StarOrbitViewProps = FeatureExperienceViewProps;

export type StarOrbitFilterKind = 'all' | 'c2c' | 'group';

export type StarOrbitPlaybackSpeed = 0.5 | 1 | 2 | 4;

export interface StarOrbitRecordingOverlay {
  active: boolean;
  title: string;
  monthLabel: string;
  statsLine: string;
  progress: number;
}
