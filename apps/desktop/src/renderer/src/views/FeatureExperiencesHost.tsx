import {
  Component,
  Suspense,
  lazy,
  useMemo,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { ArrowLeft, CalendarHeart, Orbit, RotateCcw, Sticker } from 'lucide-react';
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
    tagline: string;
    description: string;
    icon: typeof Orbit;
  }
> = {
  'star-orbit': {
    modulePath: './star-orbit/StarOrbitView.tsx',
    exportName: 'StarOrbitView',
    tagline: '深空星盘延时摄影',
    description: '按月回看好友与群聊的互动轨迹与高频词演化，模块合入后将自动启用。',
    icon: Orbit,
  },
  'meme-museum': {
    modulePath: './meme-museum/MemeMuseumView.tsx',
    exportName: 'MemeMuseumView',
    tagline: '梗起源考古馆',
    description:
      '增量扫描收录表情与高频复用梗图，追踪首发人、首发群与跨群扩散链，模块合入后将自动启用。',
    icon: Sticker,
  },
  'on-this-day': {
    modulePath: './on-this-day/OnThisDayView.tsx',
    exportName: 'OnThisDayView',
    tagline: '跨年时光胶囊',
    description: '按北京时间回看历史同日聊天记忆，支持随机穿越一天盲盒，模块合入后将自动启用。',
    icon: CalendarHeart,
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
}: {
  view: FeatureExperienceViewId;
  onNavigateView?: FeatureExperienceViewProps['onNavigateView'];
}) {
  const spec = EXPERIENCE_SPEC[view];
  const Icon = spec.icon;
  const label = APP_NAVIGATION[view].label;
  return (
    <section className="weq-experience-fallback" aria-label={label}>
      <div className="weq-experience-fallback-card">
        <div className="weq-experience-fallback-badge" aria-hidden>
          <Icon size={28} strokeWidth={1.6} />
        </div>
        <div className="weq-experience-fallback-copy">
          <p className="weq-experience-fallback-eyebrow">{spec.tagline}</p>
          <h2>{label}</h2>
          <p className="weq-experience-fallback-desc">{spec.description}</p>
        </div>
        {onNavigateView ? (
          <div className="weq-experience-fallback-actions">
            <button
              type="button"
              className="weq-set-btn"
              onClick={() => onNavigateView('messages')}
            >
              <ArrowLeft size={15} aria-hidden />
              返回消息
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
    return (
      <section className="weq-experience-fallback" role="alert" aria-label={`${label}加载失败`}>
        <div className="weq-experience-fallback-card">
          <div className="weq-experience-fallback-copy">
            <h2>{label}暂时无法展示</h2>
            <p className="weq-experience-fallback-desc">{this.state.error.message}</p>
          </div>
          <div className="weq-experience-fallback-actions">
            <button
              type="button"
              className="weq-set-btn weq-set-btn-primary"
              onClick={() => this.setState({ error: null })}
            >
              <RotateCcw size={15} aria-hidden />
              重试加载
            </button>
            {this.props.onNavigateView ? (
              <button
                type="button"
                className="weq-set-btn"
                onClick={() => this.props.onNavigateView?.('messages')}
              >
                <ArrowLeft size={15} aria-hidden />
                返回消息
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
      <div className="weq-experience-loading-dot" aria-hidden />
      <span>正在载入{label}…</span>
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
}: FeatureExperienceViewProps & {
  view: FeatureExperienceViewId;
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
      <ExperienceErrorBoundary view={view} onNavigateView={onNavigateView}>
        {LazyView ? (
          <Suspense fallback={<ExperienceLoading view={view} />}>
            <LazyView {...viewProps} />
          </Suspense>
        ) : (
          <ExperienceFallback view={view} onNavigateView={onNavigateView} />
        )}
      </ExperienceErrorBoundary>
    </div>
  );
}
