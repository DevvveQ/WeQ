// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const rendererRoot = resolve(import.meta.dirname, '../src/renderer/src');
const assetsDir = resolve(rendererRoot, 'assets/starrail');
const cssPath = resolve(rendererRoot, 'styles/starrail-appearance.css');

describe('星穹铁道主题资源合规与矢量完整性', () => {
  it('不再包含商用字体、位图素材或内嵌栅格的 SVG', () => {
    const files = readdirSync(assetsDir).sort();
    expect(files).toEqual(['bubble-frame.svg', 'hud-corner.svg', 'hud-tip.svg']);
    for (const file of files) {
      const content = readFileSync(resolve(assetsDir, file), 'utf8');
      expect(content, `${file} 应为纯矢量 SVG`).toContain('<svg');
      expect(content, `${file} 不得内嵌位图`).not.toMatch(/<image\b|data:image\/|base64,/i);
    }
  });

  it('starrail-appearance.css 不再声明 @font-face 或引用已移除的专有素材，且全部资产引用有效', () => {
    const css = readFileSync(cssPath, 'utf8');
    expect(css).not.toMatch(/@font-face\b/i);
    expect(css).not.toMatch(/StarRailFont|img_header|bubbleStyle4|icon_tip/i);
    const refs = [...css.matchAll(/url\(['"]?\.\.\/assets\/starrail\/([^'")]+)['"]?\)/g)].map(
      (match) => match[1],
    );
    expect(refs.length).toBeGreaterThanOrEqual(4);
    const existing = new Set(readdirSync(assetsDir));
    for (const ref of refs) {
      expect(existing.has(ref!), `缺少 StarRail 资源文件 ${ref}`).toBe(true);
    }
  });
});
