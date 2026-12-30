/**
 * Bootstrap (home) view orchestrator.
 *
 *   1. Native-init gate — if the QQ helper bundle failed to load, show a
 *      blocking error dialog (版本过旧 / 安装损坏) and nothing else.
 *   2. Install warnings — no QQ.exe ⇒ "未检测到 QQ"; no wrapper.node ⇒
 *      "安装损坏"; missing user-data dir is handled inline (pick button);
 *      missing login.db is silent (fallback covers it).
 *   3. Auto-enter — on first load, if a global auto-enter target exists,
 *      silently test its key and enter; on failure drop to the home screen
 *      with an error dialog.
 *   4. 启动探测完成后直接进入账号工作区。
 */

import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { X } from 'lucide-react';
import { resolveEffectiveStartupPage } from '@weq/service/home-settings';
import { trpc, client } from '../trpc/client';
import { useViewState } from '../state/view';
import { useDialog } from '../components/Dialog.shared';
import { BootstrapWindowActions, StartupLogButton } from '../components/BootstrapWindowActions';
import { lazyPanel } from '../lib/lazyPanel';
import { WarmupSplash } from '../components/WarmupSplash';
import { NativeExpiredDialog } from '../components/NativeExpiredDialog';
import { MobileNavigationRuntime } from '../components/MobileNavigationRuntime';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import { runDesktopStartupWarmup, type WarmupProgress } from '../lib/accountWarmup';
import { setWindowLayout } from '../lib/windowLayout';
import { IS_MAC, IS_WEB } from '../lib/target.shared';
import logoUrl from '@resources/brand/logo.png';
const BackupSection = lazy(() =>
  import('../components/settings/BackupSection').then((module) => ({
    default: module.BackupSection,
  })),
);
const SelectScreen = lazyPanel<
  Parameters<typeof import('./bootstrap/SelectScreen').SelectScreen>[0]
