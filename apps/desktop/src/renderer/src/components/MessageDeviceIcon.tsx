import { CircleHelp, Laptop, Megaphone, Monitor, Tablet, Terminal, Watch } from 'lucide-react';
import type { ReactNode } from 'react';
import type { DeviceSourceIconKind } from '../../../shared/message_device_source';

function WindowsGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="1" y="1" width="4.4" height="4.4" rx="0.5" />
      <rect x="6.6" y="1" width="4.4" height="4.4" rx="0.5" />
      <rect x="1" y="6.6" width="4.4" height="4.4" rx="0.5" />
      <rect x="6.6" y="6.6" width="4.4" height="4.4" rx="0.5" />
    </svg>
  );
}

function AndroidGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <path d="M3.4 2.2a.45.45 0 0 1 .62.14l.5.8A3.8 3.8 0 0 1 6 2.85c.52 0 1.02.1 1.48.29l.5-.8a.45.45 0 1 1 .76.48l-.48.77A3.6 3.6 0 0 1 9.8 6.6H2.2a3.6 3.6 0 0 1 1.54-3.01l-.48-.77a.45.45 0 0 1 .14-.62ZM4.45 4.8a.45.45 0 1 0 0 .9.45.45 0 0 0 0-.9Zm3.1 0a.45.45 0 1 0 0 .9.45.45 0 0 0 0-.9Z" />
      <rect x="2.2" y="7.4" width="7.6" height="2.4" rx="0.8" />
    </svg>
  );
}

function AppleGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <path d="M7.9 2.3c.35-.44.58-1.05.5-1.66-.53.03-1.15.36-1.51.8-.32.38-.6 1-.52 1.6.58.04 1.18-.3 1.53-.74ZM9.7 6.35c-.01-1.26 1.02-1.87 1.07-1.9-.58-.86-1.49-.98-1.81-.99-.77-.08-1.5.46-1.89.46-.4 0-1-.45-1.64-.44-.84.01-1.62.49-2.05 1.25-.88 1.54-.23 3.82.63 5.06.42.61.92 1.29 1.58 1.26.64-.03.88-.41 1.65-.41.77 0 .99.41 1.66.4.69-.01 1.12-.62 1.54-1.23.48-.71.68-1.4.69-1.44-.02-.01-1.42-.55-1.43-2.02Z" />
    </svg>
  );
}

function HarmonyGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path
        d="M6 1.4 10 3.7v4.6L6 10.6 2 8.3V3.7L6 1.4Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <circle cx="6" cy="6" r="1.45" fill="currentColor" />
    </svg>
  );
}

function TimGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect
        x="1.3"
        y="1.3"
        width="9.4"
        height="9.4"
        rx="2.4"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M3.7 4.2h4.6M6 4.2v3.9"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function WeqGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect
        x="1.2"
        y="1.2"
        width="9.6"
        height="9.6"
        rx="2.6"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M3.2 4.1 4.4 8l1.6-2.9L7.6 8l1.2-3.9"
        stroke="currentColor"
        strokeWidth="1.2"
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
      glyph = <Laptop size={12} strokeWidth={1.9} aria-hidden="true" />;
      break;
    case 'linux':
      glyph = <Terminal size={12} strokeWidth={1.9} aria-hidden="true" />;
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
      glyph = <Monitor size={12} strokeWidth={1.9} aria-hidden="true" />;
      break;
    case 'pad':
      glyph = <Tablet size={12} strokeWidth={1.9} aria-hidden="true" />;
      break;
    case 'watch':
      glyph = <Watch size={12} strokeWidth={1.9} aria-hidden="true" />;
      break;
    case 'official':
      glyph = <Megaphone size={12} strokeWidth={1.9} aria-hidden="true" />;
      break;
    case 'weq':
      glyph = <WeqGlyph />;
      break;
    case 'unknown':
      glyph = <CircleHelp size={12} strokeWidth={1.8} aria-hidden="true" />;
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
