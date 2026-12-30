import type {
  CompareForwardWithLocalResult,
  ForwardDiffReason,
  ForwardLocalDiffItem,
} from '@weq/service';

const REASON_LABELS: Record<ForwardDiffReason, string> = {
  text_mismatch: '正文不同',
  type_conflict: '消息类型不同',
  sender_conflict: '发送者信息不同',
};

export function forwardDiffReasonLabel(reason: ForwardDiffReason): string {
  return REASON_LABELS[reason];
}

export function forwardDiffRowBadgeLabel(diff: ForwardLocalDiffItem): string {
  const seq = diff.localMsgSeq && diff.localMsgSeq !== '0' ? `#${diff.localMsgSeq}` : '';
  return seq ? `与本地第 ${seq} 条记录存在差异` : '与本地记录存在差异';
}

export function forwardDiffLocalColumnTitle(diff: ForwardLocalDiffItem): string {
  return diff.comparedAgainst === 'recall-archive' ? '防撤回留存原稿' : '本地记录';
}

export function forwardSyntheticNotice(
  result: CompareForwardWithLocalResult | null | undefined,
): string | null {
  if (!result?.synthetic) return null;
  return result.syntheticLabel?.trim() || '疑似合成转发，无本地对应记录';
}
