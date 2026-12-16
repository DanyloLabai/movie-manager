// Only the background service worker and extension pages use this module.
// Content scripts never touch chrome.storage (tokens live here).
import type { AuthUser, Movie } from './types';

export interface StoredAuth {
  accessToken: string;
  refreshToken: string;
  user: AuthUser;
}

/** Per-tab state, kept in storage.session so it survives the service worker being suspended. */
export interface TabState {
  /** Raw title of the page the current movie was resolved from. */
  rawTitle?: string;
  movie?: Movie;
  alternatives?: Movie[];
  /** Movies already offered in this tab- never shown twice. */
  shownMovieIds: number[];
  markedWatched?: boolean;
  rated?: boolean;
  finishPromptShown?: boolean;
}

const AUTH_KEY = 'auth';
const DISABLED_SITES_KEY = 'disabledSites';
const REMINDERS_KEY = 'reminders';
const tabKey = (tabId: number) => `tab:${tabId}`;

export async function getAuth(): Promise<StoredAuth | null> {
  const data = await chrome.storage.local.get(AUTH_KEY);
  return (data[AUTH_KEY] as StoredAuth | undefined) ?? null;
}

export async function setAuth(auth: StoredAuth | null): Promise<void> {
  if (auth) await chrome.storage.local.set({ [AUTH_KEY]: auth });
  else await chrome.storage.local.remove(AUTH_KEY);
}

async function getDisabledSites(): Promise<string[]> {
  const data = await chrome.storage.local.get(DISABLED_SITES_KEY);
  return (data[DISABLED_SITES_KEY] as string[] | undefined) ?? [];
}

export async function isSiteDisabled(hostname: string): Promise<boolean> {
  return (await getDisabledSites()).includes(hostname);
}

export async function setSiteDisabled(
  hostname: string,
  disabled: boolean,
): Promise<void> {
  const sites = new Set(await getDisabledSites());
  if (disabled) sites.add(hostname);
  else sites.delete(hostname);
  await chrome.storage.local.set({ [DISABLED_SITES_KEY]: [...sites] });
}

async function getReminders(): Promise<Record<string, Movie>> {
  const data = await chrome.storage.local.get(REMINDERS_KEY);
  return (data[REMINDERS_KEY] as Record<string, Movie> | undefined) ?? {};
}

export async function getReminder(tmdbId: number): Promise<Movie | null> {
  return (await getReminders())[tmdbId] ?? null;
}

export async function setReminder(
  tmdbId: number,
  movie: Movie | null,
): Promise<void> {
  const reminders = await getReminders();
  if (movie) reminders[tmdbId] = movie;
  else delete reminders[tmdbId];
  await chrome.storage.local.set({ [REMINDERS_KEY]: reminders });
}

export async function getTabState(tabId: number): Promise<TabState> {
  const data = await chrome.storage.session.get(tabKey(tabId));
  return (data[tabKey(tabId)] as TabState | undefined) ?? { shownMovieIds: [] };
}

export async function setTabState(
  tabId: number,
  state: TabState,
): Promise<void> {
  await chrome.storage.session.set({ [tabKey(tabId)]: state });
}

export async function clearTabState(tabId: number): Promise<void> {
  await chrome.storage.session.remove(tabKey(tabId));
}
