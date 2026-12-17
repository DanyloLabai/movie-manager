import type { AuthUser, Movie, PageMeta } from './types';

// Content script -> background
export type ContentToBackground =
  | { type: 'IS_ACTIVE'; hostname?: string }
  | { type: 'VIDEO_DETECTED'; duration: number }
  | { type: 'VIDEO_FINISHED' }
  | { type: 'MARK_WATCHED'; movie: Movie; rating?: number }
  | { type: 'RATE_MOVIE'; movie: Movie; rating: number }
  | { type: 'REMIND_LATER'; movie: Movie }
  | { type: 'SELECT_MOVIE'; movie: Movie }
  | { type: 'REJECT_MOVIE' };

// Popup / rate page -> background
export type PageToBackground =
  | { type: 'GET_AUTH_STATE' }
  | { type: 'LOGIN'; email: string; password: string }
  | { type: 'LOGOUT' }
  | { type: 'GET_SITE_DISABLED'; hostname: string }
  | { type: 'SET_SITE_DISABLED'; hostname: string; disabled: boolean }
  | { type: 'GET_REMINDER'; tmdbId: number }
  | { type: 'CLEAR_REMINDER'; tmdbId: number }
  | { type: 'MARK_WATCHED'; movie: Movie; rating?: number };

export type BackgroundRequest = ContentToBackground | PageToBackground;

// Background -> top frame
export type OverlayMode = 'detected' | 'rate';

export type BackgroundToContent =
  | { type: 'GET_PAGE_META' }
  | {
      type: 'SHOW_OVERLAY';
      mode: OverlayMode;
      movie: Movie;
      alternatives: Movie[];
    };

export interface AuthState {
  loggedIn: boolean;
  user: AuthUser | null;
}

export type Result<T = null> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export type PageMetaResponse = PageMeta | null;

export function sendToBackground<R>(message: BackgroundRequest): Promise<R> {
  return chrome.runtime.sendMessage<BackgroundRequest, R>(message);
}