>(
  () => import('./bootstrap/SelectScreen').then((module) => ({ default: module.SelectScreen })),
  'startup',
);
let selectScreenPreloaded = false;
function preloadSelectScreen(): Promise<void> {
  if (selectScreenPreloaded) return Promise.resolve();
  return SelectScreen.preload()
    .then(() => {
      selectScreenPreloaded = true;
    })
    .catch(() => {
      selectScreenPreloaded = true;
    });
}
import '../styles/startup-shell.css';
import { WebStartupCache, WEB_STARTUP_CACHE_KEY } from '../lib/webStartupCache';
import { advanceStartup } from '../state/startupProgress';

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function BootstrapView(): ReactElement {
  const queryCache = useContext(WebStartupCache);
  const initialSnapshot = useRef(
    IS_WEB && queryCache?.getQueryData(WEB_STARTUP_CACHE_KEY) === true,
  ).current;
  useEffect(() => {
    if (initialSnapshot)
      queryCache?.removeQueries({ queryKey: WEB_STARTUP_CACHE_KEY, exact: true });
  }, [initialSnapshot, queryCache]);
  const homeStage = useViewState((s) => s.homeStage);
  const setHomeStage = useViewState((s) => s.setHomeStage);
  const goTo = useViewState((s) => s.goTo);
  const setOpenedUin = useViewState((s) => s.setOpenedUin);
  const showError = useDialog((s) => s.showError);
  const utils = trpc.useUtils();
  /** 非 null 时 splash 显示预热进度条（自动进入的第二段）。 */
  const [warmup, setWarmup] = useState<WarmupProgress | null>(null);
  const [backupOpen, setBackupOpen] = useState(false);
  const [selectLoaded, setSelectLoaded] = useState(() => selectScreenPreloaded);
  useEffect(() => {
    if (selectLoaded || homeStage === 'booting') return;
    let active = true;
    void preloadSelectScreen().then(() => {
      if (active) setSelectLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [selectLoaded, homeStage]);

  const useDesktopBootstrap = !IS_WEB && homeStage === 'booting';
  const desktopBootstrap = trpc.startup.desktopBootstrap.useQuery(undefined, {
    enabled: useDesktopBootstrap,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: Infinity,
  });

  const nativeStatus = trpc.bootstrap.nativeStatus.useQuery(undefined, {
    enabled: !useDesktopBootstrap,
    refetchOnWindowFocus: false,
  });
  const nativeErr = useDesktopBootstrap
    ? (desktopBootstrap.data?.native ?? null)
    : (nativeStatus.data ?? null);
  const nativeOk = useDesktopBootstrap
    ? desktopBootstrap.isSuccess && desktopBootstrap.data?.native === null
    : nativeStatus.isSuccess && nativeStatus.data === null;
  const nativeLoading = useDesktopBootstrap ? desktopBootstrap.isLoading : nativeStatus.isLoading;
  useEffect(() => {
    advanceStartup(nativeOk ? 'account' : 'environment');
  }, [nativeOk]);

  const desktopStartup = trpc.bootstrap.desktopStartup.useQuery(undefined, {
    enabled: false,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: Infinity,
  });
  const desktopStartupData = useDesktopBootstrap
    ? desktopBootstrap.data?.startup
    : desktopStartup.data;
  const desktopStartupSuccess = useDesktopBootstrap
    ? desktopBootstrap.isSuccess && desktopBootstrap.data?.native === null
    : desktopStartup.isSuccess;
  const desktopStartupError = useDesktopBootstrap
    ? desktopBootstrap.isError
      ? desktopBootstrap.error
      : null
    : desktopStartup.isError
      ? desktopStartup.error
      : null;

  const currentAccount = trpc.bootstrap.currentAccount.useQuery(undefined, {
    enabled: !useDesktopBootstrap && nativeOk && homeStage === 'booting' && IS_WEB,
    staleTime: initialSnapshot ? 30_000 : 0,
    refetchOnMount: initialSnapshot ? false : 'always',
    refetchOnWindowFocus: false,
    retry: false,
  });
  const currentAccountData = useDesktopBootstrap
    ? (desktopBootstrap.data?.current ?? null)
    : currentAccount.data;
  const currentAccountSuccess = useDesktopBootstrap
    ? desktopStartupSuccess
    : currentAccount.isSuccess;
  const currentAccountError = useDesktopBootstrap
    ? null
    : currentAccount.isError
      ? currentAccount.error
      : null;
  const needsStartup =
    nativeOk &&
    (homeStage !== 'booting' || (IS_WEB && currentAccountSuccess && !currentAccountData));

  const dataAccess = trpc.bootstrap.qqDataAccess.useQuery(undefined, {
    enabled: needsStartup && IS_MAC,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 0,
  });

  const install = trpc.bootstrap.describeInstall.useQuery(undefined, {
    enabled: needsStartup,
    refetchOnWindowFocus: false,
  });
  const configs = trpc.bootstrap.listAccountConfigs.useQuery(undefined, {
    enabled: needsStartup,
    refetchOnWindowFocus: false,
    staleTime: initialSnapshot ? 30_000 : 0,
    refetchOnMount: initialSnapshot ? false : 'always',
  });
  const autoTarget = trpc.bootstrap.getAutoEnter.useQuery(
    { startup: !IS_WEB },
    {
      enabled: needsStartup && IS_WEB,
      refetchOnWindowFocus: false,
    },
  );
  // Remote 的新页面是手机端的一次启动，不受电脑进程的启动快照约束。
  const webSettings = trpc.bootstrap.getSettings.useQuery(undefined, {
    enabled: IS_WEB && nativeOk && homeStage === 'booting',
    staleTime: initialSnapshot ? 30_000 : 0,
    refetchOnMount: initialSnapshot ? false : 'always',
    refetchOnWindowFocus: false,
    retry: false,
  });
  const requestedStartupPage = IS_WEB
    ? webSettings.data?.startupPage
      ? resolveEffectiveStartupPage(webSettings.data.startupPage, webSettings.data.home)
      : undefined
    : desktopStartupData?.page;
  const startupPage =
    requestedStartupPage === 'home' || requestedStartupPage === 'messages'
      ? requestedStartupPage
      : null;

  // 过期弹窗要显示构建/过期时间。健康启动时不查，避免触发原生文件读取。
  const nativeBuildInfo = trpc.bootstrap.getNativeBuildInfo.useQuery(undefined, {
    enabled: nativeErr?.kind === 'expired',
    refetchOnWindowFocus: false,
    staleTime: 0,
  });

  // ---- native-init error dialog (blocking) ----
  // expired 走专有的 NativeExpiredDialog（内嵌更新组件）；missing-runtime 给出运行库安装指引；
  // 真正的组件损坏或篡改才走安装损坏弹窗。
  useEffect(() => {
    if (!nativeErr || nativeErr.kind === 'expired') return;
    if (nativeErr.kind === 'missing-runtime') {
      const isWindows =
        (!IS_WEB &&
          typeof window !== 'undefined' &&
          window.electron?.process.platform === 'win32') ||
        (IS_WEB && typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent));
      showError(
        '缺少系统运行库',
        isWindows
          ? 'QQ 助手组件校验通过，但系统缺少运行依赖库，暂时无法加载。请安装 Microsoft Visual C++ 2015–2022 Redistributable (x64)（aka.ms/vs/17/release/vc_redist.x64.exe）后重启 WeQ；若仍无法启动，可打开日志目录查看缺失模块。'
          : 'QQ 助手组件校验通过，但当前系统缺少运行依赖库，暂时无法加载。请补齐缺失的系统动态库后重启 WeQ，或打开日志目录查看具体报错。',
        { dismissible: false },
      );
      return;
    }
    showError('安装损坏', 'QQ 助手组件已损坏或被篡改，请重新安装或更新后重试。', {
      dismissible: false,
    });
  }, [nativeErr, showError]);

  // ---- install warnings (once) ----
  const installWarned = useRef(false);
  useEffect(() => {
    if (!install.data || installWarned.current) return;
    installWarned.current = true;
    if (!install.data.hasQqExe) {
      showError('未检测到 QQ', '未找到 QQ 安装，请先安装 QQ NT 后重试。');
    } else if (!install.data.hasWrapper) {
      showError('安装损坏', 'QQ 安装可能已损坏或版本不受支持。');
    }
  }, [install.data, showError]);

  // ---- auto-enter (first load) ----
  const booted = useRef(false);
  useEffect(() => {
    if (homeStage !== 'booting' || booted.current) return;
    if (useDesktopBootstrap && desktopBootstrap.isError) {
      booted.current = true;
      setHomeStage('home');
      showError('读取启动状态失败', errMsg(desktopBootstrap.error));
      return;
    }
    if (useDesktopBootstrap && desktopBootstrap.isSuccess && desktopBootstrap.data) {
      // 切到账号页或主窗前把单次握手拿到的状态写入缓存，避免切换后重拉引发闪烁或二次加载态。
      utils.bootstrap?.nativeStatus?.setData?.(undefined, desktopBootstrap.data.native);
      if (desktopBootstrap.data.native === null) {
        utils.bootstrap?.desktopStartup?.setData?.(undefined, desktopBootstrap.data.startup);
        utils.bootstrap?.currentAccount?.setData?.(undefined, desktopBootstrap.data.current);
        if (desktopBootstrap.data.settings !== undefined)
          utils.bootstrap?.getSettings?.setData?.(undefined, desktopBootstrap.data.settings);
        const home = desktopBootstrap.data.home;
        if (home) {
          if (home.install !== undefined)
            utils.bootstrap?.describeInstall?.setData?.(undefined, home.install);
          if (home.configs !== undefined)
            utils.bootstrap?.listAccountConfigs?.setData?.(undefined, home.configs);
          if (home.autoTarget !== undefined)
            utils.bootstrap?.getAutoEnter?.setData?.(undefined, home.autoTarget);
          if (home.dataAccess !== undefined)
            utils.bootstrap?.qqDataAccess?.setData?.(undefined, home.dataAccess);
        }
      }
    }
    if (nativeErr) {
      booted.current = true;
      setHomeStage('home');
      return;
    }
    if (nativeOk) {
      if (!IS_WEB) {
        if (desktopStartupError) {
          booted.current = true;
          setHomeStage('home');
          showError('读取启动状态失败', errMsg(desktopStartupError));
          return;
        }
        if (!desktopStartupSuccess) return;
      }
      if (currentAccountError) {
        booted.current = true;
        setHomeStage('home');
        showError('读取当前账号失败', errMsg(currentAccountError));
        return;
      }
      if (!currentAccountSuccess) return;
      if (IS_WEB) {
        if (!webSettings.isFetched) return;
        if (webSettings.isError) {
          booted.current = true;
          setHomeStage('home');
          showError('读取启动设置失败', errMsg(webSettings.error));
          return;
        }
      }
      if (currentAccountData) {
        // 只接回实际账号，不重开数据库或切号；桌面单次握手已带回配置、本人资料与装扮快照时直接入缓存。
        booted.current = true;
        const uin = currentAccountData.uin;
        const bootConfig = useDesktopBootstrap ? desktopBootstrap.data?.config : undefined;
        const bootProfile = useDesktopBootstrap ? desktopBootstrap.data?.selfProfile : undefined;
        const bootHomeDress = useDesktopBootstrap ? desktopBootstrap.data?.homeDress : undefined;
        if (bootConfig !== undefined)
          utils.account.getAccountConfig.setData?.(undefined, bootConfig);
        if (bootProfile !== undefined)
          utils.account.getSelfProfile?.setData?.(undefined, bootProfile);
        if (bootHomeDress !== undefined)
          utils.account.getHomeDress?.setData?.(undefined, bootHomeDress);
        void (async () => {
          advanceStartup('identity');
          if (
            bootConfig === undefined &&
            (!initialSnapshot || utils.account.getAccountConfig.getData()?.uin !== uin)
          )
            await utils.account.getAccountConfig.fetch();
          // Web 只等待挂载必需配置；桌面端先等待窗口尺寸就位，若单次握手尚未带回本人资料再补读。
          if (!IS_WEB) {
            const layoutReady = setWindowLayout('chat', { wait: true });
            if (bootProfile === undefined) {
              await runDesktopStartupWarmup(utils, (progress) => {
                setWarmup(progress);
                advanceStartup('identity', progress.done / Math.max(1, progress.total));
              });
            }
            await layoutReady;
          }
          useViewState.setState({ startupPage });
          setOpenedUin(uin);
          advanceStartup('workspace');
          goTo('main');
          setHomeStage('home');
        })().catch((error: unknown) => {
          setWarmup(null);
          setHomeStage('home');
          showError('恢复工作区失败', errMsg(error));
        });
        return;
      }
      if (!IS_WEB) {
        // 后台已完成本轮自动进入；未打开或失败都先缩回竖窗并等账号页模块就绪再切出，避免宽窗闪一帧。
        booted.current = true;
        useViewState.setState({ startupPage });
        const errorMessage = desktopStartupData?.error;
        void (async () => {
          await Promise.all([setWindowLayout('home', { wait: true }), preloadSelectScreen()]);
          setSelectLoaded(true);
          setHomeStage('home');
          if (errorMessage) showError('自动进入失败', errorMessage);
        })();
        return;
      }
    }
    if (!nativeOk || !autoTarget.isFetched || !configs.isFetched) return;
    if (IS_MAC && !dataAccess.isFetched) return;
    booted.current = true;
    useViewState.setState({ startupPage });

    const target = autoTarget.data ?? null;
    const cfg = target ? (configs.data ?? []).find((c) => c.configId === target.configId) : null;
    if (
      IS_MAC &&
      !cfg?.static &&
      (dataAccess.isError ||
        dataAccess.data?.status === 'denied' ||
        dataAccess.data?.status === 'error')
    ) {
      setHomeStage('home');
      return;
    }
    if (!target || !cfg) {
      setHomeStage('home');
      return;
    }

    void (async () => {
      try {
        if (cfg.static) {
          // Static (offline) account — no live key gate; re-open from its
          // saved decrypted-db directory.
          if (!cfg.dataDir) throw new Error('该静态账号缺少数据库目录，请重新导入。');
          await client.bootstrap.openStaticAccount.mutate({
            dirPath: cfg.dataDir,
            preview: {
              uin: cfg.uin,
              uid: cfg.uid ?? '',
              displayName: cfg.displayName ?? '',
              avatarUrl: cfg.avatarUrl ?? '',
            },
            ...(cfg.dbKey ? { dbKey: cfg.dbKey } : {}),
            ...(cfg.algos?.['nt_msg.db'] ? { algo: cfg.algos['nt_msg.db'] } : {}),
            ...(cfg.mobile ? { mobile: true } : {}),
          });
        } else {
          const test = await client.bootstrap.testDatabaseKey.mutate({
            uin: cfg.uin,
            dbKey: cfg.dbKey,
          });
          if (!test.success) throw new Error(test.error ?? '数据库密钥不正确');
          await client.bootstrap.openAccount.mutate({
            uin: cfg.uin,
            dbKey: cfg.dbKey,
            algo: test.algo,
            ...(cfg.displayName ? { displayName: cfg.displayName } : {}),
            ...(cfg.avatarUrl ? { avatarUrl: cfg.avatarUrl } : {}),
            ...(cfg.dataDir ? { dataDir: cfg.dataDir } : {}),
          });
        }
        // Web 自动进入不预热全量目录，工作区内按需加载。
        setWindowLayout('chat');

        // Land on 'home' so closing the account later returns to the landing
        // screen rather than re-running the (now consumed) boot splash.
        setHomeStage('home');
        setOpenedUin(cfg.uin);
        advanceStartup('workspace');
        goTo('main');
      } catch (e) {
        // 已经调大过窗口就调回来——失败要落回 home 屏，不能留着 chat 的尺寸。
        setWarmup(null);
        setWindowLayout('home');
        setHomeStage('home');
        showError('自动进入失败', errMsg(e));
      }
    })();
  }, [
    homeStage,
    nativeOk,
    nativeErr,
    useDesktopBootstrap,
    desktopBootstrap.data,
    desktopBootstrap.isSuccess,
    desktopBootstrap.isError,
    desktopBootstrap.error,
    desktopStartupSuccess,
    desktopStartupError,
    desktopStartupData,
    currentAccountSuccess,
    currentAccountError,
    currentAccountData,
    autoTarget.isFetched,
    autoTarget.data,
    startupPage,
    webSettings.isFetched,
    webSettings.isError,
    webSettings.error,
    configs.isFetched,
    configs.data,
    dataAccess.isFetched,
    dataAccess.isError,
    dataAccess.data,
    setHomeStage,
    setOpenedUin,
    goTo,
    showError,
    utils,
    initialSnapshot,
  ]);

  // ---- render ----
  if (nativeErr) {
    if (backupOpen)
      return (
        <BootstrapShell>
          <div className="weq-backup-native">
            <button type="button" className="weq-set-btn" onClick={() => setBackupOpen(false)}>
              <X size={14} />
              返回组件诊断
            </button>
            <Suspense fallback={<WarmupSplash hint="正在加载备份设置" />}>
              <BackupSection />
            </Suspense>
          </div>
        </BootstrapShell>
      );
    return (
      <BootstrapShell ready>
        <Centered>
          <img src={logoUrl} alt="" width={84} height={84} className="opacity-40 grayscale" />
          <p className="mt-4 text-[14px] text-muted-foreground">
            {nativeErr.kind === 'expired'
              ? '组件版本过旧，请更新。'
              : nativeErr.kind === 'missing-runtime'
                ? '缺少系统运行库，请安装运行库后重启。'
                : '组件安装损坏，请重新安装。'}
          </p>
          <div className="mt-3 flex items-center gap-2">
            <button type="button" className="weq-set-btn" onClick={() => setBackupOpen(true)}>
              备份与恢复
            </button>
            {!IS_WEB && nativeErr.kind === 'missing-runtime' ? <StartupLogButton /> : null}
          </div>
        </Centered>
        {nativeErr.kind === 'expired' ? (
          <NativeExpiredDialog
            buildTime={nativeBuildInfo.data?.buildTime ?? null}
            expireTime={nativeBuildInfo.data?.expireTime ?? null}
            onBackup={() => setBackupOpen(true)}
          />
        ) : null}
      </BootstrapShell>
    );
  }

  if (homeStage === 'booting' || nativeLoading) {
    return (
      <BootstrapShell showWindowActions={false} pending>
        <WarmupSplash
          progress={warmup}
          hint={
            !nativeOk
              ? '正在检查启动环境'
              : !IS_WEB && !desktopStartupSuccess
                ? '正在打开账号'
                : '正在准备工作区'
          }
        />
      </BootstrapShell>
    );
  }

  if (!useDesktopBootstrap && nativeStatus.isError) {
    return (
      <BootstrapShell ready>
        <Centered>
          <img src={logoUrl} alt="" width={84} height={84} className="opacity-40 grayscale" />
          <p className="mt-4 text-[14px] text-muted-foreground">读取运行环境状态失败，请重试。</p>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              className="weq-set-btn"
              onClick={() => void nativeStatus.refetch()}
            >
              重试
            </button>
            {!IS_WEB ? <StartupLogButton /> : null}
          </div>
        </Centered>
      </BootstrapShell>
    );
  }

  if (install.isError && !install.data) {
    return (
      <BootstrapShell ready>
        <Centered>
          <img src={logoUrl} alt="" width={84} height={84} className="opacity-40 grayscale" />
          <p className="mt-4 text-[14px] text-muted-foreground">
            读取本地 QQ 安装信息失败，请重试。
          </p>
          <div className="mt-3 flex items-center gap-2">
            <button type="button" className="weq-set-btn" onClick={() => void install.refetch()}>
              重试
            </button>
            {!IS_WEB ? <StartupLogButton /> : null}
          </div>
        </Centered>
      </BootstrapShell>
    );
  }

  if (!install.data || !selectLoaded) {
    return (
      <BootstrapShell showWindowActions={false} pending>
        <WarmupSplash hint="正在加载账号列表" />
      </BootstrapShell>
    );
  }

  return (
    <BootstrapShell ready showWindowActions={false}>
      <SelectScreen
        install={install.data}
        onOpenSettings={() => {
          void window.electron?.ipcRenderer
            .invoke('bootstrap-settings:open')
            .catch((error: unknown) => showError('无法打开设置', errMsg(error)));
        }}
      />
    </BootstrapShell>
  );
}

export function BootstrapShell({
  children,
  showWindowActions = true,
  showRestrictedIndicator = true,
  ready = false,
  pending = false,
}: {
  children: ReactNode;
  showWindowActions?: boolean;
  showRestrictedIndicator?: boolean;
  ready?: boolean;
  pending?: boolean;
}): ReactElement {
  const root = useRef<HTMLElement>(null);
  const singleColumn = useMobileWebLayout();
  return (
    <main
      ref={root}
      className={`weq-home-shell h-screen overflow-hidden font-sans text-foreground${pending ? ' weq-initial-startup' : ''}`}
      data-weq-startup-surface={ready || undefined}
      data-weq-startup-pending={pending || undefined}
      data-weq-startup-page={pending || undefined}
    >
      {ready && (IS_WEB || singleColumn) && <MobileNavigationRuntime root={root} />}
      {showWindowActions && (
        <header className="weq-startup-titlebar">
          <div className="weq-startup-drag" />
          <BootstrapWindowActions showRestrictedIndicator={showRestrictedIndicator} />
        </header>
      )}
      <div className="relative z-10 h-full">{children}</div>
    </main>
  );
}

function Centered({ children }: { children: ReactNode }): ReactElement {
  return <div className="flex h-full flex-col items-center justify-center">{children}</div>;
}
