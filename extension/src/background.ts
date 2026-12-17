import * as api from './api';
import { REMIND_LATER_MINUTES } from './config';
import type {
  AuthState,
  BackgroundRequest,
  BackgroundToContent,
  OverlayMode,
  PageMetaResponse,
  Result,
} from './shared/messages';
import {
  clearTabState,
  getAuth,
  getReminder,
  getTabState,
  isSiteDisabled,
  setReminder,
  setSiteDisabled,
  setTabState,
} from './shared/storage';
import { movieLabel, type Movie } from './shared/types';

const REMINDER_PREFIX = 'remind:';

// Requests only extension pages (popup, rate window) may make- content
// scripts run inside arbitrary sites and must not log in/out or read state.
const PAGE_ONLY = new Set<BackgroundRequest['type']>([
  'GET_AUTH_STATE',
  'LOGIN',
  'LOGOUT',
  'GET_SITE_DISABLED',
  'SET_SITE_DISABLED',
  'GET_REMINDER',
  'CLEAR_REMINDER',
]);

// One detection per tab at a time (several frames can report a video at once).
const detecting = new Map<number, Promise<void>>();

// Diagnostics in the extension's own console (about:debugging / chrome://extensions
// -> inspect). Only titles and hostnames, never tokens.
const log = (...args: unknown[]) => console.info('[LUMEN]', ...args);

const ok = <T>(data: T): Result<T> => ({ ok: true, data });
const fail = (err: unknown): Result<never> => ({
  ok: false,
  error: err instanceof Error ? err.message : String(err),
});

chrome.runtime.onMessage.addListener(
  (message: BackgroundRequest, sender, sendResponse) => {
    handle(message, sender).then(sendResponse, (err: unknown) =>
      sendResponse(fail(err)),
    );
    return true; // async response
  },
);

async function handle(
  message: BackgroundRequest,
  sender: chrome.runtime.MessageSender,
): Promise<Result<unknown>> {
  const fromExtensionPage = sender.url?.startsWith(chrome.runtime.getURL(''));
  if (PAGE_ONLY.has(message.type) && !fromExtensionPage) {
    return fail(new Error('Not allowed from a content script'));
  }
  const tabId = sender.tab?.id;

  switch (message.type) {
    case 'IS_ACTIVE':
      // Without a hostname (Firefox iframes) only the login is checked here;
      // runDetection checks the site again with the top frame's metadata.
      return ok(
        !!(await getAuth()) &&
          !(message.hostname && (await isSiteDisabled(message.hostname))),
      );

    case 'VIDEO_DETECTED':
      log(
        `long video in tab ${tabId} (frame ${sender.frameId}), ${Math.round(message.duration / 60)} min`,
      );
      if (tabId !== undefined) void detectMovie(tabId);
      return ok(null);

    case 'VIDEO_FINISHED':
      if (tabId !== undefined) void promptRating(tabId);
      return ok(null);

    case 'MARK_WATCHED':
      await api.markWatched(message.movie, message.rating);
      await clearReminder(message.movie.id);
      if (tabId !== undefined && !fromExtensionPage) {
        const state = await getTabState(tabId);
        if (state.movie?.id === message.movie.id) {
          await setTabState(tabId, {
            ...state,
            markedWatched: true,
            rated: state.rated || message.rating !== undefined,
          });
        }
      }
      return ok(null);

    case 'RATE_MOVIE':
      await api.rateMovie(message.movie, message.rating);
      await clearReminder(message.movie.id);
      if (tabId !== undefined) {
        const state = await getTabState(tabId);
        if (state.movie?.id === message.movie.id) {
          await setTabState(tabId, { ...state, markedWatched: true, rated: true });
        }
      }
      return ok(null);

    case 'REMIND_LATER':
      await setReminder(message.movie.id, message.movie);
      await chrome.alarms.create(`${REMINDER_PREFIX}${message.movie.id}`, {
        delayInMinutes: REMIND_LATER_MINUTES,
      });
      return ok(REMIND_LATER_MINUTES);

    case 'SELECT_MOVIE':
      if (tabId !== undefined) {
        const state = await getTabState(tabId);
        await setTabState(tabId, {
          shownMovieIds: [...new Set([...state.shownMovieIds, message.movie.id])],
          rawTitle: state.rawTitle,
          movie: message.movie,
          alternatives: [],
        });
      }
      return ok(null);

    case 'REJECT_MOVIE':
      if (tabId !== undefined) {
        const state = await getTabState(tabId);
        await setTabState(tabId, {
          shownMovieIds: state.shownMovieIds,
          rawTitle: state.rawTitle,
        });
      }
      return ok(null);

    case 'GET_AUTH_STATE': {
      const auth = await getAuth();
      return ok<AuthState>({ loggedIn: !!auth, user: auth?.user ?? null });
    }

    case 'LOGIN':
      return ok(await api.login(message.email, message.password));

    case 'LOGOUT':
      await api.logout();
      return ok(null);

    case 'GET_SITE_DISABLED':
      return ok(await isSiteDisabled(message.hostname));

    case 'SET_SITE_DISABLED':
      await setSiteDisabled(message.hostname, message.disabled);
      return ok(null);

    case 'GET_REMINDER':
      return ok(await getReminder(message.tmdbId));

    case 'CLEAR_REMINDER':
      await clearReminder(message.tmdbId);
      return ok(null);
  }
}

