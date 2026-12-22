import { act } from 'react';
import { vi } from 'vitest';

export function mockAutoPageObserver() {
  const observers = new Set<{
    callback: IntersectionObserverCallback;
    targets: Set<Element>;
  }>();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private record: { callback: IntersectionObserverCallback; targets: Set<Element> };
      constructor(callback: IntersectionObserverCallback) {
        this.record = { callback, targets: new Set() };
        observers.add(this.record);
      }
      observe(element: Element) {
        this.record.targets.add(element);
      }
      unobserve(element: Element) {
        this.record.targets.delete(element);
      }
      disconnect() {
        this.record.targets.clear();
        observers.delete(this.record);
      }
      takeRecords() {
        return [];
      }
    },
  );
  return {
    async triggerAll(selector = '.weq-auto-page') {
      const matches: Array<{ target: Element; callback: IntersectionObserverCallback }> = [];
      for (const observer of [...observers]) {
        for (const target of [...observer.targets]) {
          if (target.isConnected && target.matches(selector)) {
            matches.push({ target, callback: observer.callback });
          }
        }
      }
      await act(async () => {
        for (const { target, callback } of matches) {
          callback(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            {} as IntersectionObserver,
          );
        }
      });
    },
    count(selector = '.weq-auto-page') {
      let total = 0;
      for (const observer of observers) {
        for (const target of observer.targets) {
          if (target.isConnected && target.matches(selector)) total++;
        }
      }
      return total;
    },
  };
}
