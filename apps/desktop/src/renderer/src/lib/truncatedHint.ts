const EXCLUDED_AUTO_TAGS = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'CANVAS',
  'VIDEO',
  'AUDIO',
  'IMG',
  'SVG',
  'IFRAME',
  'BODY',
  'HTML',
]);

const SKIPPED_TEXT_TAGS = new Set(['SVG', 'STYLE', 'SCRIPT', 'TEMPLATE']);

function isClippedOverflow(value: string): boolean {
  const normalized = value.trim();
  return normalized === 'hidden' || normalized === 'clip';
}

function isFlexOrGridContainer(display: string): boolean {
  const normalized = display.trim();
  return (
    normalized === 'flex' ||
    normalized === 'inline-flex' ||
    normalized === 'grid' ||
    normalized === 'inline-grid'
  );
}

function isEllipsisTextOverflow(style: CSSStyleDeclaration): boolean {
  const value = (style.textOverflow || style.getPropertyValue('text-overflow') || '').trim();
  return value.includes('ellipsis');
}

function hasPositiveLineClamp(style: CSSStyleDeclaration): boolean {
  const raw = (
    style.getPropertyValue('-webkit-line-clamp') ||
    style.getPropertyValue('line-clamp') ||
    (style as CSSStyleDeclaration & { webkitLineClamp?: string }).webkitLineClamp ||
    ''
  ).trim();
  if (!raw || raw === 'none') return false;
  const lines = Number.parseInt(raw, 10);
  return Number.isFinite(lines) && lines > 0;
}

function collectReadableText(node: Node, parts: string[]): void {
  if (node.nodeType === 3) {
    if (node.nodeValue) parts.push(node.nodeValue);
    return;
  }
  if (node.nodeType !== 1) return;
  const element = node as Element;
  const tag = element.tagName.toUpperCase();
  if (SKIPPED_TEXT_TAGS.has(tag)) return;
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return;
  if (tag === 'IMG') {
    const alt = element.getAttribute('alt')?.trim();
    if (alt) parts.push(alt);
    return;
  }
  for (const child of element.childNodes) {
    collectReadableText(child, parts);
  }
}

/** 提取元素对用户可见的可读文本（包含内联表情图片的 alt，跳过隐藏节点与装饰 SVG）。 */
export function extractReadableText(element: Element): string {
  const parts: string[] = [];
  collectReadableText(element, parts);
  return parts.join('').trim();
}

export function containsNormalizedText(container: string, target: string): boolean {
  const normalizedContainer = container.replace(/\s+/g, ' ').trim();
  const normalizedTarget = target.replace(/\s+/g, ' ').trim();
  return Boolean(normalizedTarget) && normalizedContainer.includes(normalizedTarget);
}

type RenderWindow = Window & typeof globalThis;

/** 判断节点本身是否处于 CSS 文本截断态（单行 ellipsis 或多行 line-clamp），用于无 title 的自动补全提示。 */
export function isTextTruncatedElement(element: Element, win: RenderWindow): boolean {
  if (!(element instanceof win.HTMLElement)) return false;
  if (EXCLUDED_AUTO_TAGS.has(element.tagName.toUpperCase())) return false;
  if (
    element.isContentEditable ||
    element.closest(
      '[contenteditable=""], [contenteditable="true"], [role="tooltip"], .weq-hover-tooltip',
    )
  ) {
    return false;
  }

  const overflowsX = element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1;
  const overflowsY = element.clientHeight > 0 && element.scrollHeight > element.clientHeight + 1;
  if (!overflowsX && !overflowsY) return false;

  const style = win.getComputedStyle(element);
  const overflowX = style.overflowX || style.overflow;
  const overflowY = style.overflowY || style.overflow;

  const horizontalEllipsis =
    overflowsX &&
    isClippedOverflow(overflowX) &&
    isEllipsisTextOverflow(style) &&
    !isFlexOrGridContainer(style.display);
  const verticalClamp = overflowsY && isClippedOverflow(overflowY) && hasPositiveLineClamp(style);

  return horizontalEllipsis || verticalClamp;
}

/**
 * 判断带显式 title 的节点是否存在视觉截断：
 * 除节点自身溢出外，还覆盖「外层挂 title、内层文本子元素负责 ellipsis」
 * （如 OnlineStatus 胶囊、表格单元格等）以及「内联元素被紧邻裁剪容器截断」的情形。
 */
export function hasTruncatedContent(element: Element, win: RenderWindow): boolean {
  if (!(element instanceof win.HTMLElement)) return false;
  if (
    element.scrollWidth > element.clientWidth + 1 ||
    element.scrollHeight > element.clientHeight + 1
  ) {
    return true;
  }

  for (const child of element.querySelectorAll('*')) {
    if (!(child instanceof win.HTMLElement)) continue;
    const overflowsX = child.scrollWidth > child.clientWidth + 1;
    const overflowsY = child.scrollHeight > child.clientHeight + 1;
    if (!overflowsX && !overflowsY) continue;
    if (!extractReadableText(child)) continue;
    const style = win.getComputedStyle(child);
    const overflowX = style.overflowX || style.overflow;
    const overflowY = style.overflowY || style.overflow;
    if (
      (overflowsX && isClippedOverflow(overflowX)) ||
      (overflowsY && isClippedOverflow(overflowY))
    ) {
      return true;
    }
  }

  if (element.clientWidth === 0 && element.clientHeight === 0) {
    if (win.getComputedStyle(element).display === 'inline') {
      for (
        let ancestor = element.parentElement;
        ancestor && ancestor !== element.ownerDocument.body;
        ancestor = ancestor.parentElement
      ) {
        if (isTextTruncatedElement(ancestor, win)) return true;
        if (win.getComputedStyle(ancestor).display !== 'inline') break;
      }
    }
  }

  return false;
}
