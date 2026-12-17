// LUMEN backend client. Imported only by the background service worker- the
// only part of the extension that holds tokens or talks to the network.
import { getAuth, setAuth, type StoredAuth } from './shared/storage';
import type { AuthUser, Movie, ResolveResult } from './shared/types';

/** LUMEN backend, set at build time via VITE_API_URL. */
export const API_URL = (
  import.meta.env.VITE_API_URL || 'http://localhost:3000'
).replace(/\/+$/, '');

// The backend returns the refresh token in the body (instead of an httpOnly
// cookie) for this platform, same as for the mobile app.
const PLATFORM_HEADERS = { 'X-Client-Platform': 'extension' };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  user: AuthUser;
}

async function parseError(res: Response): Promise<ApiError> {
  let message = `Request failed (${res.status})`;
  try {
    const body = (await res.json()) as { message?: string };
    if (body.message) message = body.message;
  } catch {
    /* non-JSON error body */
  }
  return new ApiError(message, res.status);
}

async function storeTokens(data: TokenResponse, previous?: StoredAuth) {
  const refreshToken = data.refresh_token ?? previous?.refreshToken;
  if (!refreshToken) throw new ApiError('No refresh token returned', 500);
  await setAuth({
    accessToken: data.access_token,
    refreshToken,
    user: data.user,
  });
}

export async function login(email: string, password: string): Promise<AuthUser> {
  const res = await fetch(`${API_URL}/api/auth/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...PLATFORM_HEADERS },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as TokenResponse;
  await storeTokens(data);
  return data.user;
}

export async function logout(): Promise<void> {
  const auth = await getAuth();
  await setAuth(null);
  if (!auth) return;
  // Best effort: revoke the refresh token server-side.
  await fetch(`${API_URL}/api/auth/logout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      ...PLATFORM_HEADERS,
    },
    body: JSON.stringify({ refresh_token: auth.refreshToken }),
  }).catch(() => undefined);
}

// Access tokens live 15 minutes; concurrent 401s share one refresh.
let refreshing: Promise<StoredAuth | null> | null = null;

function refreshTokens(): Promise<StoredAuth | null> {
  refreshing ??= (async () => {
    const auth = await getAuth();
    if (!auth) return null;
    const res = await fetch(`${API_URL}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...PLATFORM_HEADERS },
      body: JSON.stringify({ refresh_token: auth.refreshToken }),
    });
    if (!res.ok) {
      // Refresh token expired or revoked: the user has to log in again.
      await setAuth(null);
      return null;
    }
    await storeTokens((await res.json()) as TokenResponse, auth);
    return getAuth();
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const send = (token: string) =>
    fetch(`${API_URL}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...PLATFORM_HEADERS,
        ...init.headers,
      },
    });

  let auth = await getAuth();
  if (!auth) throw new ApiError('Not logged in', 401);
  let res = await send(auth.accessToken);
  if (res.status === 401) {
    auth = await refreshTokens();
    if (!auth) throw new ApiError('Session expired, please log in again', 401);
    res = await send(auth.accessToken);
  }
  if (!res.ok) throw await parseError(res);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** Sends only the raw title, an optional year and the hostname- never the page URL. */
export function resolveMovie(
  rawTitle: string,
  hostname: string,
  year?: number,
): Promise<ResolveResult> {
  return request<ResolveResult>('/api/movies/resolve', {
    method: 'POST',
    body: JSON.stringify({
      rawTitle,
      pageUrl: hostname,
      ...(year !== undefined && { year }),
    }),
  });
}

/** Same sequence the web app uses: add (if missing) -> watched -> rate. */
export async function markWatched(movie: Movie, rating?: number): Promise<void> {
  try {
    await request('/api/movies/watchlist', {
      method: 'POST',
      body: JSON.stringify({
        tmdbId: movie.id,
        title: movie.title,
        mediaType: movie.mediaType,
        ...(movie.posterUrl && { posterUrl: movie.posterUrl }),
        ...(movie.releaseDate && { releaseDate: movie.releaseDate }),
      }),
    });
  } catch (err) {
    // 400 = already in the list, which is fine.
    if (!(err instanceof ApiError && err.status === 400)) throw err;
  }
  await request(`/api/movies/watchlist/${movie.id}/watched`, { method: 'POST' });
  if (rating !== undefined) await rateMovie(movie, rating);
}

/** Rating only- for a movie that was just marked as watched. */
export async function rateMovie(movie: Movie, rating: number): Promise<void> {
  await request(`/api/movies/watchlist/${movie.id}/rate`, {
    method: 'PATCH',
    body: JSON.stringify({ rating }),
  });
}
