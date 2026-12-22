import { CircleHelp, Laptop, Megaphone, Monitor, SquareTerminal, Tablet } from 'lucide-react';
import type { ReactNode } from 'react';
import type { DeviceSourceIconKind } from '../../../shared/message_device_source';

const ICON_SIZE = 16;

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

function AndroidGlyph() {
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
      <path d="M4.5 14a7.5 7.5 0 0 1 15 0" />
      <path d="M4.5 14v3.8a1.7 1.7 0 0 0 1.7 1.7h11.6a1.7 1.7 0 0 0 1.7-1.7V14Z" />
      <path d="M8 7.5 6.2 4.3M16 7.5l1.8-3.2" />
      <circle cx="9" cy="11" r="1" fill="currentColor" stroke="none" />
      <circle cx="15" cy="11" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function AppleGlyph() {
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
      <g transform="translate(-1.6 -0.05)">
        <path d="M12.3 6.2c.1-1.9 1.6-3.4 3.5-3.4-.1 1.9-1.5 3.4-3.5 3.4Z" />
        <path d="M18.9 12.8c0-2.1 1.5-3.3 2-3.6-1.1-1.5-2.7-1.8-3.6-1.8-1.4 0-2.5.9-3.2.9s-2-.9-3.2-.9c-1.7 0-3.3 1-4.1 2.5-1.6 2.8-.4 6.9 1.1 9.1.8 1.2 1.8 2.3 2.9 2.3 1.2 0 1.6-.7 3.1-.7s1.8.7 3.1.7c1.2 0 2-1.1 2.9-2.2.8-1.1 1.2-2.3 1.3-2.5-.2-.1-2.3-1-2.3-3.8Z" />
      </g>
    </svg>
  );
}

function HarmonyGlyph() {
  return (
    <svg width={ICON_SIZE} height={ICON_SIZE} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 2.4 20.4 7.2v9.6L12 21.6 3.6 16.8V7.2L12 2.4Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="3" fill="currentColor" />
    </svg>
  );
}

function TimGlyph() {
  return (
    <svg width={ICON_SIZE} height={ICON_SIZE} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="3.2"
        y="3.2"
        width="17.6"
        height="17.6"
        rx="4.5"
        stroke="currentColor"
        strokeWidth="2"
      />
      <path d="M8 8.6h8M12 8.6v7.4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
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
    <svg width={ICON_SIZE} height={ICON_SIZE} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="3.2"
        y="3.2"
        width="17.6"
        height="17.6"
        rx="4.5"
        stroke="currentColor"
        strokeWidth="2"
      />
      <path
        d="M7.2 9.1 9.3 15.2 12 10.6l2.7 4.6 2.1-6.1"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function MessageDeviceIcon({
  kind,
  label,
  inferred,
}: {
  kind: DeviceSourceIconKind;
  label: string;
  inferred?: boolean;
}) {
  let glyph: ReactNode;
  switch (kind) {
    case 'windows':
      glyph = <WindowsGlyph />;
      break;
    case 'macos':
      glyph = <Laptop size={ICON_SIZE} strokeWidth={2} viewBox="0 2 24 21" aria-hidden="true" />;
      break;
    case 'linux':
      glyph = <SquareTerminal size={ICON_SIZE} strokeWidth={2} aria-hidden="true" />;
      break;
    case 'android':
      glyph = <AndroidGlyph />;
      break;
    case 'ios':
      glyph = <AppleGlyph />;
      break;
    case 'harmonyos':
      glyph = <HarmonyGlyph />;
      break;
    case 'tim':
      glyph = <TimGlyph />;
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
  return (
    <span
      className="weq-message-device-icon"
      data-inferred={inferred || undefined}
      role="img"
      aria-label={label}
      title={label}
    >
      {glyph}
    </span>
  );
}
