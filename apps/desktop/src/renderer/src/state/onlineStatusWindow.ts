import { create } from 'zustand';
import { ONLINE_STATUS_WINDOW } from '../../../shared/online_status_window';
import { focusToolPopup, openToolPopup } from '../hooks/useCompositionWindow';
import { useAppLock } from './lock';

export interface OnlineStatusWindowRequest {
  popup: Window | null;
  generation: number;
}

interface OnlineStatusWindowState {
  request: OnlineStatusWindowRequest | null;
  open(): void;
  dismiss(generation?: number): void;
}

let nextGeneration = 0;

export const useOnlineStatusWindow = create<OnlineStatusWindowState>((set, get) => ({
  request: null,
  open() {
    if (useAppLock.getState().locked) return;
    const previous = get().request;
    const popup =
      previous?.popup && !previous.popup.closed
        ? previous.popup
        : openToolPopup(
            ONLINE_STATUS_WINDOW.name,
            ONLINE_STATUS_WINDOW.width,
            ONLINE_STATUS_WINDOW.height,
          );
    focusToolPopup(ONLINE_STATUS_WINDOW.name, popup);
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
