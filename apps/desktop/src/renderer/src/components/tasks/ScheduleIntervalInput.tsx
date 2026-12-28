import { DurationInput } from '../DurationInput';

export function ScheduleIntervalInput(props: {
  value: number;
  onChange: (hours: number) => void;
  onValidityChange: (valid: boolean) => void;
}) {
  return (
    <DurationInput
      ariaLabel="执行间隔"
      storageUnit="h"
      allowedUnits={['h', 'd']}
      min={1}
      max={168}
      presets={[1, 6, 12, 24, 72, 168]}
      {...props}
    />
  );
}
