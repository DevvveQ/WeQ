import { create } from 'zustand';
import { PHONE_BACKUP_WINDOW } from '../../../shared/phone_backup_window';
import { focusToolPopup, openToolPopup } from '../hooks/useCompositionWindow';
import { useAppLock } from './lock';

export interface PhoneBackupWindowRequest {
  popup: Window | null;
  generation: number;
}

interface PhoneBackupWindowState {
  request: PhoneBackupWindowRequest | null;
  open(): void;
  dismiss(generation?: number): void;
}

let nextGeneration = 0;

export const usePhoneBackupWindow = create<PhoneBackupWindowState>((set, get) => ({
  request: null,
  open() {
    if (useAppLock.getState().locked) return;
    const previous = get().request;
    const popup =
      previous?.popup && !previous.popup.closed
        ? previous.popup
        : openToolPopup(
            PHONE_BACKUP_WINDOW.name,
            PHONE_BACKUP_WINDOW.width,
            PHONE_BACKUP_WINDOW.height,
          );
    focusToolPopup(PHONE_BACKUP_WINDOW.name, popup);
    const generation =
      previous && previous.popup === popup ? previous.generation : ++nextGeneration;
    set({ request: { popup, generation } });
  },
  dismiss(generation) {
    set((state) => {
      if (!state.request) return state;
      if (generation !== undefined && state.request.generation !== generation) return state;
      return { request: null };
    });
  },
}));
