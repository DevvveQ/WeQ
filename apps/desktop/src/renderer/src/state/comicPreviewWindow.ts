import { create } from 'zustand';
import type { GroupComic } from '@weq/service';
import { COMIC_PREVIEW_WINDOW } from '../../../shared/comic_preview_window';
import { focusToolPopup, openToolPopup } from '../hooks/useCompositionWindow';
import { useAppLock } from './lock';

export interface ComicPreviewInput {
  groupId: string;
  groupName: string;
  comic: GroupComic;
}

export interface ComicPreviewWindowRequest extends ComicPreviewInput {
  popup: Window | null;
  generation: number;
}

interface ComicPreviewWindowState {
  request: ComicPreviewWindowRequest | null;
  open: (input: ComicPreviewInput) => void;
  updateComic: (groupId: string, comic: GroupComic) => void;
  closeForComic: (groupId: string, comicId: string) => void;
  dismiss: (generation?: number) => void;
}

let nextGeneration = 0;

export const useComicPreviewWindow = create<ComicPreviewWindowState>((set, get) => ({
  request: null,
  open: (input) => {
    if (useAppLock.getState().locked) return;
    const previous = get().request;
    const existing = previous?.popup && !previous.popup.closed ? previous.popup : null;
    const popup =
      existing ??
      openToolPopup(
        COMIC_PREVIEW_WINDOW.name,
        COMIC_PREVIEW_WINDOW.width,
        COMIC_PREVIEW_WINDOW.height,
      );
    focusToolPopup(COMIC_PREVIEW_WINDOW.name, popup);
    const generation =
      previous && previous.popup === popup ? previous.generation : ++nextGeneration;
    set({ request: { ...input, popup, generation } });
  },
  updateComic: (groupId, comic) =>
    set((state) =>
      state.request?.groupId === groupId && state.request.comic.id === comic.id
        ? { request: { ...state.request, comic } }
        : state,
    ),
  closeForComic: (groupId, comicId) =>
    set((state) =>
      state.request?.groupId === groupId && state.request.comic.id === comicId
        ? { request: null }
        : state,
    ),
  dismiss: (generation) =>
    set((state) =>
      generation !== undefined && state.request?.generation !== generation
        ? state
        : { request: null },
    ),
}));
