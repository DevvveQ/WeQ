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
      <path d="M4.5 14a7.5 7.5 0 0 1 15 0" />
      <path d="M4.5 14v3.8a1.7 1.7 0 0 0 1.7 1.7h11.6a1.7 1.7 0 0 0 1.7-1.7V14Z" />
      <path d="M8 7.5 6.2 4.3M16 7.5l1.8-3.2" />
      <circle cx="9" cy="11" r="1" fill="currentColor" stroke="none" />
      <circle cx="15" cy="11" r="1" fill="currentColor" stroke="none" />
    </>
  );
}

function ApplePaths() {
  return (
    <g transform="translate(-1.6 -0.05)">
      <path d="M12.3 6.2c.1-1.9 1.6-3.4 3.5-3.4-.1 1.9-1.5 3.4-3.5 3.4Z" />
      <path d="M18.9 12.8c0-2.1 1.5-3.3 2-3.6-1.1-1.5-2.7-1.8-3.6-1.8-1.4 0-2.5.9-3.2.9s-2-.9-3.2-.9c-1.7 0-3.3 1-4.1 2.5-1.6 2.8-.4 6.9 1.1 9.1.8 1.2 1.8 2.3 2.9 2.3 1.2 0 1.6-.7 3.1-.7s1.8.7 3.1.7c1.2 0 2-1.1 2.9-2.2.8-1.1 1.2-2.3 1.3-2.5-.2-.1-2.3-1-2.3-3.8Z" />
    </g>
  );
}

function HarmonyPaths() {
  return (
    <>
      <path
        d="M12 2.4 20.4 7.2v9.6L12 21.6 3.6 16.8V7.2L12 2.4Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="3" fill="currentColor" />
    </>
  );
}

function TimPaths() {
  return (
    <path
      d="M4.8 6.4h14.4M12 6.4v12.2"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
    />
  );
}

function PadDualGlyph({
  children,
  inheritStroke = false,
}: {
  children: ReactNode;
  inheritStroke?: boolean;
}) {
  return (
    <svg
      width={PAD_ICON_WIDTH}
      height={ICON_SIZE}
      viewBox="0 0 30 24"
      fill="none"
      stroke={inheritStroke ? 'currentColor' : undefined}
      strokeWidth={inheritStroke ? '2.15' : undefined}
      strokeLinecap={inheritStroke ? 'round' : undefined}
      strokeLinejoin={inheritStroke ? 'round' : undefined}
      aria-hidden="true"
    >
      <g transform="translate(0 3.3) scale(0.73)">{children}</g>
      <rect
        x="17.8"
        y="7.5"
        width="11.2"
        height="9.4"
        rx="1.8"
        stroke="currentColor"
        strokeWidth="1.75"
      />
      <line
        x1="26.4"
        y1="10.9"
        x2="26.4"
        y2="13.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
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
      strokeWidth="1.85"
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
      <rect
        x="2.8"
        y="3.5"
        width="18.4"
        height="17"
        rx="4"
        stroke="currentColor"
        strokeWidth="1.9"
      />
      <path
        d="M12.8 3.5H17.2a4 4 0 0 1 4 4v9a4 4 0 0 1-4 4h-3.1c-.9-2.8-1.1-5.8-1-8.8h-2c0-2.6.4-5.4 1.7-8.2Z"
        fill="currentColor"
        opacity="0.22"
      />
      <path
        d="M12.8 3.5c-1.1 2.8-1.6 5.6-1.6 8.2h2c-.1 3 .1 6 1 8.8"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7.8 8.3v1.8M16.5 8.3v1.8"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M7.7 15.2c1.4 1.5 3.1 2.1 4.6 2.1 1.7 0 3.3-.6 4.6-2.1"
        stroke="currentColor"
        strokeWidth="1.9"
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
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 7 10.5 12l-6 5" />
      <path d="M12 17h7.5" />
    </svg>
  );
}

function AndroidGlyph({ pad }: { pad?: boolean }) {
  if (pad) {
    return (
      <PadDualGlyph inheritStroke>
        <AndroidPaths />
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
      <PadDualGlyph inheritStroke>
        <ApplePaths />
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
        <HarmonyPaths />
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
        <TimPaths />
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

function WeqGlyph() {
  return (
    <svg
      width={ICON_SIZE}
      height={ICON_SIZE}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 6.8 7.6 17.5 12 8.8l4.4 8.7 4.1-10.7" />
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
    case 'weq':
      glyph = <WeqGlyph />;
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
