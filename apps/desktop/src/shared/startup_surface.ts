export type StartupThemeMode = 'light' | 'dark';

export const DEFAULT_STARTUP_ACCENT = '#8b5cf6';

const STARTUP_SURFACE_BACKGROUNDS = {
  qqnt: { light: '#e8e8e8', dark: '#191919' },
  yunli: { light: '#e8e8e8', dark: '#191919' },
  s4u: { light: '#f6f3ec', dark: '#24211b' },
  default: { light: '#fcfcfc', dark: '#0a0a0a' },
} as const;

export function resolveStartupThemeMode(
  preference: unknown,
  systemDark: boolean,
): StartupThemeMode {
  if (preference === 'dark') return 'dark';
  if (preference === 'light') return 'light';
  return systemDark ? 'dark' : 'light';
}

/** 解析建窗与首屏共享底色，与渲染层 `--weq-bg-app` 保持单源一致。 */
export function resolveStartupBackground(mode: StartupThemeMode, componentStyle?: unknown): string {
  const normalized =
    componentStyle === 'minimal'
      ? 'classic'
      : typeof componentStyle === 'string' && componentStyle
        ? componentStyle
        : 'yunli';
  if (normalized === 'yunli' || normalized === 'qqnt')
    return STARTUP_SURFACE_BACKGROUNDS[normalized][mode];
  if (normalized === 's4u') return STARTUP_SURFACE_BACKGROUNDS.s4u[mode];
  return STARTUP_SURFACE_BACKGROUNDS.default[mode];
}
