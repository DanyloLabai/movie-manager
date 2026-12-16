/** Subset of the backend MovieResultDto the extension uses. */
export interface Movie {
  id: number;
  title: string;
  originalTitle: string;
  releaseYear: string;
  releaseDate: string | null;
  posterUrl: string | null;
  mediaType: 'movie' | 'tv';
}

export interface ResolveResult {
  query: string;
  best: Movie | null;
  alternatives: Movie[];
}

export interface PageMeta {
  rawTitle: string;
  year?: number;
  hostname: string;
  /** JSON-LD says this page is a TV episode/series- skipped in the MVP. */
  isTvContent: boolean;
}

export interface AuthUser {
  id: number;
  username: string;
  email?: string;
}

export function movieLabel(movie: Movie): string {
  return movie.releaseYear && movie.releaseYear !== 'N/A'
    ? `${movie.title} (${movie.releaseYear})`
    : movie.title;
}
