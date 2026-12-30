import { Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron';
import { nativeMenuLabels } from './application_menu';
import { resolveResource } from './resource';

export interface TrayAccountWindow {
  label: string;
  click: () => void;
}

const trayRefreshers = new WeakMap<Tray, () => void>();

export function refreshSystemTrayMenu(tray: Tray | null): void {
  if (!tray) return;
  trayRefreshers.get(tray)?.();
}

export function createSystemTray({
  locale,
  openMainWindow,
  newWindow,
  restart,
  quit,
  listAccountWindows,
  title = 'WeQ',
  platform = process.platform,
}: {
  locale: string;
  openMainWindow: () => void;
  newWindow: () => void;
  restart: () => void;
  quit: () => void;
  listAccountWindows?: () => TrayAccountWindow[];
  title?: string;
  platform?: NodeJS.Platform;
}): Tray {
  const labels = nativeMenuLabels(locale);
  const iconPath = resolveResource('brand', 'logo.png');
  if (!iconPath) throw new Error('找不到 WeQ 托盘图标');
  const source = nativeImage.createFromPath(iconPath);
  if (source.isEmpty()) throw new Error('无法读取 WeQ 托盘图标');
  const image =
    platform === 'darwin' ? nativeImage.createEmpty() : source.resize({ width: 16, height: 16 });
  if (platform === 'darwin') {
    // 品牌图有不透明圆形底色，不能当只按 alpha 渲染的单色模板。
    for (const scaleFactor of [1, 2]) {
      const size = 18 * scaleFactor;
      image.addRepresentation({
        scaleFactor,
        buffer: source.resize({ width: size, height: size }).toPNG(),
      });
    }
  }
  const buildMenu = () => {
    const windows = listAccountWindows?.() ?? [];
    const items: MenuItemConstructorOptions[] = [
      { label: labels.showWindow, click: openMainWindow },
      { label: labels.newWindow, click: newWindow },
      { type: 'separator' },
      ...(windows.length
        ? [
            ...windows.map(({ label, click }) => ({
              label: label.replace(/&/g, '&&'),
              click,
            })),
            { type: 'separator' as const },
          ]
        : []),
      { label: labels.restart, click: restart },
      { label: labels.quit, click: quit },
    ];
    return Menu.buildFromTemplate(items);
  };
  let menu = buildMenu();
  const tray = new Tray(image);
  tray.setToolTip(title);
  // macOS 的 setContextMenu 会接管左键点击；仅在右键事件中手动弹出。
  if (platform === 'darwin') {
    tray.on('right-click', () => {
      if (listAccountWindows) menu = buildMenu();
      tray.popUpContextMenu(menu);
    });
  } else {
    tray.setContextMenu(menu);
    trayRefreshers.set(tray, () => {
      if (tray.isDestroyed?.()) return;
      menu = buildMenu();
      tray.setContextMenu(menu);
    });
  }
  tray.on('click', openMainWindow);
  tray.on('double-click', openMainWindow);
  return tray;
}
