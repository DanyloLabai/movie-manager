import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { MoviesService } from '../movies/movies.service';
import { MovieResultDto } from '../movies/dto/movie-result.dto';
import { getErrorMessage } from '../common/utils/error.utils';

export const MIN_TOOL_RATING = 1;
export const MAX_TOOL_RATING = 10;
const MAX_TITLE_LENGTH = 200;
const MIN_YEAR = 1870;
const MAX_CANDIDATES = 5;

export type ChatToolActionType =
  | 'added_to_watchlist'
  | 'marked_watched'
  | 'rated';

/** A list change a chat tool actually made- returned to the frontend for the confirmation chip. */
export interface ChatToolAction {
  type: ChatToolActionType;
  tmdbId: number;
  title: string;
  posterUrl: string | null;
  mediaType: 'movie' | 'tv';
  releaseYear: string;
  rating?: number;
}

export interface MovieCandidate {
  title: string;
  year: string;
  mediaType: 'movie' | 'tv';
  posterUrl: string | null;
}

/** What the LLM gets back from a tool call. */
export type ChatToolResult =
  | { status: 'done'; title: string; year: string; rating?: number }
  | {
      status: 'already_in_list';
      title: string;
      year: string;
      isWatched: boolean;
    }
  | { status: 'ambiguous'; candidates: MovieCandidate[]; hint: string }
  | { status: 'not_found'; query: string }
  | { status: 'invalid_arguments'; error: string }
  | { status: 'error'; error: string };

export interface MovieLookupArgs {
  title: string;
  englishTitle?: string | null;
  year?: number | null;
  mediaType?: 'movie' | 'tv' | null;
}

export interface RatingArgs extends MovieLookupArgs {
  rating?: number | null;
}

type Resolution =
  | { status: 'found'; movie: MovieResultDto }
  | { status: 'ambiguous'; candidates: MovieResultDto[] }
  | { status: 'not_found' };

// Fields are nullable rather than optional: OpenAI strict tool schemas require every key to be present.
const lookupFields = {
  title: z
    .string()
    .describe(
      'The title exactly as the user referred to it, in any language (e.g. "Дюна", "Interstellar").',
    ),
  englishTitle: z
    .string()
    .nullable()
    .describe(
      'The original/English title if you know it and it differs from "title" (e.g. "Dune" for "Дюна"). Null otherwise.',
    ),
  year: z
    .number()
    .int()
    .nullable()
    .describe(
      'Release year, ONLY if the user stated it or picked it from candidates you offered. Never guess. Null otherwise.',
    ),
  mediaType: z
    .enum(['movie', 'tv'])
    .nullable()
    .describe(
      '"movie" or "tv" when the user clearly means one of them, null when unclear.',
    ),
};

const ratingDescription = `Rating from ${MIN_TOOL_RATING} to ${MAX_TOOL_RATING} (half points allowed, e.g. 7.5).`;

@Injectable()
export class ChatToolsService {
  private readonly logger = new Logger(ChatToolsService.name);

  constructor(private readonly moviesService: MoviesService) {}

  /**
   * Builds the tool set for one chat request. userId comes from the JWT and is
   * bound here- it is never part of a tool's input schema, so the LLM cannot
   * act on another user. Every successful change is pushed into `actions`.
   */
  buildTools(userId: number, actions: ChatToolAction[]): ToolSet {
    return {
      add_to_watchlist: tool({
        description:
          "Add a movie or TV show to the user's watchlist (planned to watch).",
        inputSchema: z.object(lookupFields),
        execute: (input: MovieLookupArgs) =>
          this.addToWatchlist(userId, input, actions),
      }),
      mark_as_watched: tool({
        description:
          'Mark a movie or TV show as watched, optionally with a rating. Adds it to the list first if needed.',
        inputSchema: z.object({
          ...lookupFields,
          rating: z
            .number()
            .nullable()
            .describe(`${ratingDescription} Null if the user gave none.`),
        }),
        execute: (input: RatingArgs) =>
          this.markAsWatched(userId, input, actions),
      }),
      rate_movie: tool({
        description:
          'Rate a movie or TV show. Rating also marks it as watched and adds it to the list if needed.',
        inputSchema: z.object({
          ...lookupFields,
          rating: z.number().describe(ratingDescription),
        }),
        execute: (input: RatingArgs) => this.rateMovie(userId, input, actions),
      }),
    };
  }

