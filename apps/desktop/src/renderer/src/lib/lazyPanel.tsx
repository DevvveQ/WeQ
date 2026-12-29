import { lazy, Suspense, useRef, type ComponentType, type ReactNode } from 'react';
import { PanelLoading } from '../components/LoadingIndicator';
import { reportRemoteStartupImportFailure } from './remoteStartup';

/** 导航意图与真正打开复用同一次模块请求；预热只加载代码，不发业务查询。 */
export function lazyPanel<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  // inline 只用于调用点已有可见容器；弹窗和独立页应提供自己的外壳。
  fallback: 'startup' | 'inline' | ((props: Props) => ReactNode),
) {
  let pending: ReturnType<typeof load> | undefined;
  let Resolved: ComponentType<Props> | undefined;
  const module = () => {
    pending ??= load()
      .then((loaded) => {
        Resolved = loaded.default;
        return loaded;
      })
      .catch((error: unknown) => {
        pending = undefined;
        if (fallback === 'startup') reportRemoteStartupImportFailure();
        throw error;
      });
    return pending;
  };
  const Component = lazy(module);
  return Object.assign(
    function DeferredPanel(props: Props) {
      // 预热已完成时首帧直接同步渲染，避免 React.lazy 再抛一次已结算 Promise 闪出空白占位；
      // 首次经 React.lazy 挂载的实例在生命周期内保持同一元素类型，避免父级重渲染触发卸载重挂。
      const syncTargetRef = useRef<ComponentType<Props> | undefined>(Resolved);
      const SyncTarget = syncTargetRef.current;
      if (SyncTarget) return <SyncTarget {...props} />;
      return (
        <Suspense
          fallback={
            typeof fallback === 'function' ? (
              fallback(props)
            ) : fallback === 'startup' || fallback === 'inline' ? (
              <PanelLoading startup={fallback === 'startup'} />
            ) : null
          }
        >
          <Component {...props} />
        </Suspense>
      );
    },
    {
      preload: async () => {
        await module();
      },
    },
  );
}

/** 已加载的页面保留现场；离开仍在加载的页面时，不再让它的等待或失败影响当前页。 */
export function lazyRetainedPanel<Props extends { active?: boolean }>(
  load: () => Promise<{ default: ComponentType<Props> }>,
) {
  let loaded = false;
  const Panel = lazyPanel<Props>(
    async () => {
      const result = await load();
      loaded = true;
      return result;
    },
    ({ active }) => (active !== false ? <PanelLoading /> : null),
  );
  return Object.assign(
    function RetainedPanel(props: Props) {
      return loaded || props.active !== false ? <Panel {...props} /> : null;
    },
    { preload: Panel.preload },
  );
}
