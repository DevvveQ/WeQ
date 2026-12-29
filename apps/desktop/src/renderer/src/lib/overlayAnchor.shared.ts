import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import { useRenderDocument } from './renderDocument';
import { visibleViewport } from './visibleViewport';

export type OverlayAnchor = { element: HTMLElement | null; rect: DOMRect };
export type OverlayPlacementSide = 'above' | 'below' | 'side';
export type OverlayAboveAnchor = { bottom: number; maxHeight: number };
export const OverlayAnchorContext = createContext<RefObject<OverlayAnchor | null> | null>(null);

function sameCssProperties(a: CSSProperties | undefined, b: CSSProperties | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a) as (keyof CSSProperties)[];
  const keysB = Object.keys(b) as (keyof CSSProperties)[];
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => a[key] === b[key]);
}

function sameAboveAnchor(a: OverlayAboveAnchor | null, b: OverlayAboveAnchor | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.bottom === b.bottom && a.maxHeight === b.maxHeight;
}

/** 在捕获阶段记住入口，兼容鼠标点击不自动聚焦按钮的平台与键盘触发。 */
export function useOverlayAnchor(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  enabled: boolean,
  explicit?: HTMLElement | OverlayAnchor | null,
  preferred: 'above' | 'below' | 'side' = 'below',
  fitAnchorHeight = false,
) {
  const document = useRenderDocument();
  const parent = useContext(OverlayAnchorContext);
  const trigger = useRef<OverlayAnchor | null>(null);
  const source = useRef<OverlayAnchor | null | undefined>(undefined);
  const explicitNull = useRef(false);
  const element = explicit && 'element' in explicit ? explicit.element : explicit;
  if (!active) {
    source.current = undefined;
    explicitNull.current = false;
  } else if (explicit === null) {
    source.current = null;
    explicitNull.current = true;
  } else if (
    source.current === undefined ||
    explicitNull.current ||
    (element && source.current?.element !== element) ||
    (explicit && !element && source.current !== explicit)
  ) {
    explicitNull.current = false;
    source.current = explicit
      ? 'element' in explicit
        ? explicit
        : { element: explicit, rect: explicit.getBoundingClientRect() }
      : (parent?.current ?? null);
  }
  if (source.current?.element && source.current.element.ownerDocument !== document)
    source.current = null;
  const anchor = source.current;
  const anchored = active && enabled && Boolean(anchor);
  const [position, setPosition] = useState<CSSProperties>();
  const [aboveAnchor, setAboveAnchor] = useState<OverlayAboveAnchor | null>(null);
  const [placementSide, setPlacementSide] = useState<OverlayPlacementSide>();
  useLayoutEffect(() => {
    const layer = ref.current;
    const card = layer?.firstElementChild;
    const HTMLElementType = document.defaultView?.HTMLElement;
    if (
      !active ||
      !enabled ||
      !anchor ||
      !layer ||
      !HTMLElementType ||
      !(card instanceof HTMLElementType)
    ) {
      setPosition(undefined);
      setAboveAnchor(null);
      setPlacementSide(undefined);
      return;
    }
    const view = layer.ownerDocument.defaultView;
    const place = () => {
      const target = anchor.element?.getClientRects().length
        ? anchor.element.getBoundingClientRect()
        : anchor.rect;
      const { width, height, left, top } = visibleViewport(view);
      const rect = card.getBoundingClientRect();
      const cardWidth = card.offsetWidth || rect.width;
      const cardHeight = card.offsetHeight || rect.height;
      const beside =
        preferred === 'side'
          ? target.right + cardWidth + 16 <= left + width
            ? target.right + 8
            : target.left - cardWidth - 8 >= left + 8
              ? target.left - cardWidth - 8
              : null
          : null;
      const x = Math.max(left + 8, Math.min(beside ?? target.left, left + width - cardWidth - 8));
      const below = target.bottom + 8;
      const spaceBelow = top + height - below - 8;
      const spaceAbove = target.top - top - 16;
      const fitHeight = fitAnchorHeight && beside === null;
      const contentHeight = fitHeight
        ? Math.max(cardHeight, card.scrollHeight + card.offsetHeight - card.clientHeight)
        : cardHeight;
      const above =
        (preferred === 'above' && contentHeight <= spaceAbove) ||
        (contentHeight > spaceBelow && (!fitHeight || spaceAbove > spaceBelow));
      const availableHeight = beside !== null ? height - 16 : above ? spaceAbove : spaceBelow;
      const maxHeight = fitAnchorHeight ? Math.max(1, availableHeight) : undefined;
      const placedHeight = Math.min(contentHeight, maxHeight ?? contentHeight);
      const y = Math.max(
        top + 8,
        Math.min(
          beside !== null ? target.top : above ? target.top - placedHeight - 8 : below,
          top + height - placedHeight - 8,
        ),
      );
      // 以实际按钮中心在弹层边缘的投影为原点，翻转或贴边时也不会从远处飞入。
      const ox = Math.min(cardWidth, Math.max(0, target.left + target.width / 2 - x));
      const oy = Math.min(placedHeight, Math.max(0, target.top + target.height / 2 - y));
      const nextPosition = {
        '--weq-popover-origin': [`${ox}px`, `${oy}px`].join(' '),
        '--weq-popover-offset': beside !== null ? '0px' : above ? '5px' : '-5px',
        '--weq-popover-left': `${x}px`,
        '--weq-popover-top': `${y}px`,
        '--weq-popover-max-height': maxHeight === undefined ? undefined : `${maxHeight}px`,
      } as CSSProperties;
      setPosition((previous) =>
        sameCssProperties(previous, nextPosition) ? previous : nextPosition,
      );
      const canPinAbove =
        beside === null &&
        above &&
        spaceAbove > 0 &&
        (contentHeight <= spaceAbove || spaceAbove >= spaceBelow);
      const nextSide: OverlayPlacementSide =
        beside !== null ? 'side' : canPinAbove ? 'above' : 'below';
      setPlacementSide((previous) => (previous === nextSide ? previous : nextSide));
      const nextAboveAnchor: OverlayAboveAnchor | null = canPinAbove
        ? {
            bottom: Math.max(
              8,
              (view?.innerHeight || top + height) - Math.min(target.top - 8, top + height - 8),
            ),
            maxHeight: Math.max(1, spaceAbove),
          }
        : null;
      setAboveAnchor((previous) =>
        sameAboveAnchor(previous, nextAboveAnchor) ? previous : nextAboveAnchor,
      );
    };
    place();
    view?.addEventListener('resize', place);
    view?.visualViewport?.addEventListener('resize', place);
    view?.visualViewport?.addEventListener('scroll', place);
    layer.ownerDocument.addEventListener('scroll', place, true);
    const onResize = () => {
      if (!card.hasAttribute('data-weq-height-animating')) place();
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(card);
    if (anchor.element) observer.observe(anchor.element);
    const mutations = new MutationObserver(() => {
      if (!card.hasAttribute('data-weq-height-animating')) place();
    });
    mutations.observe(card, {
      attributes: true,
      attributeFilter: ['data-weq-height-animating'],
    });
    for (let element: HTMLElement | null = anchor.element; element; element = element.parentElement)
      mutations.observe(element, { attributes: true, attributeFilter: ['style', 'class'] });
    return () => {
      view?.removeEventListener('resize', place);
      view?.visualViewport?.removeEventListener('resize', place);
      view?.visualViewport?.removeEventListener('scroll', place);
      layer.ownerDocument.removeEventListener('scroll', place, true);
      observer.disconnect();
      mutations.disconnect();
    };
  }, [active, enabled, anchor, ref, document, preferred, fitAnchorHeight]);
  const capture = (event: SyntheticEvent<HTMLElement>) => {
    const ElementType = document.defaultView?.Element;
    if (
      !ElementType ||
      !(event.target instanceof ElementType) ||
      !event.currentTarget.contains(event.target)
    )
      return;
    const control = event.target.closest<HTMLElement>('button, a, input, [role="button"]');
    if (control) trigger.current = { element: control, rect: control.getBoundingClientRect() };
  };
  return {
    trigger,
    capture,
    position,
    anchor,
    anchored,
    aboveAnchor,
    placement: placementSide,
  };
}