  async addToWatchlist(
    userId: number,
    args: MovieLookupArgs,
    actions: ChatToolAction[],
  ): Promise<ChatToolResult> {
    const invalid = this.validate(args);
    if (invalid) return invalid;

    return this.withMovie(args, async (movie) => {
      const existing = await this.moviesService.getMovieUserStatus(
        userId,
        movie.id,
      );
      if (existing) {
        return {
          status: 'already_in_list',
          title: movie.title,
          year: movie.releaseYear,
          isWatched: existing.isWatched,
        };
      }
      await this.ensureInList(userId, movie);
      actions.push(this.toAction('added_to_watchlist', movie));
      return { status: 'done', title: movie.title, year: movie.releaseYear };
    });
  }

  async markAsWatched(
    userId: number,
    args: RatingArgs,
    actions: ChatToolAction[],
  ): Promise<ChatToolResult> {
    const invalid =
      this.validate(args) ?? this.validateRating(args.rating, false);
    if (invalid) return invalid;

    return this.withMovie(args, async (movie) => {
      await this.ensureInList(userId, movie);
      await this.moviesService.markAsWatched(userId, movie.id);
      const rating = args.rating ?? undefined;
      const saved =
        rating !== undefined
          ? await this.moviesService.rateMovie(userId, movie.id, rating)
          : null;
      const savedRating = saved?.rating ?? undefined;
      actions.push(this.toAction('marked_watched', movie, savedRating));
      return {
        status: 'done',
        title: movie.title,
        year: movie.releaseYear,
        ...(savedRating !== undefined && { rating: savedRating }),
      };
    });
  }

  async rateMovie(
    userId: number,
    args: RatingArgs,
    actions: ChatToolAction[],
  ): Promise<ChatToolResult> {
    const invalid =
      this.validate(args) ?? this.validateRating(args.rating, true);
    if (invalid) return invalid;

    return this.withMovie(args, async (movie) => {
      await this.ensureInList(userId, movie);
      const saved = await this.moviesService.rateMovie(
        userId,
        movie.id,
        args.rating as number,
      );
      actions.push(this.toAction('rated', movie, saved.rating));
      return {
        status: 'done',
        title: movie.title,
        year: movie.releaseYear,
        rating: saved.rating,
      };
    });
  }

  private validate(args: MovieLookupArgs): ChatToolResult | null {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    if (!title) {
      return { status: 'invalid_arguments', error: 'title must not be empty' };
    }
    if (title.length > MAX_TITLE_LENGTH) {
      return { status: 'invalid_arguments', error: 'title is too long' };
    }
    if (args.year !== undefined && args.year !== null) {
      const maxYear = new Date().getFullYear() + 10;
      if (
        !Number.isInteger(args.year) ||
        args.year < MIN_YEAR ||
        args.year > maxYear
      ) {
        return {
          status: 'invalid_arguments',
          error: `year must be an integer between ${MIN_YEAR} and ${maxYear}`,
        };
      }
    }
    return null;
  }

  private validateRating(
    rating: number | null | undefined,
    required: boolean,
  ): ChatToolResult | null {
    if (rating === undefined || rating === null) {
      return required
        ? { status: 'invalid_arguments', error: 'rating is required' }
        : null;
    }
    if (
      !Number.isFinite(rating) ||
      rating < MIN_TOOL_RATING ||
      rating > MAX_TOOL_RATING
    ) {
      return {
        status: 'invalid_arguments',
        error: `rating must be between ${MIN_TOOL_RATING} and ${MAX_TOOL_RATING}`,
      };
    }
    return null;
  }

