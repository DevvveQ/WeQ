import type { KeyboardEvent, ReactNode } from 'react';
import { Check, ImageIcon, Palette, Search, X } from 'lucide-react';
import {
  componentStyles,
  useThemeStore,
  type ThemeBackground,
  type ThemeComponentStyle,
} from '../../state/theme';
import { Card } from './controls';

const themeBackgrounds: ReadonlyArray<{ value: ThemeBackground; label: string }> = [
  { value: 'plain', label: '纯净' },
  { value: 'paper', label: '纸感' },
  { value: 'grid', label: '细网格' },
  { value: 'dots', label: '微点阵' },
  { value: 'wash', label: '淡洗染' },
  { value: 'telegram', label: '电报墙' },
];

function navigateOptions(event: KeyboardEvent<HTMLDivElement>) {
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
  );
  const current = buttons.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return;
  event.preventDefault();
  const offset = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
  const index =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (current + offset + buttons.length) % buttons.length;
  buttons[index]?.focus();
  buttons[index]?.click();
}

function AppearanceOption({
  label,
  selected,
  onSelect,
  children,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="weq-style-option"
      role="radio"
      aria-label={label}
      aria-checked={selected}
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
    >
      {children}
      <span className="weq-style-option-label">
        <span>{label}</span>
        {selected && <Check size={14} aria-hidden="true" />}
      </span>
    </button>
  );
}

function PreviewConversation({ selected = false }: { selected?: boolean }) {
  return (
    <span className={selected ? 'weq-style-preview-item is-selected' : 'weq-style-preview-item'}>
      <span className="weq-style-preview-avatar" />
      <span className="weq-style-preview-lines">
        <i />
        <i />
      </span>
    </span>
  );
}

function ComponentStylePreview({ style }: { style: ThemeComponentStyle }) {
  return (
    <span className="weq-style-preview" data-component-preview={style} aria-hidden="true">
      <span className="weq-style-preview-bar">
        <span className="weq-style-preview-input">
          <Search size={11} />
          <span />
        </span>
        <span className="weq-style-preview-toggle">
          <span />
        </span>
      </span>
      <span className="weq-style-preview-list">
        <PreviewConversation selected />
        <PreviewConversation />
      </span>
      <span className="weq-style-preview-chat">
        <span className="weq-style-preview-bubble" />
        <span className="weq-style-preview-bubble is-mine" />
      </span>
      <span className="weq-style-preview-footer">
        <span className="weq-style-preview-button">
          <X size={10} />
        </span>
        <span className="weq-style-preview-button is-primary">
          <Check size={10} />
        </span>
      </span>
    </span>
  );
}

function BackgroundPreview({ background }: { background: ThemeBackground }) {
  return (
    <span
      className="weq-style-preview weq-background-preview"
      data-background-preview={background}
      aria-hidden="true"
    >
      <span className="weq-style-preview-chat">
        <span className="weq-style-preview-bubble" />
        <span className="weq-style-preview-bubble is-mine" />
      </span>
    </span>
  );
}

export function BackgroundAppearance() {
  const background = useThemeStore((state) => state.background);
  const setBackground = useThemeStore((state) => state.setBackground);
  return (
    <Card
      title="界面背景"
      icon={<ImageIcon size={15} strokeWidth={1.8} />}
      resetId="theme-background"
    >
      <div
        className="weq-style-options weq-background-options"
        role="radiogroup"
        aria-label="界面背景风格"
        onKeyDown={navigateOptions}
      >
        {themeBackgrounds.map((option) => (
          <AppearanceOption
            key={option.value}
            label={option.label}
            selected={background === option.value}
            onSelect={() => setBackground(option.value)}
          >
            <BackgroundPreview background={option.value} />
          </AppearanceOption>
        ))}
      </div>
    </Card>
  );
}

export function ComponentAppearance() {
  const style = useThemeStore((state) => state.componentStyle);
  const setStyle = useThemeStore((state) => state.setComponentStyle);
  return (
    <Card
      title="组件风格"
      icon={<Palette size={15} strokeWidth={1.8} />}
      resetId="theme-components"
      settingId="component-style"
    >
      <div
        className="weq-style-options"
        role="radiogroup"
        aria-label="组件风格"
        onKeyDown={navigateOptions}
      >
        {componentStyles.map((option) => (
          <AppearanceOption
            key={option.value}
            label={option.label}
            selected={style === option.value}
            onSelect={() => setStyle(option.value)}
          >
            <ComponentStylePreview style={option.value} />
          </AppearanceOption>
        ))}
      </div>
    </Card>
  );
}
