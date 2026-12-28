// 在业务模块加载前读取已有主题快照；正式主题服务随后校准，不写回设置。
(() => {
  const root = document.documentElement;
  let preference = 'system';
  let accent = '';
  let background = '';
  let componentStyle = '';
  let density = '';
  try {
    const server = JSON.parse(localStorage.getItem('weq.sync.v1:server') || '""');
    const snapshot = JSON.parse(localStorage.getItem(`weq.sync.v1:${server}:shared`) || '{}');
    const values = snapshot.values || snapshot;
    preference = values.preference || localStorage.getItem('weq.theme-preference') || 'system';
    accent = values.accent ?? localStorage.getItem('weq.theme-accent') ?? '';
    background = values.background || localStorage.getItem('weq.theme-background') || '';
    componentStyle =
      values.componentStyle || localStorage.getItem('weq.theme-component-style') || '';
    density = values.density || localStorage.getItem('weq.theme-density') || '';
  } catch {
    // 缓存不可读时跟随系统；不阻断首屏。
  }
  try {
    const localAccent = window.weqRemoteThemeAccent ?? window.weqRemoteLinks?.themeAccent?.();
    if (typeof localAccent === 'string' && /^#[\da-f]{6}$/i.test(localAccent)) accent = localAccent;
  } catch {
    // 旧手机壳仍使用共享设置。
  }
  const dark =
    preference === 'dark' ||
    (preference !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  const resolved = dark ? 'dark' : 'light';
  const validAccent =
    typeof accent === 'string' && /^#[\da-f]{6}$/i.test(accent) ? accent.toLowerCase() : '';
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
  root.classList?.toggle?.('dark', dark);
  if (background) root.dataset.background = background;
  if (componentStyle)
    root.dataset.componentStyle = componentStyle === 'minimal' ? 'classic' : componentStyle;
  if (density === 'compact' || density === 'comfortable') root.dataset.density = density;
  if (validAccent) root.style.setProperty('--weq-accent-custom', validAccent);
  try {
    const raw = localStorage.getItem('weq.theme-resolved-vars.v1');
    const cached = raw ? JSON.parse(raw) : null;
    if (
      cached &&
      cached.mode === resolved &&
      (typeof cached.accent === 'string' ? cached.accent.toLowerCase() : '') === validAccent &&
      cached.vars &&
      typeof cached.vars === 'object'
    ) {
      const map = {
        on: '--weq-accent-on',
        ink: '--weq-accent-ink',
        hover: '--weq-accent-hover',
        solid: '--weq-accent-solid',
        solidFg: '--weq-accent-solid-foreground',
        solidHover: '--weq-accent-solid-hover',
      };
      for (const [key, prop] of Object.entries(map)) {
        if (typeof cached.vars[key] === 'string' && cached.vars[key])
          root.style.setProperty(prop, cached.vars[key]);
      }
      if (!background && typeof cached.background === 'string' && cached.background)
        root.dataset.background = cached.background;
      if (!componentStyle && typeof cached.componentStyle === 'string' && cached.componentStyle)
        root.dataset.componentStyle = cached.componentStyle;
      if (!density && (cached.density === 'compact' || cached.density === 'comfortable'))
        root.dataset.density = cached.density;
    }
  } catch {
    // 派生缓存损坏时由业务层重新计算。
  }
})();
