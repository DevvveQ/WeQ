import { CircleHelp, Megaphone, Monitor, Tablet } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';
import type {
  DeviceSourceForm,
  DeviceSourceIconKind,
  DeviceSourceInferredKind,
} from '../../../shared/message_device_source';

const ICON_SIZE = 16;
const PAD_ICON_WIDTH = 20;

function AndroidPaths() {
  return (
    <>
      <path d="M3.5 17.2a8.5 8.5 0 0 1 17 0Z" />
      <path d="M7.8 9.8 5.9 6.6M16.2 9.8l1.9-3.2" />
      <circle cx="8.8" cy="13.7" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="15.2" cy="13.7" r="1.1" fill="currentColor" stroke="none" />
    </>
  );
}

function ApplePaths() {
  return (
    <>
      <path d="M12.4 6.2c.2-1.8 1.6-3.2 3.4-3.4" />
      <path d="M17.3 12.7c0-2.1 1.5-3.3 2-3.6-1.1-1.5-2.7-1.8-3.6-1.8-1.4 0-2.5.9-3.2.9s-2-.9-3.2-.9c-1.7 0-3.3 1-4.1 2.5-1.6 2.8-.4 6.9 1.1 9.1.8 1.2 1.8 2.3 2.9 2.3 1.2 0 1.6-.7 3.1-.7s1.8.7 3.1.7c1.2 0 2-1.1 2.9-2.2.8-1.1 1.2-2.3 1.3-2.5-.2-.1-2.3-1-2.3-3.8Z" />
    </>
  );
}

function HarmonyPaths() {
  return (
    <>
      <circle cx="12" cy="9.4" r="6.2" stroke="currentColor" strokeWidth="2" />
      <path d="M8.2 19.9h7.6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </>
  );
}

function TimPaths() {
  return (
    <path
      d="M4.8 5.4h14.4M12 5.4v13.6"
      stroke="currentColor"
      strokeWidth="2.05"
      strokeLinecap="round"
    />
  );
}

function PadDualGlyph({ children }: { children: ReactNode }) {
  return (
    <svg
      width={PAD_ICON_WIDTH}
      height={ICON_SIZE}
      viewBox="0 0 30 24"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x="1.5"
        y="2.4"
        width="27"
        height="19.2"
        rx="3.1"
        stroke="currentColor"
        strokeWidth="1.95"
      />
      <circle cx="25.2" cy="12" r="1.05" fill="currentColor" />
      {children}
    </svg>
  );
}

function AndroidPadBadge() {
  return (
    <>
      <path
        d="M7.6 15.8a5.6 5.6 0 0 1 11.2 0Z"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M10.4 10.8 9.1 8.4M16 10.8l1.3-2.4"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
      />
      <circle cx="11.1" cy="13.4" r="0.85" fill="currentColor" />
      <circle cx="15.3" cy="13.4" r="0.85" fill="currentColor" />
    </>
  );
}

function ApplePadBadge() {
  return (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13.3 8.1c.1-1.1 1-2 2.1-2.1" />
      <path d="M16.3 12.2c0-1.3.9-2 1.2-2.2-.7-.9-1.7-1.1-2.2-1.1-.8 0-1.5.5-2 .5s-1.2-.5-2-.5c-1 0-2 .6-2.5 1.5-1 1.7-.3 4.3.7 5.6.5.7 1.1 1.4 1.8 1.4.7 0 1-.4 1.9-.4s1.1.4 1.9.4c.7 0 1.2-.7 1.8-1.4.5-.7.7-1.4.8-1.5-.1-.1-1.4-.6-1.4-2.3Z" />
    </g>
  );
}

function HarmonyPadBadge() {
  return (
    <>
      <circle cx="13.2" cy="10.4" r="3.6" stroke="currentColor" strokeWidth="1.85" />
      <path d="M10.5 16.9h5.4" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" />
    </>
  );
}

function TimPadBadge() {
  return (
    <path d="M8.8 8h8.8M13.2 8v8.6" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
  );
}

function WindowsGlyph() {
  return (
    <svg
      width={ICON_SIZE}
      height={ICON_SIZE}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3.5" y="3.5" width="6.7" height="6.7" rx="1" />
      <rect x="13.8" y="3.5" width="6.7" height="6.7" rx="1" />
      <rect x="3.5" y="13.8" width="6.7" height="6.7" rx="1" />
      <rect x="13.8" y="13.8" width="6.7" height="6.7" rx="1" />
    </svg>
  );
}

