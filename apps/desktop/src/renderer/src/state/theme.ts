import { create } from 'zustand';
import { changePreference, preferenceValue, PREFERENCES_CHANGED } from '../lib/clientPreferences';
import { accentColors, normalizeHex } from '../../../shared/theme_colors';
import { useStartupProgress } from './startupProgress';
import '../styles/component-appearance.css';
import '../styles/qqnt-appearance.css';
import '../styles/retro-appearance.css';
import '../styles/form-controls.css';
import '../styles/yunli-appearance.css';
import '../styles/liuli-appearance.css';
import '../styles/s4u-appearance.css';
import '../styles/starrail-appearance.css';
import '../styles/telegram-appearance.css';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ThemeResolved = 'light' | 'dark';
export type ThemeBackground = 'plain' | 'paper' | 'grid' | 'dots' | 'wash' | 'telegram';
export const componentStyles = [
  { value: 'qqnt', label: 'QQ NT' },
  { value: 'yunli', label: '云离' },
  { value: 'classic', label: '简约' },
  { value: 'retro', label: '立体' },
  { value: 'liuli', label: '琉璃' },
  { value: 's4u', label: 'S4U' },
  { value: 'starrail', label: '星穹铁道' },
  { value: 'telegram', label: '电报' },
] as const;
export type ThemeComponentStyle = (typeof componentStyles)[number]['value'];
export type ThemeDensity = 'comfortable' | 'compact';
export const DEFAULT_THEME_SETTINGS = {
  preference: 'system',
  accent: '#8b5cf6',
  background: 'dots',
  componentStyle: 'yunli',
  density: 'comfortable',
} as const;

const storageKeys = {
  preference: 'weq.theme-preference',
  accent: 'weq.theme-accent',
  background: 'weq.theme-background',
  componentStyle: 'weq.theme-component-style',
  density: 'weq.theme-density',
  resolvedVars: 'weq.theme-resolved-vars.v1',
} as const;

function nativeThemeAccent(): string | undefined {
  const shell = window as Window & {
    weqRemoteThemeAccent?: string;
    weqRemoteLinks?: { themeAccent?: () => string };
  };
  try {
    return shell.weqRemoteThemeAccent ?? shell.weqRemoteLinks?.themeAccent?.();
  } catch {
    return undefined;
  }
}

type ThemeState = {
  preference: ThemePreference;
  resolved: ThemeResolved;
  /** Free-form user accent (hex). Empty -> falls back to the preset --weq-accent. */
  accent: string;
  background: ThemeBackground;
  componentStyle: ThemeComponentStyle;
  density: ThemeDensity;
  initialized: boolean;
  nativeAccentSettings: boolean;
  setPreference: (preference: ThemePreference) => void;
  setAccent: (accent: string) => void;
  setBackground: (background: ThemeBackground) => void;
  setComponentStyle: (componentStyle: ThemeComponentStyle) => void;
  setDensity: (density: ThemeDensity) => void;
  syncResolved: () => void;
  hydrate: () => void;
};

function isThemePreference(value: string | null): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

function isThemeResolved(value: string | undefined): value is ThemeResolved {
  return value === 'light' || value === 'dark';
}

function isThemeBackground(value: string | null): value is ThemeBackground {
  return (
    value === 'plain' ||
    value === 'paper' ||
    value === 'grid' ||
    value === 'dots' ||
    value === 'wash' ||
    value === 'telegram'
  );
}

function isThemeComponentStyle(value: string | null): value is ThemeComponentStyle {
  return componentStyles.some((option) => option.value === value);
}

function readDensity(): ThemeDensity {
  try {
    return preferenceValue(
      'density',
      window.localStorage.getItem(storageKeys.density) ?? 'comfortable',
    ) === 'compact'
      ? 'compact'
      : DEFAULT_THEME_SETTINGS.density;
  } catch {
    return DEFAULT_THEME_SETTINGS.density;
  }
}

function readPreference(): ThemePreference {
  try {
    const value = preferenceValue(
      'preference',
      window.localStorage.getItem(storageKeys.preference) ?? 'system',
    );
    return isThemePreference(value) ? value : DEFAULT_THEME_SETTINGS.preference;
  } catch {
    return DEFAULT_THEME_SETTINGS.preference;
  }
}