function detectMovie(tabId: number): Promise<void> {
  const running = detecting.get(tabId);
  if (running) return running;
  const job = runDetection(tabId)
    .catch((err: unknown) => console.warn('[LUMEN] detection failed', err))
    .finally(() => detecting.delete(tabId));
  detecting.set(tabId, job);
  return job;
}

async function runDetection(tabId: number): Promise<void> {
  // Page metadata is read only now, after a long video was found.
  const meta = await sendToTopFrame<PageMetaResponse>(tabId, {
    type: 'GET_PAGE_META',
  });
  if (!meta) return log('skip: no answer from the top frame (site disabled?)');
  if (meta.isTvContent) return log('skip: JSON-LD says TV content', meta);
  if (!meta.rawTitle) return log('skip: page has no title');
  if (!(await getAuth())) return log('skip: not logged in');
  if (await isSiteDisabled(meta.hostname)) return log('skip: site disabled');

  const state = await getTabState(tabId);
  if (state.rawTitle === meta.rawTitle) {
    return log('skip: this page was handled already in this tab');
  }

  log('resolving', meta);
  const { best, alternatives, query } = await api.resolveMovie(
    meta.rawTitle,
    meta.hostname,
    meta.year,
  );
  log('resolved', { query, best: best && movieLabel(best), alternatives: alternatives.length });
  if (!best) {
    // Don't mark the page as handled: a reload retries (the backend caches
    // misses briefly, so this stays cheap) instead of staying stuck.
    await setTabState(tabId, { shownMovieIds: state.shownMovieIds });
    return;
  }

  const sameMovie = state.movie?.id === best.id;
  const alreadyShown = state.shownMovieIds.includes(best.id);
  await setTabState(tabId, {
    ...(sameMovie ? state : { shownMovieIds: state.shownMovieIds }),
    rawTitle: meta.rawTitle,
    movie: best,
    alternatives,
    shownMovieIds: alreadyShown
      ? state.shownMovieIds
      : [...state.shownMovieIds, best.id],
  });
  if (!alreadyShown) await showOverlay(tabId, 'detected', best, alternatives);
}

async function promptRating(tabId: number): Promise<void> {
  await detecting.get(tabId); // the movie may still be resolving
  const state = await getTabState(tabId);
  if (!state.movie || state.rated || state.finishPromptShown) return;
  await setTabState(tabId, { ...state, finishPromptShown: true });
  await clearReminder(state.movie.id); // rating now replaces the reminder
  await showOverlay(tabId, 'rate', state.movie, []);
}

function showOverlay(
  tabId: number,
  mode: OverlayMode,
  movie: Movie,
  alternatives: Movie[],
): Promise<unknown> {
  return sendToTopFrame(tabId, {
    type: 'SHOW_OVERLAY',
    mode,
    movie,
    alternatives,
  });
}

async function sendToTopFrame<R>(
  tabId: number,
  message: BackgroundToContent,
): Promise<R | null> {
  try {
    return await chrome.tabs.sendMessage<BackgroundToContent, R>(
      tabId,
      message,
      { frameId: 0 },
    );
  } catch {
    return null; // tab closed, or no content script in the top frame
  }
}

async function clearReminder(tmdbId: number): Promise<void> {
  await setReminder(tmdbId, null);
  await chrome.alarms.clear(`${REMINDER_PREFIX}${tmdbId}`);
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm.name.startsWith(REMINDER_PREFIX)) return;
  void (async () => {
    const tmdbId = Number(alarm.name.slice(REMINDER_PREFIX.length));
    const movie = await getReminder(tmdbId);
    if (!movie) return;
    chrome.notifications.create(alarm.name, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icon-128.png'),
      title: 'LUMEN',
      message: `Finished ${movieLabel(movie)}? Click to rate it.`,
      priority: 1,
    });
  })();
});

chrome.notifications.onClicked.addListener((notificationId) => {
  if (!notificationId.startsWith(REMINDER_PREFIX)) return;
  const tmdbId = notificationId.slice(REMINDER_PREFIX.length);
  chrome.notifications.clear(notificationId);
  void chrome.windows.create({
    url: chrome.runtime.getURL(`rate.html?tmdbId=${tmdbId}`),
    type: 'popup',
    width: 400,
    height: 540,
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void clearTabState(tabId);
});
