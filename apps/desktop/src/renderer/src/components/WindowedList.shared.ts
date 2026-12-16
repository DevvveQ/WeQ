export function visibleListRange(
  count: number,
  rowHeight: number,
  height: number,
  top: number,
  bufferScreens = 0,
  backward = false,
) {
  if (!count) return { start: 0, end: 0 };
  const rows = Math.max(1, Math.ceil(height / rowHeight));
  const buffer = bufferScreens > 0 ? Math.max(8, Math.ceil(rows * bufferScreens)) : 5;
  const size = rows + buffer * (bufferScreens > 0 ? 3 : 2);
  // 反向滚动时把多出的一屏留在上方，首尾回弹也不能把已挂载的行挤出视口。
  const before = bufferScreens > 0 && backward ? buffer * 2 : buffer;
  const start = Math.max(0, Math.min(Math.floor(top / rowHeight) - before, count - size));
  return { start, end: Math.min(count, start + size) };
}