function readAccent(): string {
  try {
    return preferenceValue(
      'accent',
      window.localStorage.getItem(storageKeys.accent) ?? DEFAULT_THEME_SETTINGS.accent,
    );
  } catch {
    return DEFAULT_THEME_SETTINGS.accent;
  }
}

function readBackground(): ThemeBackground {
  try {
    const value = preferenceValue(
      'background',
      window.localStorage.getItem(storageKeys.background) ?? DEFAULT_THEME_SETTINGS.background,
    );
    return isThemeBackground(value) ? value : DEFAULT_THEME_SETTINGS.background;
  } catch {
    return DEFAULT_THEME_SETTINGS.background;
  }
}

function readComponentStyle(): ThemeComponentStyle {
  try {
    const value = preferenceValue(
      'componentStyle',
      window.localStorage.getItem(storageKeys.componentStyle) ??
        DEFAULT_THEME_SETTINGS.componentStyle,
    );
    // 旧设备与备份仍可能同步旧「简约」；合并后沿用经典预设的标识。
    if (value === 'minimal') return 'classic';
    return isThemeComponentStyle(value) ? value : DEFAULT_THEME_SETTINGS.componentStyle;
  } catch {
    return DEFAULT_THEME_SETTINGS.componentStyle;
  }
}

function resolvePreference(preference: ThemePreference): ThemeResolved {
  if (preference === 'system') {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return preference;
}

function readInitialResolved(): ThemeResolved {
  if (typeof document !== 'undefined') {
    const domTheme = document.documentElement?.dataset?.theme;
    if (isThemeResolved(domTheme)) return domTheme;
  }
  return resolvePreference(readPreference());
}

function applyTheme({
  preference,
  accent,
  background,
  componentStyle,
  density,
}: {
  preference: ThemePreference;
  accent: string;
  background: ThemeBackground;
  componentStyle: ThemeComponentStyle;
  density: ThemeDensity;
}): ThemeResolved {
  const resolved = resolvePreference(preference);
  const appliedAccent = normalizeHex(nativeThemeAccent()) ?? accent;
  const colors = accentColors(appliedAccent, resolved);
  const root = document.documentElement;
  root.dataset.themePreference = preference;
  root.dataset.theme = resolved;
  root.dataset.background = background;
  root.dataset.componentStyle = componentStyle;
  root.dataset.density = density;
  root.classList.toggle('dark', resolved === 'dark');
  root.style.colorScheme = resolved;
  root.style.setProperty('--weq-accent-custom', appliedAccent);
  root.style.setProperty('--weq-accent-on', colors.onAccent);
  root.style.setProperty('--weq-accent-ink', colors.ink);
  root.style.setProperty('--weq-accent-hover', colors.hover);
  root.style.setProperty('--weq-accent-solid', colors.solid);
  root.style.setProperty('--weq-accent-solid-foreground', colors.onSolid);
  root.style.setProperty('--weq-accent-solid-hover', colors.solidHover);
  persist(
    storageKeys.resolvedVars,
    JSON.stringify({
      mode: resolved,
      accent: appliedAccent,
      background,
      componentStyle,
      density,
      vars: {
        on: colors.onAccent,
        ink: colors.ink,
        hover: colors.hover,
        solid: colors.solid,
        solidFg: colors.onSolid,
        solidHover: colors.solidHover,
      },
    }),
  );
  // Keep the built-in QQ 频道 / QQ 空间 browsers' 深/浅 mode in lockstep with WeQ.
  // Safe when no such window is open; the bridge may be absent in non-electron
  // contexts (tests), hence the optional chaining.
  try {
    window.weq?.setWindowTheme?.(resolved, componentStyle);
    window.weq?.channel?.setTheme?.(preference);
    window.weq?.qzone?.setTheme?.(preference);
    // The 每日推文 ARK 封面 / 跳转页 render in the main process (no localStorage),
    // so push the effective accent + resolved 深/浅 for them to follow.
    window.weq?.weqAssistant?.setTheme?.({ accent: colors.accent, mode: resolved });
    const remoteShell = window as Window & {
      weqRemoteLinks?: { themeMode?: (mode: string) => void };
      webkit?: { messageHandlers?: { weqShell?: { postMessage: (value: unknown) => void } } };
    };
    remoteShell.weqRemoteLinks?.themeMode?.(resolved);
    remoteShell.webkit?.messageHandlers?.weqShell?.postMessage({ themeMode: resolved });
  } catch {}
  return resolved;
}

function persist(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {}
}

/* ── 深浅模式切换的「扩散」动画 ────────────────────────────────────────
 * 用 View Transitions API 把切主题的那一帧冻结成新旧两张快照，再让新快照以
 * 点击点为圆心做圆形 clip-path 铺开（CSS 见 styles/index.css）。Chromium
 * 111+ 可用；不支持或用户开启「减少动态效果」时直接切，不留副作用。 */

const rippleClass = 'weq-theme-ripple';
/** 扩散时长按半径缩放，夹在这一区间内，近处不拖沓、远处不赶。 */
const rippleMinMs = 420;
const rippleMaxMs = 700;

/** 最近一次指针落点，作为扩散圆心；键盘触发等场景回落到视口中心。 */
let lastPointer: { x: number; y: number } | null = null;
let pointerTracked = false;
let pointerCleanup: (() => void) | null = null;
/** 递增序号：连续快切时只让最后一次的收尾清掉 ripple class。 */
let rippleSeq = 0;
let preferenceRevision = 0;

function ensurePointerTracking() {
  if (pointerTracked) return;
  pointerTracked = true;
  const onPointerDown = (event: PointerEvent) => {
    lastPointer = { x: event.clientX, y: event.clientY };
  };
  window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  pointerCleanup = () => {
    window.removeEventListener('pointerdown', onPointerDown, { capture: true });
  };
}

function canRunThemeRipple(): boolean {
  const viewDocument = document as unknown as {
    startViewTransition?: (callback: () => void) => { finished: Promise<void> };
  };
  if (typeof viewDocument.startViewTransition !== 'function') return false;
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function runThemeRipple(commit: () => void) {
  const viewDocument = document as unknown as {
    startViewTransition: (callback: () => void) => {
      ready?: Promise<void>;
      updateCallbackDone?: Promise<void>;
      finished: Promise<void>;
    };
  };
  const root = document.documentElement;
  const x = lastPointer?.x ?? window.innerWidth / 2;
  const y = lastPointer?.y ?? window.innerHeight / 2;
  // 半径取圆心到最远那个角的距离，否则边角会残留上一套主题。
  const radius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );
  const duration = Math.round(Math.min(rippleMaxMs, Math.max(rippleMinMs, radius * 0.32)));
  root.style.setProperty('--weq-theme-ripple-x', `${x}px`);
  root.style.setProperty('--weq-theme-ripple-y', `${y}px`);
  root.style.setProperty('--weq-theme-ripple-r', `${radius}px`);
  root.style.setProperty('--weq-theme-ripple-duration', `${duration}ms`);
  root.classList.add(rippleClass);
  const seq = ++rippleSeq;
  try {
    const transition = viewDocument.startViewTransition(commit);
    // Chromium 156 在连续切换主题抢占旧过渡时会分别 reject ready / updateCallbackDone / finished。
    transition.ready?.catch(() => {});
    transition.updateCallbackDone?.catch(() => {});
    transition.finished
      .catch(() => {})
      .then(() => {
        if (seq === rippleSeq) root.classList.remove(rippleClass);
      });
  } catch {
    if (seq === rippleSeq) root.classList.remove(rippleClass);
    commit();
  }
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  ...DEFAULT_THEME_SETTINGS,
  preference: readPreference(),
  resolved: readInitialResolved(),
  initialized: false,
  nativeAccentSettings: false,
  setPreference: (preference) => {
    const { resolved } = get();
    const revision = ++preferenceRevision;
    const commit = () => {
      if (revision !== preferenceRevision) return;
      const { accent, background, componentStyle, density } = get();
      const nextResolved = applyTheme({ preference, accent, background, componentStyle, density });
      persist(storageKeys.preference, preference);
      set({
        preference,
        resolved: nextResolved,
        initialized: true,
      });
      void changePreference('preference', preference);
    };
    // 只有明暗真的变了才值得播动画；选「跟随系统」而结果不变时安静地记下偏好。
    if (resolvePreference(preference) === resolved || !canRunThemeRipple()) {
      commit();
      return;
    }
    runThemeRipple(commit);
  },
  setAccent: (input) => {
    const accent = normalizeHex(input) ?? '';
    const { preference, background, componentStyle, density } = get();
    const resolved = applyTheme({ preference, accent, background, componentStyle, density });
    persist(storageKeys.accent, accent);
    set({ accent, resolved, initialized: true });
    void changePreference('accent', accent);
  },
  setBackground: (background) => {
    const { preference, accent, componentStyle, density } = get();
    const resolved = applyTheme({ preference, accent, background, componentStyle, density });
    persist(storageKeys.background, background);
    set({ background, resolved, initialized: true });
    void changePreference('background', background);
  },
  setComponentStyle: (componentStyle) => {
    const { preference, accent, background, density } = get();
    const resolved = applyTheme({ preference, accent, background, componentStyle, density });
    persist(storageKeys.componentStyle, componentStyle);
    set({ componentStyle, resolved, initialized: true });
    void changePreference('componentStyle', componentStyle);
  },
  setDensity: (density) => {
    const { preference, accent, background, componentStyle } = get();
    const resolved = applyTheme({ preference, accent, background, componentStyle, density });
    persist(storageKeys.density, density);
    set({ density, resolved, initialized: true });
    void changePreference('density', density);
  },
  syncResolved: () => {
    const { preference, accent, background, componentStyle, density } = get();
    const resolved = applyTheme({ preference, accent, background, componentStyle, density });
    set({ resolved });
  },
  hydrate: () => {
    const revision = ++preferenceRevision;
    const prev = get();
    const preference = readPreference();
    const accent = normalizeHex(readAccent()) ?? '';
    const background = readBackground();
    const componentStyle = readComponentStyle();
    const density = readDensity();
    const resolved = resolvePreference(preference);
    const commit = () => {
      if (revision !== preferenceRevision) return;
      applyTheme({ preference, accent, background, componentStyle, density });
      persist(storageKeys.preference, preference);
      persist(storageKeys.accent, accent);
      persist(storageKeys.background, background);
      persist(storageKeys.componentStyle, componentStyle);
      persist(storageKeys.density, density);
      set({
        preference,
        resolved,
        accent,
        background,
        componentStyle,
        density,
        initialized: true,
        nativeAccentSettings: nativeThemeAccent() !== undefined,
      });
    };
    if (
      prev.initialized &&
      prev.resolved !== resolved &&
      !useStartupProgress.getState().active &&
      canRunThemeRipple()
    ) {
      runThemeRipple(commit);
      return;
    }
    commit();
  },
}));

