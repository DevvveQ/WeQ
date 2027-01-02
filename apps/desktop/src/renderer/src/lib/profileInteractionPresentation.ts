export function profileLikeSummary(shown: number, total: string | null | undefined) {
  if (total === null || total === undefined) return shown ? `已显示 ${shown} 人` : '';
  if (total === '0') return '还没有人赞过';
  if (shown > 0 && /^\d+$/.test(total) && shown === Number(total)) return '';
  return `${total} 人赞过`;
}
