import { useEffect, useRef, useState } from 'react';

/**
 * 对同一天内的 `asOfSec` 拖动/播放变化做防抖，避免 24h 拖条或 60x 回放触发 IPC 风暴；
 * 切换目标日期（`targetDateKey` 变化）时立即同步，保证切天零延迟。
 */
export function useDebouncedAsOfSec(
  targetDateKey: string,
  asOfSec: number,
  playing: boolean,
  options?: { scrubDelayMs?: number; playingDelayMs?: number },
): number {
  const scrubDelayMs = options?.scrubDelayMs ?? 180;
  const playingDelayMs = options?.playingDelayMs ?? 500;
  const [debounced, setDebounced] = useState(asOfSec);
  const lastDateKeyRef = useRef(targetDateKey);

  useEffect(() => {
    if (lastDateKeyRef.current !== targetDateKey) {
      lastDateKeyRef.current = targetDateKey;
      setDebounced(asOfSec);
      return;
    }
    const delay = playing ? playingDelayMs : scrubDelayMs;
    const timer = window.setTimeout(() => setDebounced(asOfSec), delay);
    return () => window.clearTimeout(timer);
  }, [targetDateKey, asOfSec, playing, scrubDelayMs, playingDelayMs]);

  return debounced;
}
