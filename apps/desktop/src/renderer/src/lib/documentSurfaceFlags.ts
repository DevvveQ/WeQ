import { useLayoutEffect } from 'react';
import { useTabActive } from '../components/RetainedTabs.shared';
import { useRenderDocument } from './renderDocument';

const flagCounts = new WeakMap<Document, Map<string, number>>();

/**
 * 引用计数地在当前渲染文档 `document.body` 上维护显式状态标记，
 * 避免在 `body` 上挂深后代 `:has(...)` 触发全树样式重算。
 */
export function useDocumentBodyFlag(attribute: string, active = true) {
  const renderDocument = useRenderDocument();
  const tabActive = useTabActive();
  const enabled = active && tabActive;
  useLayoutEffect(() => {
    if (!enabled) return;
    const body = renderDocument.body;
    if (!body) return;
    let counts = flagCounts.get(renderDocument);
    if (!counts) {
      counts = new Map();
      flagCounts.set(renderDocument, counts);
    }
    const next = (counts.get(attribute) ?? 0) + 1;
    counts.set(attribute, next);
    body.setAttribute(attribute, '');
    return () => {
      const remaining = Math.max(0, (counts?.get(attribute) ?? 1) - 1);
      if (remaining === 0) {
        counts?.delete(attribute);
        body.removeAttribute(attribute);
      } else {
        counts?.set(attribute, remaining);
      }
    };
  }, [renderDocument, attribute, enabled]);
}
