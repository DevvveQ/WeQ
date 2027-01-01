import {
  Component,
  Suspense,
  lazy,
  useMemo,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { ArrowLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { NAVIGATION_FEATURES } from '@weq/service/feature-catalog/navigation';
import { AnimatedDetails } from '../components/AnimatedDetails';
import { LoadingIndicator } from '../components/LoadingIndicator';
import { APP_NAVIGATION } from '../lib/appNavigation';
import type {
  FeatureExperienceViewId,
  FeatureExperienceViewProps,
} from './FeatureExperiencesHost.shared';
import '../styles/feature-experiences-host.css';

export type {
  FeatureExperienceViewId,
  FeatureExperienceViewProps,
  FeatureGapPreviewTarget,
  FeatureMessageLocateTarget,
} from './FeatureExperiencesHost.shared';
export {
  FEATURE_EXPERIENCE_VIEWS,
  MAIN_VIEW_NAVIGATE_EVENT,
  isFeatureExperienceView,
  requestMainViewNavigation,
} from './FeatureExperiencesHost.shared';

type ExperienceModule = {
  default?: ComponentType<FeatureExperienceViewProps>;
  StarOrbitView?: ComponentType<FeatureExperienceViewProps>;
  MemeMuseumView?: ComponentType<FeatureExperienceViewProps>;
  OnThisDayView?: ComponentType<FeatureExperienceViewProps>;
};

const EXPERIENCE_SPEC: Record<
  FeatureExperienceViewId,
  {
    modulePath: string;
    exportName: keyof ExperienceModule;
  }
> = {
  'star-orbit': {
    modulePath: './star-orbit/StarOrbitView.tsx',
    exportName: 'StarOrbitView',
  },
  'meme-museum': {
    modulePath: './meme-museum/MemeMuseumView.tsx',
    exportName: 'MemeMuseumView',
  },
  'on-this-day': {
    modulePath: './on-this-day/OnThisDayView.tsx',
    exportName: 'OnThisDayView',
  },
};

// 通过 Vite 静态可分析的 glob 自动发现独立页实现：合并前干净兜底，合并后零改动自动懒加载真实组件。
const experienceModuleLoaders = import.meta.glob<ExperienceModule>([
  './star-orbit/StarOrbitView.tsx',
  './meme-museum/MemeMuseumView.tsx',
  './on-this-day/OnThisDayView.tsx',
]);

function ExperienceFallback({
  view,
  onNavigateView,
  onBack,
  backLabel = '返回消息',
}: {
  view: FeatureExperienceViewId;
  onNavigateView?: FeatureExperienceViewProps['onNavigateView'];
  onBack?: () => void;
  backLabel?: string;
}) {
  const Icon = APP_NAVIGATION[view].icon;
  const label = APP_NAVIGATION[view].label;
  const description = NAVIGATION_FEATURES[view].summary ?? '';
  const handleBack = onBack ?? (onNavigateView ? () => onNavigateView('messages') : undefined);
  return (
    <section className="weq-experience-fallback" aria-label={label}>
      <div className="weq-experience-fallback-card">
        <div className="weq-experience-fallback-badge" aria-hidden>
          <Icon size={28} strokeWidth={1.6} />
        </div>
        <div className="weq-experience-fallback-copy">
          <h2>{label}</h2>
          {description ? <p className="weq-experience-fallback-desc">{description}</p> : null}
        </div>
        {handleBack ? (
          <div className="weq-experience-fallback-actions">
            <button type="button" className="weq-set-btn" onClick={handleBack}>
              <ArrowLeft size={15} aria-hidden />
              {backLabel}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function createLazyExperience(view: FeatureExperienceViewId) {
  const spec = EXPERIENCE_SPEC[view];
  const loader = experienceModuleLoaders[spec.modulePath];
  if (!loader) return null;
  return lazy<ComponentType<FeatureExperienceViewProps>>(async () => {
    const mod = await loader();
    const Resolved = mod[spec.exportName] ?? mod.default;
    if (typeof Resolved === 'function') {
      return { default: Resolved };
    }
    return {
      default: (props: FeatureExperienceViewProps) => (
        <ExperienceFallback view={view} onNavigateView={props.onNavigateView} />
      ),
    };
  });
}

const LAZY_EXPERIENCES: Record<
  FeatureExperienceViewId,
  ComponentType<FeatureExperienceViewProps> | null
> = {
  'star-orbit': createLazyExperience('star-orbit'),
  'meme-museum': createLazyExperience('meme-museum'),
  'on-this-day': createLazyExperience('on-this-day'),
};

class ExperienceErrorBoundary extends Component<
  {
    view: FeatureExperienceViewId;
    onNavigateView?: FeatureExperienceViewProps['onNavigateView'];
    onBack?: () => void;
    backLabel?: string;
    children: ReactNode;
  },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 边界内友好回退，不污染全局视图状态。
  }

  override componentDidUpdate(prevProps: { view: FeatureExperienceViewId }) {
    if (prevProps.view !== this.props.view && this.state.error) {
      this.setState({ error: null });
    }
  }

  override render() {
    if (!this.state.error) return this.props.children;
    const label = APP_NAVIGATION[this.props.view].label;
    const handleBack =
      this.props.onBack ??
      (this.props.onNavigateView ? () => this.props.onNavigateView?.('messages') : undefined);
    const backLabel = this.props.backLabel ?? '返回消息';
    return (
      <section className="weq-experience-fallback" role="alert" aria-label={`${label}加载失败`}>
        <div className="weq-experience-fallback-card">
          <div className="weq-experience-fallback-copy">
            <h2>{label}暂时无法展示</h2>
            <p className="weq-experience-fallback-desc">
              页面加载或渲染遇到异常，可重试或{backLabel}。
            </p>
            {this.state.error.message ? (
              <AnimatedDetails className="weq-experience-error-detail">
                <summary className="weq-disclosure-summary">
                  <ChevronRight className="weq-disclosure-chevron" size={14} aria-hidden />
                  技术详情
                </summary>
                <pre>{this.state.error.message}</pre>
              </AnimatedDetails>
            ) : null}
          </div>
          <div className="weq-experience-fallback-actions">
            <button
              type="button"
              className="weq-set-btn weq-set-btn-primary"
              onClick={() => this.setState({ error: null })}
            >
              <RefreshCw size={15} aria-hidden />
              重试加载
            </button>
            {handleBack ? (
              <button type="button" className="weq-set-btn" onClick={handleBack}>
                <ArrowLeft size={15} aria-hidden />
                {backLabel}
              </button>
            ) : null}
          </div>
        </div>
      </section>
    );
  }
}

function ExperienceLoading({ view }: { view: FeatureExperienceViewId }) {
  const label = APP_NAVIGATION[view].label;
  return (
    <div className="weq-experience-loading" role="status" aria-live="polite">
      <LoadingIndicator>正在载入{label}…</LoadingIndicator>
    </div>
  );
}

/**
 * 统一公共外壳宿主：集中懒加载挂载 3 个新独立页，避免 678KB 的 MainView.tsx 继续膨胀。
 */
export function FeatureExperiencesHost({
  view,
  onLocateMessage,
  onOpenGapPreview,
  onOpenConversation,
  onNavigateView,
  onBack,
  backLabel,
}: FeatureExperienceViewProps & {
  view: FeatureExperienceViewId;
  onBack?: () => void;
  backLabel?: string;
}) {
  const LazyView = LAZY_EXPERIENCES[view];
  const viewProps = useMemo<FeatureExperienceViewProps>(
    () => ({
      onLocateMessage,
      onOpenGapPreview,
      onOpenConversation,
      onNavigateView,
    }),
    [onLocateMessage, onOpenGapPreview, onOpenConversation, onNavigateView],
  );

  return (
    <div className="weq-experience-host" data-experience-view={view}>
      <div key={view} className="weq-experience-stage">
        <ExperienceErrorBoundary
          view={view}
          onNavigateView={onNavigateView}
          onBack={onBack}
          backLabel={backLabel}
        >
          {LazyView ? (
            <Suspense fallback={<ExperienceLoading view={view} />}>
              <LazyView {...viewProps} />
            </Suspense>
          ) : (
            <ExperienceFallback
              view={view}
              onNavigateView={onNavigateView}
              onBack={onBack}
              backLabel={backLabel}
            />
          )}
        </ExperienceErrorBoundary>
      </div>
    </div>
  );
}