  /** Resolves the movie, runs `action` on it, and turns lookup/DB failures into results the LLM can explain. */
  private async withMovie(
    args: MovieLookupArgs,
    action: (movie: MovieResultDto) => Promise<ChatToolResult>,
  ): Promise<ChatToolResult> {
    try {
      const resolution = await this.resolveMovie(args);
      if (resolution.status === 'not_found') {
        return { status: 'not_found', query: args.title.trim() };
      }
      if (resolution.status === 'ambiguous') {
        return {
          status: 'ambiguous',
          candidates: resolution.candidates.map((m) => ({
            title: m.title,
            year: m.releaseYear,
            mediaType: m.mediaType,
            posterUrl: m.posterUrl,
          })),
          hint: 'Nothing was changed. Ask the user which one they mean, then call the tool again with that year.',
        };
      }
      return await action(resolution.movie);
    } catch (err: unknown) {
      this.logger.error(`Chat tool failed: ${getErrorMessage(err)}`);
      return { status: 'error', error: 'Could not update the list right now' };
    }
  }

  /**
   * Searches TMDB with the app's usual search (en-US, which also matches
   * translated titles like "Дюна"), falling back to the English title. Never
   * guesses between same-title entries when no year was given.
   */
  async resolveMovie(args: MovieLookupArgs): Promise<Resolution> {
    const queries = [args.title, args.englishTitle]
      .map((q) => q?.trim())
      .filter((q): q is string => !!q)
      .filter((q, i, all) => all.indexOf(q) === i);

    let results: MovieResultDto[] = [];
    for (const query of queries) {
      results = await this.moviesService.searchMovies(query);
      if (results.length > 0) break;
    }
    if (args.mediaType) {
      results = results.filter((r) => r.mediaType === args.mediaType);
    }
    if (results.length === 0) return { status: 'not_found' };

    const names = new Set(queries.map(normalizeTitle));
    const isExact = (m: MovieResultDto) =>
      names.has(normalizeTitle(m.title)) ||
      names.has(normalizeTitle(m.originalTitle));
    const exact = results.filter(isExact);

    if (args.year) {
      const sameYear = results.filter(
        (r) => Number(r.releaseYear) === args.year,
      );
      const exactSameYear = sameYear.filter(isExact);
      const pool = exactSameYear.length > 0 ? exactSameYear : sameYear;
      if (pool.length === 1) return { status: 'found', movie: pool[0] };
      if (pool.length > 1) {
        return {
          status: 'ambiguous',
          candidates: pool.slice(0, MAX_CANDIDATES),
        };
      }
      // Nothing from that year- show what does exist instead of picking one.
      const fallback = exact.length > 0 ? exact : results;
      return {
        status: 'ambiguous',
        candidates: fallback.slice(0, MAX_CANDIDATES),
      };
    }

    if (exact.length === 1) return { status: 'found', movie: exact[0] };
    if (exact.length > 1) {
      return {
        status: 'ambiguous',
        candidates: exact.slice(0, MAX_CANDIDATES),
      };
    }
    if (results.length === 1) return { status: 'found', movie: results[0] };
    return {
      status: 'ambiguous',
      candidates: results.slice(0, MAX_CANDIDATES),
    };
  }

  /** Adds the movie unless it is already in the user's list (watchlist or watched). */
  private async ensureInList(userId: number, movie: MovieResultDto) {
    try {
      await this.moviesService.addToWatchlist(
        userId,
        movie.id,
        movie.title,
        movie.posterUrl ?? undefined,
        movie.mediaType,
        movie.releaseDate ?? undefined,
      );
    } catch (err: unknown) {
      if (!(err instanceof BadRequestException)) throw err;
    }
  }

  private toAction(
    type: ChatToolActionType,
    movie: MovieResultDto,
    rating?: number | null,
  ): ChatToolAction {
    return {
      type,
      tmdbId: movie.id,
      title: movie.title,
      posterUrl: movie.posterUrl,
      mediaType: movie.mediaType,
      releaseYear: movie.releaseYear,
      ...(rating !== undefined && rating !== null && { rating }),
    };
  }
}

function normalizeTitle(title: string | null | undefined): string {
  return (title ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