let preferencesCleanup: (() => void) | null = null;
let remoteAccentCleanup: (() => void) | null = null;
let systemCleanup: (() => void) | null = null;
let hydrated = false;

function setupSystemListener(onChange: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  if (typeof media?.addEventListener !== 'function') {
    return () => {};
  }
  const handler = () => onChange();
  media.addEventListener('change', handler);
  return () => media.removeEventListener('change', handler);
}

export function disposeThemeListeners() {
  pointerCleanup?.();
  pointerCleanup = null;
  pointerTracked = false;
  preferencesCleanup?.();
  preferencesCleanup = null;
  remoteAccentCleanup?.();
  remoteAccentCleanup = null;
  systemCleanup?.();
  systemCleanup = null;
  hydrated = false;
}

export function ensureThemeInitialized() {
  if (hydrated) return;
  hydrated = true;

  ensurePointerTracking();

  const store = useThemeStore.getState();
  store.hydrate();

  const onPreferencesChanged = () => useThemeStore.getState().hydrate();
  window.addEventListener(PREFERENCES_CHANGED, onPreferencesChanged);
  preferencesCleanup = () => window.removeEventListener(PREFERENCES_CHANGED, onPreferencesChanged);

  const onRemoteAccent = () => useThemeStore.getState().syncResolved();
  window.addEventListener('weq-remote-theme-accent', onRemoteAccent);
  remoteAccentCleanup = () => window.removeEventListener('weq-remote-theme-accent', onRemoteAccent);

  if (systemCleanup) {
    systemCleanup();
    systemCleanup = null;
  }

  systemCleanup = setupSystemListener(() => {
    const current = useThemeStore.getState();
    if (current.preference !== 'system') return;
    current.syncResolved();
  });
}

if (import.meta.hot) {
  if (import.meta.hot.data?.wasHydrated) {
    ensureThemeInitialized();
  }
  import.meta.hot.dispose((data) => {
    data.wasHydrated = hydrated;
    disposeThemeListeners();
  });
}
