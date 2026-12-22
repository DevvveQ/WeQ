import { Check, Minus } from 'lucide-react';
import '../styles/message-row-selection.css';

export function MessageSelectionMark({
  selected,
  indeterminate = false,
}: {
  selected: boolean;
  indeterminate?: boolean;
}) {
  return (
    <span className="message-select-mark" aria-hidden>
      {selected ? (
        <Check size={13} strokeWidth={3.2} />
      ) : indeterminate ? (
        <Minus size={13} strokeWidth={3} />
      ) : null}
    </span>
  );
}
