import { createContext, useContext, type Dispatch, type SetStateAction } from 'react';
import type { ElementDraftState } from './composerElementConvert';

export interface SavedComposerElementState {
  open: boolean;
  draft: ElementDraftState;
  normalBaseline: string;
  needsRehydrate: boolean;
}

export interface ComposerModeStore {
  voiceOpen: Map<string, Set<string>>;
  elementModes: Map<string, Map<string, SavedComposerElementState>>;
}

export function createComposerModeStore(): ComposerModeStore {
  return {
    voiceOpen: new Map(),
    elementModes: new Map(),
  };
}

export function isVoiceOpenFor(
  store: ComposerModeStore,
  scope: string,
  conversationId: string | null,
): boolean {
  return Boolean(conversationId && store.voiceOpen.get(scope)?.has(conversationId));
}

export function setVoiceOpenFor(
  store: ComposerModeStore,
  scope: string,
  conversationId: string,
  open: boolean,
): void {
  let ids = store.voiceOpen.get(scope);
  if (open) {
    if (!ids) {
      ids = new Set();
      store.voiceOpen.set(scope, ids);
    }
    ids.add(conversationId);
    return;
  }
  if (!ids) return;
  ids.delete(conversationId);
  if (ids.size === 0) store.voiceOpen.delete(scope);
}

export function getElementEntry(
  store: ComposerModeStore,
  scope: string,
  conversationId: string,
): SavedComposerElementState | undefined {
  return store.elementModes.get(scope)?.get(conversationId);
}

export function setElementEntry(
  store: ComposerModeStore,
  scope: string,
  conversationId: string,
  entry: SavedComposerElementState,
): void {
  let entries = store.elementModes.get(scope);
  if (!entries) {
    entries = new Map();
    store.elementModes.set(scope, entries);
  }
  entries.set(conversationId, entry);
}

export function deleteElementEntry(
  store: ComposerModeStore,
  scope: string,
  conversationId: string,
): void {
  const entries = store.elementModes.get(scope);
  if (!entries) return;
  entries.delete(conversationId);
  if (entries.size === 0) store.elementModes.delete(scope);
}

export const voiceModeContext = createContext<{
  returnId: string | null;
  setReturnId: Dispatch<SetStateAction<string | null>>;
  takeTranscriptDraft: (conversationId: string) => string | undefined;
  composerModes: ComposerModeStore;
} | null>(null);

export function useVoiceMode() {
  return useContext(voiceModeContext);
}