function MacFinderGlyph() {
  return (
    <svg width={ICON_SIZE} height={ICON_SIZE} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="2.5" y="3" width="19" height="18" rx="4.2" stroke="currentColor" strokeWidth="1.9" />
      <path
        d="M12.4 3.2c-.8 2.8-1.2 5.6-1.2 8.4h1.9"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7.6 8.5v2M16.4 8.5v2"
        stroke="currentColor"
        strokeWidth="1.95"
        strokeLinecap="round"
      />
      <path
        d="M7.5 15.2c1.4 1.6 3 2.3 4.5 2.3s3.1-.7 4.5-2.3"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
      />
    </svg>
  );
}

function LinuxGlyph() {
  return (
    <svg
      width={ICON_SIZE}
      height={ICON_SIZE}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6.5 10.5 12 4 17.5" />
      <path d="M12 17.5h8" />
    </svg>
  );
}

function AndroidGlyph({ pad }: { pad?: boolean }) {
  if (pad) {
    return (
      <PadDualGlyph>
        <AndroidPadBadge />
      </PadDualGlyph>
    );
  }
  return (
    <svg
      width={ICON_SIZE}
      height={ICON_SIZE}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <AndroidPaths />
    </svg>
  );
}

function AppleGlyph({ pad }: { pad?: boolean }) {
  if (pad) {
    return (
      <PadDualGlyph>
        <ApplePadBadge />
      </PadDualGlyph>
    );
  }
  return (
    <svg
      width={ICON_SIZE}
      height={ICON_SIZE}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <ApplePaths />
    </svg>
  );
}

function HarmonyGlyph({ pad }: { pad?: boolean }) {
  if (pad) {
    return (
      <PadDualGlyph>
        <HarmonyPadBadge />
      </PadDualGlyph>
    );
  }
  return (
    <svg width={ICON_SIZE} height={ICON_SIZE} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <HarmonyPaths />
    </svg>
  );
}

function TimGlyph({ pad }: { pad?: boolean }) {
  if (pad) {
    return (
      <PadDualGlyph>
        <TimPadBadge />
      </PadDualGlyph>
    );
  }
  return (
    <svg width={ICON_SIZE} height={ICON_SIZE} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <TimPaths />
    </svg>
  );
}

function WatchGlyph() {
  return (
    <svg
      width={ICON_SIZE}
      height={ICON_SIZE}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="13" height="13" rx="3.8" />
      <path d="M9 5.5V3.4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2.1M9 18.5v2.1a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1v-2.1" />
      <path d="M12 9.2V12l1.8 1.3" />
    </svg>
  );
}

export function MessageDeviceIcon({
  kind,
  form,
  label,
  inferred,
  onClick,
}: {
  kind: DeviceSourceIconKind;
  form?: DeviceSourceForm;
  label: string;
  inferred?: DeviceSourceInferredKind;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const isPad =
    form === 'pad' &&
    (kind === 'android' || kind === 'ios' || kind === 'harmonyos' || kind === 'tim');
  let glyph: ReactNode;
  switch (kind) {
    case 'windows':
      glyph = <WindowsGlyph />;
      break;
    case 'macos':
      glyph = <MacFinderGlyph />;
      break;
    case 'linux':
      glyph = <LinuxGlyph />;
      break;
    case 'android':
      glyph = <AndroidGlyph pad={isPad} />;
      break;
    case 'ios':
      glyph = <AppleGlyph pad={isPad} />;
      break;
    case 'harmonyos':
      glyph = <HarmonyGlyph pad={isPad} />;
      break;
    case 'tim':
      glyph = <TimGlyph pad={isPad} />;
      break;
    case 'desktop':
      glyph = <Monitor size={ICON_SIZE} strokeWidth={2} aria-hidden="true" />;
      break;
    case 'pad':
      glyph = <Tablet size={ICON_SIZE} strokeWidth={2} aria-hidden="true" />;
      break;
    case 'watch':
      glyph = <WatchGlyph />;
      break;
    case 'official':
      glyph = <Megaphone size={ICON_SIZE} strokeWidth={2} viewBox="1 2 22 21" aria-hidden="true" />;
      break;
    case 'unknown':
      glyph = <CircleHelp size={ICON_SIZE} strokeWidth={2} aria-hidden="true" />;
      break;
  }
  const className = isPad ? 'weq-message-device-icon is-pad' : 'weq-message-device-icon';
  if (onClick) {
    return (
      <button
        type="button"
        className={className}
        data-inferred={inferred || undefined}
        aria-label={`${label}，查看设备来源`}
        title={`${label}（点击查看设备来源）`}
        onClick={onClick}
      >
        {glyph}
      </button>
    );
  }
  return (
    <span
      className={className}
      data-inferred={inferred || undefined}
      role="img"
      aria-label={label}
      title={label}
    >
      {glyph}
    </span>
  );
}
