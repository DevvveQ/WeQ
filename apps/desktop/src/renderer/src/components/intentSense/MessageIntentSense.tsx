import { useMessageIntentSense } from './useMessageIntentSense';
import '../../styles/intent-sense.css';

export { IntentChips } from './IntentSensePills';

export function MessageIntentSense(props: {
  msgId: string;
  bubbleRef: React.RefObject<HTMLElement | null>;
  analyzable?: boolean;
}) {
  const { chipsNode, overlaysNode } = useMessageIntentSense(props);
  return (
    <>
      {chipsNode}
      {overlaysNode}
    </>
  );
}
