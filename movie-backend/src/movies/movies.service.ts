import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Inject,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { InjectRepository } from '@nestjs/typeorm';
import { WatchlistItem } from './watchlist-entity';
import { NotificationsService } from 'src/notifications/notifications.service';
import { In, MoreThan, MoreThanOrEqual, Repository } from 'typeorm';
import { APP_TIME_ZONE, startOfDayInTimeZone } from '../common/timezone.util';
import {
  TmdbMultiSearchResponseDto,
  TmdbMultiSearchResultDto,
} from './dto/multi-search-res.dto';
import { MovieResultDto } from './dto/movie-result.dto';
import { MovieDetailsResponse } from './dto/movies-details-response.dto';
import { isAxiosError } from 'axios';
import { TmdbTvDetailsResponse } from './dto/tv-details-response.dto';
import { MovieDetailsExtendedDto } from './dto/movie-details-extended.dto';
import { SmartSearchQueryDto } from './dto/smart-search-query.dto';
import { MovieFilterQueryDto } from './dto/movie-filter-query.dto';
import { BecauseYouWatchedResponseDto } from './dto/because-you-watched-response.dto';
import { ActorDetailsDto } from './dto/actor-details.dto';
import { CastMemberDto } from './dto/cast-member.dto';
import { GenreDto } from './dto/genre.dto';
import Groq from 'groq-sdk';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { Cron } from '@nestjs/schedule';
import { User } from 'src/users/users.entity';
import { TmdbVideoDto } from './dto/video.dto';
import { TmdbAppendedFieldsDto } from './dto/credits.dto';
import {
  TmdbCombinedCreditsCastDto,
  TmdbPersonRecordDto,
} from './dto/person.dto';
import { WatchProviderDto } from './dto/watch-provider.dto';
import {
  VectorService,
  MovieEmbeddingMetadata,
} from 'src/vector/vector.service';
import { ActivityService } from 'src/activity/activity.service';
import { SearchHistoryService } from 'src/search-history/search-history.service';
import { AchievementsService } from 'src/achievements/achievements.service';
import { getErrorMessage } from '../common/utils/error.utils';
import { AiUsageLogService } from 'src/ai-chat/ai-usage-log.service';
import { ResolveMovieResponseDto } from './dto/resolve-movie.dto';
import { cleanRawTitle, normalizeForMatch } from './utils/raw-title.util';

interface RecommendationsCacheEntry {
  movies: MovieResultDto[];
  generatedAt: string;
}

const FAVORITES_LIMIT = 10;
const RESOLVE_ALTERNATIVES_LIMIT = 3;
const RESOLVE_LLM_TIMEOUT_MS = 8000;
const RESOLVE_MISS_TTL_MS = 10 * 60 * 1000;

@Injectable()
export class MoviesService {
  private readonly logger = new Logger(MoviesService.name);
  private readonly tmdbToken: string;
  private readonly baseUrl = 'https://api.themoviedb.org/3';
  private readonly resendApiKey: string;
  private readonly frontendUrl: string;
  private groq: Groq;
  private readonly BECAUSE_YOU_WATCHED_RATING_THRESHOLD = 6;
  private readonly BECAUSE_YOU_WATCHED_LIMIT = 12;

  private readonly TTL_24H: number;
  private readonly TTL_1H: number;
  private readonly TTL_7D: number;

  private readonly SEARCH_RESULTS_LIMIT: number;
  private readonly TRENDING_LIMIT: number;
  private readonly UPCOMING_LIMIT: number;
  private readonly SIMILAR_LIMIT: number;
  private readonly ACTOR_KNOWN_FOR_LIMIT: number;
  private readonly CAST_LIMIT: number;
  private readonly PROFILE_RECENT_LIMIT: number;
  private readonly PROFILE_FAVORITES_LIMIT: number;
  private readonly PROFILE_DETAILS_CONCURRENCY: number;
  private readonly PROFILE_TOP_RATED_LIMIT: number;
  private readonly RECOMMENDATIONS_LIMIT: number;
  private readonly RECOMMENDATIONS_REFERENCE_LIMIT: number;
  private readonly GENRE_DISTRIBUTION_LIMIT: number;

  private readonly MIN_RATING = 0;
  private readonly MAX_RATING = 10;
  private readonly RATING_STEP = 0.5;

  private readonly TV_GENRE_ALIASES: Record<string, string[]> = {
    'Sci-Fi & Fantasy': ['Science Fiction', 'Fantasy'],
    'Action & Adventure': ['Action', 'Adventure'],
    'War & Politics': ['War'],
  };

  private readonly EXCLUDED_TV_GENRE_IDS = new Set([10763, 10764, 10767]);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    @InjectRepository(User)
    private usersRepo: Repository<User>,
    @InjectRepository(WatchlistItem)
    private watchlistRepo: Repository<WatchlistItem>,
    private readonly vectorService: VectorService,
    private readonly activityService: ActivityService,
    private readonly searchHistoryService: SearchHistoryService,
    private readonly achievementsService: AchievementsService,
    private readonly notificationsService: NotificationsService,
    private readonly aiUsageLogService: AiUsageLogService,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
  ) {
    this.tmdbToken = this.configService.get<string>('TMDB_API_TOKEN') as string;
    if (!this.tmdbToken) {
      throw new Error('TMDB_API_TOKEN is not set in environment variables');
    }

    const groqKey = this.configService.get<string>('GROQ_API_KEY') || '';
    this.groq = new Groq({ apiKey: groqKey });

    this.resendApiKey = this.configService.get<string>('RESEND_API_KEY') || '';
    this.frontendUrl =
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:5173';

    this.TTL_24H = this.configService.get<number>('CACHE_TTL_24H') || 86400000;
    this.TTL_1H = this.configService.get<number>('CACHE_TTL_1H') || 3600000;
    this.TTL_7D = this.configService.get<number>('CACHE_TTL_7D') || 604800000;

    this.SEARCH_RESULTS_LIMIT =
      this.configService.get<number>('SEARCH_RESULTS_LIMIT') || 20;
    this.TRENDING_LIMIT =
      this.configService.get<number>('TRENDING_LIMIT') || 12;
    this.UPCOMING_LIMIT =
      this.configService.get<number>('UPCOMING_LIMIT') || 16;
    this.SIMILAR_LIMIT = this.configService.get<number>('SIMILAR_LIMIT') || 10;
    this.ACTOR_KNOWN_FOR_LIMIT =
      this.configService.get<number>('ACTOR_KNOWN_FOR_LIMIT') || 20;
    this.CAST_LIMIT = this.configService.get<number>('CAST_LIMIT') || 12;
    this.PROFILE_RECENT_LIMIT =
      this.configService.get<number>('PROFILE_RECENT_LIMIT') || 10;
    this.PROFILE_FAVORITES_LIMIT =
      this.configService.get<number>('PROFILE_FAVORITES_LIMIT') || 5;
    this.PROFILE_DETAILS_CONCURRENCY =
      Number(this.configService.get<number>('PROFILE_DETAILS_CONCURRENCY')) ||
      8;
    this.PROFILE_TOP_RATED_LIMIT =
      this.configService.get<number>('PROFILE_TOP_RATED_LIMIT') || 3;

    this.RECOMMENDATIONS_LIMIT =
      this.configService.get<number>('RECOMMENDATIONS_LIMIT') || 20;

    this.RECOMMENDATIONS_REFERENCE_LIMIT =
      this.configService.get<number>('RECOMMENDATIONS_REFERENCE_LIMIT') || 10;
    this.GENRE_DISTRIBUTION_LIMIT =
      this.configService.get<number>('GENRE_DISTRIBUTION_LIMIT') || 5;
  }

  private warnAndReturnNull(context: string) {
    return (err: unknown): null => {
      this.logger.warn(`${context} failed: ${getErrorMessage(err)}`);
      return null;
    };
  }

  private async makeRequestWithRetry<T>(
    request: () => Promise<{ data: T }>,
    maxRetries: number = 3,
    initialDelay: number = 1000,
  ): Promise<{ data: T }> {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        return await request();
      } catch (error: unknown) {
        if (
          isAxiosError(error) &&
          error.response?.status === 429 &&
          attempt < maxRetries - 1
        ) {
          const delay = initialDelay * Math.pow(2, attempt);
          this.logger.warn(
            `Rate limited (429). Retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`,
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
        } else {
          throw error;
        }
      }
    }
    throw new Error('Max retries exceeded');
  }

  private async fetchTmdbMultiSearch(
    query: string,
  ): Promise<TmdbMultiSearchResultDto[]> {
    const requests = [1, 2].map((page) =>
      firstValueFrom(
        this.httpService.get<TmdbMultiSearchResponseDto>(
          `${this.baseUrl}/search/multi`,
          {
            params: { query, language: 'en-US', page },
            headers: { Authorization: `Bearer ${this.tmdbToken}` },
          },
        ),
      ).catch(this.warnAndReturnNull('TMDB /search/multi')),
    );

    const responses = await Promise.all(requests);
    let allResults: TmdbMultiSearchResultDto[] = [];

    responses.forEach((res) => {
      if (res?.data?.results) {
        const existingIds = new Set(allResults.map((item) => item.id));
        const newItems = res.data.results.filter(
          (item) => !existingIds.has(item.id),
        );
        allResults = [...allResults, ...newItems];
      }
    });

    return allResults;
  }

  async searchMovies(
    query: string,
    userId?: number,
    options?: { skipHistory?: boolean },
  ): Promise<MovieResultDto[]> {
    if (userId !== undefined && !options?.skipHistory) {
      this.searchHistoryService
        .logSearch(userId, query)
        .catch((err: unknown) =>
          this.logger.error(
            `Failed to log search history: ${getErrorMessage(err)}`,
          ),
        );
    }

    const cacheKey = `search_v3:${query.toLowerCase().trim().replace(/\s+/g, '_')}`;

    const cached = await this.cacheManager.get<MovieResultDto[]>(cacheKey);
    if (cached) return cached;

    try {
      const allResults = await this.fetchTmdbMultiSearch(query);
      if (allResults.length === 0) return [];

      const results = allResults
        .filter(
          (item: TmdbMultiSearchResultDto) =>
            (item.media_type === 'movie' || item.media_type === 'tv') &&
            item.original_language !== 'ru' &&
            item.poster_path,
        )
        .sort((a, b) => {
          const scoreA = (a.vote_average || 0) * (a.vote_count || 0);
          const scoreB = (b.vote_average || 0) * (b.vote_count || 0);
          return scoreB - scoreA;
        })
        .slice(0, 70)
        .map((media: TmdbMultiSearchResultDto) =>
          this.mapMediaToDto(media, media.media_type as 'movie' | 'tv'),
        );

      if (results.length > 0) {
        await this.cacheManager.set(cacheKey, results, this.TTL_24H);
      }
      return results;
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Search error: ${errorMsg}`);
      return [];
    }
  }

  /**
   * Turns a raw page title (from the browser extension) into the best TMDB
   * movie match plus a few alternatives. Movies only- TV is out of scope for
   * the extension MVP. If the cleaned title finds nothing, one cheap LLM call
   * normalizes it and the search is retried once.
   */
  async resolveMovie(
    userId: number,
    rawTitle: string,
    year?: number,
    pageUrl?: string,
  ): Promise<ResolveMovieResponseDto> {
    const hostname = this.hostnameOf(pageUrl);
    const cleaned = cleanRawTitle(rawTitle, hostname);
    const targetYear = year ?? cleaned.year;
    const empty: ResolveMovieResponseDto = {
      query: cleaned.title,
      best: null,
      alternatives: [],
    };
    if (!cleaned.title) return empty;

    // Bump the version whenever cleaning/ranking changes, so stale misses go away.
    const cacheKey = `resolve_v2:${normalizeForMatch(rawTitle)}:${targetYear ?? 'any'}:${hostname ?? ''}`;
    const cached =
      await this.cacheManager.get<ResolveMovieResponseDto>(cacheKey);
    if (cached) return cached;

    let result = await this.rankMovieMatches(cleaned.title, targetYear);
    if (!result.best) {
      const normalized = await this.normalizeTitleWithLlm(
        userId,
        rawTitle,
        hostname,
      );
      if (
        normalized &&
        normalizeForMatch(normalized.title) !== normalizeForMatch(cleaned.title)
      ) {
        result = await this.rankMovieMatches(
          normalized.title,
          targetYear ?? normalized.year,
        );
      }
    }

    // Misses are cached only briefly: TMDB may add the title later, and a
    // transient TMDB/LLM failure shouldn't stick.
    await this.cacheManager.set(
      cacheKey,
      result,
      result.best ? this.TTL_24H : RESOLVE_MISS_TTL_MS,
    );
    return result;
  }

  private hostnameOf(pageUrl?: string): string | undefined {
    if (!pageUrl) return undefined;
    try {
      return new URL(pageUrl.includes('://') ? pageUrl : `https://${pageUrl}`)
        .hostname;
    } catch {
      return undefined;
    }
  }

  private async rankMovieMatches(
    query: string,
    year?: number,
  ): Promise<ResolveMovieResponseDto> {
    const movies = (await this.searchMovies(query)).filter(
      (m) => m.mediaType === 'movie',
    );
    const target = normalizeForMatch(query);
    const score = (m: MovieResultDto) => {
      const exactTitle =
        normalizeForMatch(m.title) === target ||
        normalizeForMatch(m.originalTitle) === target;
      const releaseYear = Number(m.releaseYear);
      // An off-by-one year (festival vs. release date) only counts for an
      // exact title- otherwise it lifts unrelated movies from nearby years.
      const yearScore = !year
        ? 0
        : releaseYear === year
          ? 50
          : exactTitle && Math.abs(releaseYear - year) === 1
            ? 20
            : 0;
      return (exactTitle ? 100 : 0) + yearScore;
    };
    // searchMovies is already sorted by popularity, so ties keep that order.
    const ranked = movies
      .map((movie, index) => ({ movie, index, score: score(movie) }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((r) => r.movie);

    return {
      query,
      best: ranked[0] ?? null,
      alternatives: ranked.slice(1, 1 + RESOLVE_ALTERNATIVES_LIMIT),
    };
  }

  /** Returns null on any failure or timeout- resolving must never 500 because of the LLM. */
  private async normalizeTitleWithLlm(
    userId: number,
    rawTitle: string,
    hostname?: string,
  ): Promise<{ title: string; year?: number } | null> {
    try {
      const startedAt = Date.now();
      const completion = await this.groq.chat.completions.create(
        {
          model: 'openai/gpt-oss-120b',
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'user',
              content:
                'This is the title of a web page where someone is watching a movie' +
                (hostname ? ` (site: ${hostname})` : '') +
                `: "${rawTitle}".\n` +
                'Return the real movie title as listed on TMDB (original or English title) and its release year if present. ' +
                // The model often doesn't know recent releases- a cleaned-up
                // title is still far more searchable than null.
                "If you don't recognize the movie, return the title exactly as it appears on the page, but without the site name, " +
                'quality tags and words like "watch online" / "дивитися онлайн" / "смотреть онлайн", in the original language. ' +
                'Respond ONLY with JSON of the shape {"title": string | null, "year": number | null}. ' +
                'Use null for title only if the page clearly is not about a movie.',
            },
          ],
        },
        { timeout: RESOLVE_LLM_TIMEOUT_MS, maxRetries: 0 },
      );

      this.aiUsageLogService
        .logUsage({
          userId,
          provider: 'groq',
          wasFailover: false,
          requestType: 'title_resolve',
          tokenCount: completion.usage?.total_tokens ?? null,
          latencyMs: Date.now() - startedAt,
        })
        .catch((err: unknown) =>
          this.logger.warn(`AI usage logging failed: ${getErrorMessage(err)}`),
        );

      const parsed = JSON.parse(
        completion.choices[0]?.message?.content || '{}',
      ) as { title?: unknown; year?: unknown };
      const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
      if (!title) return null;
      const llmYear = Number(parsed.year);
      return {
        title,
        ...(Number.isInteger(llmYear) && llmYear > 1870 && { year: llmYear }),
      };
    } catch (error: unknown) {
      this.logger.warn(
        `Title normalization via LLM failed: ${getErrorMessage(error)}`,
      );
      return null;
    }
  }

  async smartSearchMovies(
    dto: SmartSearchQueryDto,
    userId: number,
  ): Promise<MovieResultDto[]> {
    this.searchHistoryService
      .logSearch(userId, dto.query)
      .catch((err: unknown) =>
        this.logger.error(
          `Failed to log search history: ${getErrorMessage(err)}`,
        ),
      );

    const { results: literalResults, hadTitleMatches } =
      await this.searchLiteralWithFilters(dto, userId);
    if (literalResults.length > 0) return literalResults;

    // A literal title match exists for this query but none satisfy the
    // filters- fall back to semantic recs would just return unrelated
    // movies that happen to fit the filters, not "бетмен"-like results.
    if (hadTitleMatches) return [];

    const docs = await this.vectorService.searchSimilarMoviesFiltered(
      dto.query,
      {
        genreId: dto.genreId,
        yearFrom: dto.yearFrom,
        yearTo: dto.yearTo,
        minRating: dto.minRating,
        runtimeFrom: dto.runtimeFrom,
        runtimeTo: dto.runtimeTo,
        excludeWatched: dto.excludeWatched,
      },
      userId,
      20,
    );

    return this.hydrateEmbeddingDocs(docs);
  }

  private async searchLiteralWithFilters(
    dto: SmartSearchQueryDto,
    userId: number,
  ): Promise<{ results: MovieResultDto[]; hadTitleMatches: boolean }> {
    const allResults = await this.fetchTmdbMultiSearch(dto.query);

    // Basic eligibility only (media type, language, has a poster)- this is
    // what determines whether the query is actually naming a real title, as
    // opposed to a vibe/concept phrase that legitimately has no literal match.
    const titleMatches = allResults.filter(
      (item: TmdbMultiSearchResultDto) =>
        (item.media_type === 'movie' || item.media_type === 'tv') &&
        item.original_language !== 'ru' &&
        !!item.poster_path,
    );
    if (titleMatches.length === 0) {
      return { results: [], hadTitleMatches: false };
    }

    let watchedTmdbIds: Set<number> | null = null;
    if (dto.excludeWatched) {
      const watched = await this.watchlistRepo.find({
        where: { user: { id: userId }, isWatched: true },
        select: ['tmdbId'],
      });
      watchedTmdbIds = new Set(watched.map((w) => w.tmdbId));
    }

    let candidates = titleMatches.filter((item: TmdbMultiSearchResultDto) => {
      if (
        dto.genreId !== undefined &&
        !(item.genre_ids || []).includes(dto.genreId)
      ) {
        return false;
      }

      const year = parseInt(
        (item.release_date || item.first_air_date || '').split('-')[0],
        10,
      );
      if (dto.yearFrom !== undefined && (!year || year < dto.yearFrom))
        return false;
      if (dto.yearTo !== undefined && (!year || year > dto.yearTo))
        return false;

      if (
        dto.minRating !== undefined &&
        (item.vote_average || 0) < dto.minRating
      ) {
        return false;
      }

      if (watchedTmdbIds?.has(item.id)) return false;

      return true;
    });

    candidates = candidates
      .sort((a, b) => {
        const scoreA = (a.vote_average || 0) * (a.vote_count || 0);
        const scoreB = (b.vote_average || 0) * (b.vote_count || 0);
        return scoreB - scoreA;
      })
      .slice(0, 40);

    if (dto.runtimeFrom !== undefined || dto.runtimeTo !== undefined) {
      const withRuntime = await Promise.all(
        candidates.map(async (item) => {
          try {
            const details = await this.getMovieDetails(
              item.id,
              item.media_type,
            );
            return { item, runtime: details.runtime ?? null };
          } catch {
            return { item, runtime: null };
          }
        }),
      );

      candidates = withRuntime
        .filter(({ runtime }) => {
          if (runtime === null) return false;
          if (dto.runtimeFrom !== undefined && runtime < dto.runtimeFrom)
            return false;
          if (dto.runtimeTo !== undefined && runtime > dto.runtimeTo)
            return false;
          return true;
        })
        .map(({ item }) => item);
    }

    return {
      results: candidates
        .slice(0, 20)
        .map((media) =>
          this.mapMediaToDto(media, media.media_type as 'movie' | 'tv'),
        ),
      hadTitleMatches: true,
    };
  }

  async findSimilarBySemantic(
    tmdbId: number,
    dto: MovieFilterQueryDto,
    userId: number,
    limit = 20,
  ): Promise<MovieResultDto[]> {
    const docs = await this.vectorService.searchSimilarToMovie(
      tmdbId,
      {
        genreId: dto.genreId,
        yearFrom: dto.yearFrom,
        yearTo: dto.yearTo,
        minRating: dto.minRating,
        runtimeFrom: dto.runtimeFrom,
        runtimeTo: dto.runtimeTo,
        excludeWatched: dto.excludeWatched,
      },
      userId,
      limit,
    );

    return this.hydrateEmbeddingDocs(docs);
  }

  async getBecauseYouWatchedRecommendations(
    userId: number,
  ): Promise<BecauseYouWatchedResponseDto | null> {
    const recentGoodWatch = await this.watchlistRepo
      .createQueryBuilder('w')
      .where('w."userId" = :userId', { userId })
      .andWhere('w."isWatched" = true')
      .andWhere('w."rating" >= :threshold', {
        threshold: this.BECAUSE_YOU_WATCHED_RATING_THRESHOLD,
      })
      .orderBy('w."watchedAt"', 'DESC', 'NULLS LAST')
      .getOne();

    if (!recentGoodWatch) return null;

    const [candidates, watchedRows] = await Promise.all([
      this.findSimilarBySemantic(
        recentGoodWatch.tmdbId,
        { excludeWatched: true },
        userId,
        this.BECAUSE_YOU_WATCHED_LIMIT * 2,
      ),
      this.watchlistRepo
        .createQueryBuilder('w')
        .select('w."tmdbId"', 'tmdbId')
        .where('w."userId" = :userId', { userId })
        .andWhere('w."isWatched" = true')
        .getRawMany<{ tmdbId: number }>(),
    ]);

    const watchedIds = new Set(watchedRows.map((r) => Number(r.tmdbId)));
    const seen = new Set<number>();
    const similarMovies = candidates
      .filter((m) => {
        if (watchedIds.has(m.id) || m.id === recentGoodWatch.tmdbId) {
          return false;
        }
        if (seen.has(m.id)) return false;
        seen.add(m.id);
        return true;
      })
      .slice(0, this.BECAUSE_YOU_WATCHED_LIMIT);

    if (similarMovies.length === 0) return null;

    return {
      basedOnMovie: {
        id: recentGoodWatch.tmdbId,
        title: recentGoodWatch.title,
        posterUrl: recentGoodWatch.posterUrl || null,
      },
      similarMovies,
    };
  }

  private async hydrateEmbeddingDocs(
    docs: Array<{ metadata: MovieEmbeddingMetadata }>,
  ): Promise<MovieResultDto[]> {
    const results = await Promise.all(
      docs.map(async (doc) => {
        const tmdbId = Number(doc.metadata.tmdbId);
        const mediaType = doc.metadata.mediaType || 'movie';
        try {
          const details = await this.getMovieDetails(tmdbId, mediaType);
          return this.mapDetailsToResultDto(details);
        } catch {
          return null;
        }
      }),
    );

    return results.filter((r): r is MovieResultDto => r !== null);
  }

  private mapDetailsToResultDto(
    details: MovieDetailsExtendedDto,
  ): MovieResultDto {
    return {
      id: details.id,
      title: details.title,
      originalTitle: details.title,
      description: details.overview || '',
      releaseYear: details.releaseDate
        ? details.releaseDate.split('-')[0]
        : 'N/A',
      rating: details.voteAverage || 0,
      posterUrl: details.posterPath
        ? `https://image.tmdb.org/t/p/w500${details.posterPath}`
        : null,
      mediaType: details.mediaType,
      releaseDate: details.releaseDate || null,
    };
  }

  async findMovieByTitle(
    title: string,
    year?: number,
    type?: 'movie' | 'tv',
    director?: string,
  ): Promise<MovieResultDto | null> {
    const cacheKey = `find_title_v4:${title.toLowerCase()}:${year || 'any'}:${type || 'any'}:${director?.trim().toLowerCase() || 'any'}`;
    const cached = await this.cacheManager.get<MovieResultDto>(cacheKey);
    if (cached) return cached;

    try {
      const { data } = await firstValueFrom(
        this.httpService.get<TmdbMultiSearchResponseDto>(
          `${this.baseUrl}/search/multi`,
          {
            params: { query: title, language: 'en-US' },
            headers: { Authorization: `Bearer ${this.tmdbToken}` },
          },
        ),
      );

      if (!data.results || data.results.length === 0) return null;

      let results: TmdbMultiSearchResultDto[] = data.results.filter(
        (r: TmdbMultiSearchResultDto) => {
          const isCorrectType = type
            ? r.media_type === type
            : r.media_type === 'movie' || r.media_type === 'tv';
          return isCorrectType && r.original_language !== 'ru';
        },
      );

      if (year && results.length > 0) {
        const exactMatch = results.find((r: TmdbMultiSearchResultDto) => {
          const rYear = (r.release_date || r.first_air_date || '').split(
            '-',
          )[0];
          return rYear === year.toString();
        });
        if (exactMatch) results = [exactMatch];
      }

      if (results.length > 1) {
        const normalizedQuery = title.trim().toLowerCase();
        const exactTitleMatches = results.filter(
          (r: TmdbMultiSearchResultDto) => {
            const rTitle = (r.title || r.name || '').trim().toLowerCase();
            return rTitle === normalizedQuery;
          },
        );
        if (exactTitleMatches.length > 0) results = exactTitleMatches;
      }

      if (results.length > 1 && director) {
        const directorMatch = await this.findByDirectorOrCreator(
          results,
          director,
        );
        if (directorMatch) results = [directorMatch];
      }

      if (results.length === 0) return null;

      const media = results[0];
      const result = this.mapMediaToDto(
        media,
        media.media_type as 'movie' | 'tv',
      );

      await this.cacheManager.set(cacheKey, result, this.TTL_24H);
      return result;
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error finding media in TMDB: ${errorMsg}`);
      return null;
    }
  }

  private async findByDirectorOrCreator(
    candidates: TmdbMultiSearchResultDto[],
    director: string,
  ): Promise<TmdbMultiSearchResultDto | null> {
    const normalizedDirector = director.trim().toLowerCase();
    if (!normalizedDirector) return null;

    const checks = await Promise.all(
      candidates.slice(0, 5).map(async (candidate) => {
        try {
          const matches =
            candidate.media_type === 'tv'
              ? await this.tvHasCreator(candidate.id, normalizedDirector)
              : await this.movieHasDirector(candidate.id, normalizedDirector);
          return matches ? candidate : null;
        } catch {
          return null;
        }
      }),
    );

    return checks.find((c) => c !== null) ?? null;
  }

  private async movieHasDirector(
    movieId: number,
    normalizedDirector: string,
  ): Promise<boolean> {
    const { data } = await firstValueFrom(
      this.httpService.get<{ crew?: { job: string; name: string }[] }>(
        `${this.baseUrl}/movie/${movieId}/credits`,
        { headers: { Authorization: `Bearer ${this.tmdbToken}` } },
      ),
    );
    return (data.crew || []).some((c) => {
      if (c.job !== 'Director') return false;
      const name = c.name.toLowerCase();
      return (
        name.includes(normalizedDirector) || normalizedDirector.includes(name)
      );
    });
  }

  private async tvHasCreator(
    tvId: number,
    normalizedDirector: string,
  ): Promise<boolean> {
    const { data } = await firstValueFrom(
      this.httpService.get<{ created_by?: { name: string }[] }>(
        `${this.baseUrl}/tv/${tvId}`,
        { headers: { Authorization: `Bearer ${this.tmdbToken}` } },
      ),
    );
    return (data.created_by || []).some((c) => {
      const name = c.name.toLowerCase();
      return (
        name.includes(normalizedDirector) || normalizedDirector.includes(name)
      );
    });
  }

  async getTrendingMovies(): Promise<MovieResultDto[]> {
    const cacheKey = 'trending_weekly_v3';
    const cached = await this.cacheManager.get<MovieResultDto[]>(cacheKey);
    if (cached) return cached;

    try {
      // Fetched separately (rather than /trending/all/week) so TV shows
      // aren't crowded out by movies, which otherwise dominate the combined
      // feed and leave "Trending TV" with only a handful of entries.
      const [movieRes, tvRes] = await Promise.all([
        firstValueFrom(
          this.httpService.get<TmdbMultiSearchResponseDto>(
            `${this.baseUrl}/trending/movie/week`,
            {
              params: { language: 'en-US' },
              headers: { Authorization: `Bearer ${this.tmdbToken}` },
            },
          ),
        ).catch(this.warnAndReturnNull('TMDB /trending/movie/week')),
        firstValueFrom(
          this.httpService.get<TmdbMultiSearchResponseDto>(
            `${this.baseUrl}/trending/tv/week`,
            {
              params: { language: 'en-US' },
              headers: { Authorization: `Bearer ${this.tmdbToken}` },
            },
          ),
        ).catch(this.warnAndReturnNull('TMDB /trending/tv/week')),
      ]);

      const trendingMovies = (movieRes?.data.results || [])
        .filter((media) => media.original_language !== 'ru')
        .slice(0, this.TRENDING_LIMIT)
        .map((media) => this.mapMediaToDto(media, 'movie'));
      const trendingTv = (tvRes?.data.results || [])
        .filter((media) => media.original_language !== 'ru')
        .slice(0, this.TRENDING_LIMIT)
        .map((media) => this.mapMediaToDto(media, 'tv'));

      const results = [...trendingMovies, ...trendingTv];

      await this.cacheManager.set(cacheKey, results, this.TTL_24H);
      return results;
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error fetching trending: ${errorMsg}`);
      return [];
    }
  }

  async getUpcomingMovies(): Promise<MovieResultDto[]> {
    const cacheKey = 'upcoming_v3';
    const cached = await this.cacheManager.get<MovieResultDto[]>(cacheKey);
    if (cached) return cached;

    try {
      const today = new Date().toISOString().split('T')[0];
      const nextYear = new Date();
      nextYear.setFullYear(nextYear.getFullYear() + 1);
      const futureDate = nextYear.toISOString().split('T')[0];

      // TV shows are discovered separately from movies (TMDB has no combined
      // "upcoming/all" endpoint), otherwise "Coming Soon TV" has nothing to show.
      const [movieRes, tvRes] = await Promise.all([
        firstValueFrom(
          this.httpService.get<TmdbMultiSearchResponseDto>(
            `${this.baseUrl}/discover/movie`,
            {
              params: {
                language: 'en-US',
                page: 1,
                sort_by: 'popularity.desc',
                'primary_release_date.gte': today,
                'primary_release_date.lte': futureDate,
                with_release_type: '2|3',
                without_original_language: 'ru',
              },
              headers: { Authorization: `Bearer ${this.tmdbToken}` },
            },
          ),
        ).catch(this.warnAndReturnNull('TMDB /discover/movie')),
        firstValueFrom(
          this.httpService.get<TmdbMultiSearchResponseDto>(
            `${this.baseUrl}/discover/tv`,
            {
              params: {
                language: 'en-US',
                page: 1,
                sort_by: 'popularity.desc',
                'first_air_date.gte': today,
                'first_air_date.lte': futureDate,
                without_original_language: 'ru',
              },
              headers: { Authorization: `Bearer ${this.tmdbToken}` },
            },
          ),
        ).catch(this.warnAndReturnNull('TMDB /discover/tv')),
      ]);

      const upcomingMovies = (movieRes?.data.results || [])
        .filter(
          (media: TmdbMultiSearchResultDto) =>
            media.poster_path &&
            media.overview &&
            media.title &&
            media.original_language !== 'ru',
        )
        .slice(0, this.UPCOMING_LIMIT)
        .map((media) => this.mapMediaToDto(media, 'movie'));

      const upcomingTv = (tvRes?.data.results || [])
        .filter(
          (media: TmdbMultiSearchResultDto) =>
            media.poster_path &&
            media.overview &&
            media.name &&
            media.original_language !== 'ru',
        )
        .slice(0, this.UPCOMING_LIMIT)
        .map((media) => this.mapMediaToDto(media, 'tv'));

      const results = [...upcomingMovies, ...upcomingTv];

      await this.cacheManager.set(cacheKey, results, this.TTL_24H);
      return results;
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error fetching upcoming: ${errorMsg}`);
      return [];
    }
  }

  async getMovieDetails(
    tmdbId: number,
    type: string = 'movie',
  ): Promise<MovieDetailsExtendedDto> {
    const cacheKey = `details_v4:${type}:${tmdbId}`;
    const cached =
      await this.cacheManager.get<MovieDetailsExtendedDto>(cacheKey);
    if (cached) return cached;

    try {
      const endpoint = type === 'tv' ? 'tv' : 'movie';

      const { data } = await this.makeRequestWithRetry(() =>
        firstValueFrom(
          this.httpService.get<
            (MovieDetailsResponse | TmdbTvDetailsResponse) &
              TmdbAppendedFieldsDto
          >(`${this.baseUrl}/${endpoint}/${tmdbId}`, {
            params: {
              language: 'en-US',
              append_to_response: 'videos,watch/providers,credits',
            },
            headers: { Authorization: `Bearer ${this.tmdbToken}` },
          }),
        ),
      );

      const videos: TmdbVideoDto[] = data.videos?.results ?? [];
      const trailer = videos.find(
        (v) => v.site === 'YouTube' && v.type === 'Trailer',
      );
      const trailerUrl = trailer
        ? `https://www.youtube.com/embed/${trailer.key}`
        : null;

      const usProviders = data['watch/providers']?.results?.US ?? null;
      const watchProviders: WatchProviderDto[] | null =
        usProviders?.flatrate ?? usProviders?.rent ?? usProviders?.buy ?? null;

      const productionCountries: string[] =
        data.production_countries?.map((c) => c.name) ?? [];

      const cast: CastMemberDto[] =
        data.credits?.cast
          ?.slice(0, this.CAST_LIMIT)
          .map((actor: CastMemberDto) => ({
            id: actor.id,
            name: actor.name,
            character: actor.character,
            profile_path: actor.profile_path,
          })) ?? [];

      let result: MovieDetailsExtendedDto;

      if (endpoint === 'tv') {
        const tvData = data as TmdbTvDetailsResponse & TmdbAppendedFieldsDto;
        const seasons = (tvData.seasons ?? [])
          .filter((s) => s.season_number > 0)
          .sort((a, b) => a.season_number - b.season_number)
          .map((s) => ({
            seasonNumber: s.season_number,
            name: s.name,
            episodeCount: s.episode_count,
          }));
        result = {
          id: tvData.id,
          title: tvData.name,
          overview: tvData.overview,
          releaseDate: tvData.first_air_date,
          voteAverage: tvData.vote_average,
          posterPath: tvData.poster_path,
          backdropPath: tvData.backdrop_path,
          runtime:
            tvData.episode_run_time?.[0] ||
            tvData.last_episode_to_air?.runtime ||
            0,
          genres: tvData.genres,
          mediaType: 'tv',
          trailerUrl,
          watchProviders,
          productionCountries,
          cast,
          seasons,
        };
      } else {
        const movieData = data as MovieDetailsResponse & TmdbAppendedFieldsDto;
        result = {
          id: movieData.id,
          title: movieData.title,
          overview: movieData.overview,
          releaseDate: movieData.release_date,
          voteAverage: movieData.vote_average,
          posterPath: movieData.poster_path,
          backdropPath: movieData.backdrop_path,
          runtime: movieData.runtime,
          genres: movieData.genres,
          mediaType: 'movie' as const,
          trailerUrl,
          watchProviders,
          productionCountries,
          cast,
        };
      }

      await this.cacheManager.set(cacheKey, result, this.TTL_24H);
      return result;
    } catch (error: unknown) {
      if (isAxiosError(error)) {
        this.logger.error(
          `TMDB Error: ${error.response?.status} - ${error.message}`,
        );
      }
      throw new NotFoundException('Media details not found');
    }
  }

  async getSimilarMovies(
    tmdbId: number,
    type: string = 'movie',
  ): Promise<MovieResultDto[]> {
    const cacheKey = `similar_v2:${type}:${tmdbId}`;
    const cached = await this.cacheManager.get<MovieResultDto[]>(cacheKey);
    if (cached) return cached;

    try {
      const endpoint = type === 'tv' ? 'tv' : 'movie';

      const { data } = await firstValueFrom(
        this.httpService.get<TmdbMultiSearchResponseDto>(
          `${this.baseUrl}/${endpoint}/${tmdbId}/recommendations`,
          {
            params: { language: 'en-US', page: 1 },
            headers: { Authorization: `Bearer ${this.tmdbToken}` },
          },
        ),
      );

      if (!data.results) return [];

      const results = data.results
        .filter((media) => media.original_language !== 'ru')
        .slice(0, this.SIMILAR_LIMIT)
        .map((media: TmdbMultiSearchResultDto) =>
          this.mapMediaToDto(media, type as 'movie' | 'tv'),
        );

      await this.cacheManager.set(cacheKey, results, this.TTL_24H);
      return results;
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error fetching similar movies: ${errorMsg}`);
      return [];
    }
  }

  async getActorDetails(personId: number): Promise<ActorDetailsDto> {
    const cacheKey = `actor_v2:${personId}`;
    const cached = await this.cacheManager.get<ActorDetailsDto>(cacheKey);
    if (cached) return cached;

    try {
      const { data } = await firstValueFrom(
        this.httpService.get<TmdbPersonRecordDto>(
          `${this.baseUrl}/person/${personId}`,
          {
            params: {
              language: 'en-US',
              append_to_response: 'combined_credits',
            },
            headers: { Authorization: `Bearer ${this.tmdbToken}` },
          },
        ),
      );

      const credits: TmdbCombinedCreditsCastDto[] =
        data.combined_credits?.cast ?? [];

      const knownFor = credits
        .filter((media) => {
          if (media.media_type !== 'movie' && media.media_type !== 'tv') {
            return false;
          }
          if (media.original_language === 'ru') {
            return false;
          }
          if (
            media.media_type === 'tv' &&
            media.genre_ids?.some((g) => this.EXCLUDED_TV_GENRE_IDS.has(g))
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0))
        .slice(0, this.ACTOR_KNOWN_FOR_LIMIT)
        .map((media: TmdbCombinedCreditsCastDto) => {
          const releaseDate = media.release_date || media.first_air_date || '';
          return {
            id: media.id,
            title: media.title || media.name || 'Unknown',
            posterUrl: media.poster_path
              ? `https://image.tmdb.org/t/p/w500${media.poster_path}`
              : null,
            mediaType: media.media_type || 'movie',
            releaseYear: releaseDate.split('-')[0] || 'N/A',
            character: media.character || '',
          };
        });

      const result: ActorDetailsDto = {
        id: data.id,
        name: data.name,
        biography: data.biography || null,
        profileUrl: data.profile_path
          ? `https://image.tmdb.org/t/p/h632${data.profile_path}`
          : null,
        birthday: data.birthday,
        placeOfBirth: data.place_of_birth,
        knownFor,
      };

      await this.cacheManager.set(cacheKey, result, this.TTL_7D);
      return result;
    } catch (error: unknown) {
      if (isAxiosError(error)) {
        this.logger.error(
          `TMDB Error: ${error.response?.status} - ${error.message}`,
        );
      }
      throw new NotFoundException('Actor details not found');
    }
  }

  private async fillStatsFacts(item: WatchlistItem): Promise<boolean> {
    try {
      const detail = await this.getMovieDetails(item.tmdbId, item.mediaType);
      const genres = new Set<string>();
      detail.genres?.forEach((g: GenreDto) =>
        (this.TV_GENRE_ALIASES[g.name] ?? [g.name]).forEach((name) =>
          genres.add(name),
        ),
      );
      const facts = {
        runtimeMinutes: detail.runtime || 0,
        episodeCount:
          detail.mediaType === 'tv'
            ? (detail.seasons ?? []).reduce(
                (sum, season) => sum + (season.episodeCount || 0),
                0,
              ) || 1
            : 1,
        genres: [...genres],
      };
      await this.watchlistRepo.update({ id: item.id }, facts);
      Object.assign(item, facts);
      return true;
    } catch (err: unknown) {
      this.logger.warn(
        `Stats facts: no details for ${item.mediaType} ${item.tmdbId}: ${getErrorMessage(err)}`,
      );
      return false;
    }
  }

  private fillStatsFactsInBackground(item: WatchlistItem): void {
    if ((item.runtimeMinutes ?? null) !== null) return;
    void this.fillStatsFacts(item);
  }

  async getProfileData(userId: number) {
    const [
      user,
      favorites,
      recent,
      watchedItems,
      inPlansItems,
      totalCount,
      totalFavorites,
    ] = await Promise.all([
      this.usersRepo.findOne({ where: { id: userId } }),
      this.watchlistRepo.find({
        where: { user: { id: userId }, isFavorite: true },
        order: { updatedAt: 'DESC' },
        take: this.PROFILE_FAVORITES_LIMIT,
      }),
      this.watchlistRepo.find({
        where: { user: { id: userId } },
        order: { updatedAt: 'DESC' },
        take: this.PROFILE_RECENT_LIMIT,
      }),
      this.watchlistRepo.find({
        where: { user: { id: userId }, isWatched: true },
        order: { watchedAt: 'DESC' },
      }),
      this.watchlistRepo.find({
        where: { user: { id: userId }, isWatched: false },
      }),
      this.watchlistRepo.count({
        where: { user: { id: userId } },
      }),
      this.watchlistRepo.count({
        where: { user: { id: userId }, isFavorite: true },
      }),
    ]);

    const topRated = watchedItems
      .filter((item) => item.rating && item.rating > 0)
      .sort((a, b) => {
        if (b.rating !== a.rating) return (b.rating || 0) - (a.rating || 0);
        const dateA = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
        const dateB = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
        return dateB - dateA;
      })
      .slice(0, this.PROFILE_TOP_RATED_LIMIT);

    const unfilled = watchedItems.filter(
      (item) => (item.runtimeMinutes ?? null) === null,
    );
    for (
      let i = 0;
      i < unfilled.length;
      i += this.PROFILE_DETAILS_CONCURRENCY
    ) {
      await Promise.all(
        unfilled
          .slice(i, i + this.PROFILE_DETAILS_CONCURRENCY)
          .map((item) => this.fillStatsFacts(item)),
      );
    }

    let totalMinutes = 0;
    const genreCounts: Record<string, number> = {};

    watchedItems.forEach((item) => {
      totalMinutes +=
        (item.runtimeMinutes ?? 0) *
        Math.max(item.episodeCount ?? 1, 1) *
        (1 + (item.rewatchCount ?? 0));
      item.genres?.forEach((name) => {
        genreCounts[name] = (genreCounts[name] || 0) + 1;
      });
    });

    const genreDistribution = Object.entries(genreCounts)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value)
      .slice(0, this.GENRE_DISTRIBUTION_LIMIT);

    const topGenre =
      genreDistribution.length > 0 ? genreDistribution[0].name : 'N/A';

    const RATING_BUCKETS = Array.from(
      { length: this.MAX_RATING / this.RATING_STEP },
      (_, i) => (i + 1) * this.RATING_STEP,
    );
    const ratingDistribution = RATING_BUCKETS.map((star) => ({
      name: String(star),
      value: 0,
    }));
    let totalRatingSum = 0;
    let ratedCount = 0;

    watchedItems.forEach((item) => {
      if (
        item.rating &&
        item.rating >= this.RATING_STEP &&
        item.rating <= this.MAX_RATING
      ) {
        const bucketIndex = RATING_BUCKETS.indexOf(item.rating);
        if (bucketIndex !== -1) {
          ratingDistribution[bucketIndex].value += 1;
        }
        totalRatingSum += item.rating;
        ratedCount += 1;
      }
    });

    const averageRating =
      ratedCount > 0 ? (totalRatingSum / ratedCount).toFixed(1) : '0.0';

    const totalWatchlist = watchedItems.length + inPlansItems.length;
    const completionRate =
      totalWatchlist > 0
        ? Math.round((watchedItems.length / totalWatchlist) * 100)
        : 0;

    const moviesCount = watchedItems.filter(
      (item) => item.mediaType === 'movie',
    ).length;
    const tvCount = watchedItems.filter(
      (item) => item.mediaType === 'tv',
    ).length;

    const decadeCounts: Record<string, number> = {};
    watchedItems.forEach((item) => {
      const yearStr = item.releaseDate ? item.releaseDate.split('-')[0] : null;
      if (yearStr) {
        const year = parseInt(yearStr, 10);
        if (!isNaN(year)) {
          const decade = `${Math.floor(year / 10) * 10}s`;
          decadeCounts[decade] = (decadeCounts[decade] || 0) + 1;
        }
      }
    });
    const favoriteDecade =
      Object.entries(decadeCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'N/A';

    return {
      id: user?.id,
      username: user?.username,
      avatarUrl: user?.avatarUrl,
      memberSince: user?.createdAt,
      favorites,
      recent,
      watchedIds: watchedItems.map((item) => item.tmdbId),
      inPlansIds: inPlansItems.map((item) => item.tmdbId),
      watchedCount: watchedItems.length,
      totalCount,
      totalFavorites,
      stats: {
        totalMinutes,
        topGenre,
        genreDistribution,
        topRated,
        averageRating,
        moviesCount,
        tvCount,
        favoriteDecade,
        ratingDistribution,
        completionRate,
      },
    };
  }

  /**
   * Title, poster and release date come from TMDB, never from the client: the
   * stored title is later put into AI prompts (the user's chat, a friend's
   * watch-together pick), the activity feed and the shared vector store.
   */
  async addToWatchlist(
    userId: number,
    tmdbId: number,
    mediaType: 'movie' | 'tv' = 'movie',
  ) {
    const existing = await this.watchlistRepo.findOne({
      where: { user: { id: userId }, tmdbId },
    });

    if (existing) {
      throw new BadRequestException('Media is already in your watchlist');
    }

    // Throws NotFoundException for an id TMDB doesn't know.
    const details = await this.getMovieDetails(tmdbId, mediaType);
    const title = details.title;
    const posterUrl = details.posterPath
      ? `https://image.tmdb.org/t/p/w500${details.posterPath}`
      : undefined;
    const releaseDate = details.releaseDate || undefined;

    const newItem = this.watchlistRepo.create({
      tmdbId,
      title,
      posterUrl,
      mediaType,
      releaseDate,
      user: { id: userId },
    });

    const savedItem = await this.watchlistRepo.save(newItem);

    this.activityService
      .logActivity(userId, 'added_watchlist', {
        tmdbId,
        title,
        posterUrl,
        mediaType,
      })
      .catch((err: unknown) =>
        this.logger.error(`Failed to log activity: ${getErrorMessage(err)}`),
      );

    this.achievementsService
      .checkAndNotify(userId)
      .catch((err: unknown) =>
        this.logger.error(
          `Failed to check achievements: ${getErrorMessage(err)}`,
        ),
      );

    this.vectorService
      .addMovieToVectorStore({
        id: tmdbId,
        title,
        description: details.overview || '',
        genres: details.genres || [],
        releaseYear: details.releaseDate
          ? parseInt(details.releaseDate.split('-')[0], 10) || null
          : null,
        voteAverage: details.voteAverage ?? null,
        runtime: details.runtime ?? null,
        mediaType,
      })
      .catch((err: unknown) =>
        this.logger.error(
          `Failed to auto-index movie ${tmdbId} into vector store: ${getErrorMessage(err)}`,
        ),
      );

    return savedItem;
  }

  async getWatchlist(
    userId: number,
    limit?: number,
    offset = 0,
    sortBy: 'addedAt' | 'rating' = 'addedAt',
    sortDir: 'ASC' | 'DESC' = 'DESC',
  ) {
    return this.watchlistRepo.find({
      where: { user: { id: userId }, isWatched: false },
      order: { [sortBy]: sortDir, id: 'DESC' },
      ...(limit !== undefined ? { take: limit, skip: offset } : {}),
    });
  }

  async getWatchedMovies(
    userId: number,
    limit?: number,
    offset = 0,
    sortBy: 'addedAt' | 'rating' = 'addedAt',
    sortDir: 'ASC' | 'DESC' = 'DESC',
    rating?: number,
  ) {
    return this.watchlistRepo.find({
      where: {
        user: { id: userId },
        isWatched: true,
        ...(rating !== undefined ? { rating } : {}),
      },
      order: { [sortBy]: sortDir, id: 'DESC' },
      ...(limit !== undefined ? { take: limit, skip: offset } : {}),
    });
  }

  async getFavorites(
    userId: number,
    limit?: number,
    offset = 0,
    sortBy: 'updatedAt' | 'rating' = 'updatedAt',
    sortDir: 'ASC' | 'DESC' = 'DESC',
  ) {
    return this.watchlistRepo.find({
      where: { user: { id: userId }, isFavorite: true },
      order: { [sortBy]: sortDir, id: 'DESC' },
      ...(limit !== undefined ? { take: limit, skip: offset } : {}),
    });
  }

  async markAsWatched(userId: number, tmdbId: number) {
    const item = await this.watchlistRepo.findOne({
      where: { user: { id: userId }, tmdbId },
    });

    if (!item) throw new NotFoundException('Media not found in your list');

    if (!item.isWatched) item.watchedAt = new Date();
    item.isWatched = true;
    item.updatedAt = new Date();

    this.activityService
      .logActivity(userId, 'watched', {
        tmdbId: item.tmdbId,
        title: item.title,
        posterUrl: item.posterUrl,
        mediaType: item.mediaType,
      })
      .catch((err: unknown) =>
        this.logger.error(`Failed to log activity: ${getErrorMessage(err)}`),
      );

    const savedItem = await this.watchlistRepo.save(item);
    this.fillStatsFactsInBackground(savedItem);

    this.achievementsService
      .checkAndNotify(userId)
      .catch((err: unknown) =>
        this.logger.error(
          `Failed to check achievements: ${getErrorMessage(err)}`,
        ),
      );

    return savedItem;
  }

  private normalizeRating(rating: number): number {
    const clamped = Math.min(
      this.MAX_RATING,
      Math.max(this.MIN_RATING, rating),
    );
    return Math.round(clamped / this.RATING_STEP) * this.RATING_STEP;
  }

  async rateMovie(userId: number, tmdbId: number, rating: number) {
    const item = await this.watchlistRepo.findOne({
      where: { user: { id: userId }, tmdbId },
    });

    if (!item) throw new NotFoundException('Media not found in your list');

    const normalizedRating = this.normalizeRating(rating);

    item.rating = normalizedRating;
    if (!item.isWatched) item.watchedAt = new Date();
    item.isWatched = true;
    item.updatedAt = new Date();

    this.activityService
      .logActivity(userId, 'rated', {
        tmdbId: item.tmdbId,
        title: item.title,
        posterUrl: item.posterUrl,
        mediaType: item.mediaType,
        rating: normalizedRating,
      })
      .catch((err: unknown) =>
        this.logger.error(`Failed to log activity: ${getErrorMessage(err)}`),
      );

    const savedItem = await this.watchlistRepo.save(item);
    this.fillStatsFactsInBackground(savedItem);
    return savedItem;
  }

  async rewatchMovie(userId: number, tmdbId: number, rating?: number) {
    const item = await this.watchlistRepo.findOne({
      where: { user: { id: userId }, tmdbId },
    });

    if (!item) throw new NotFoundException('Media not found in your list');
    if (!item.isWatched) {
      throw new BadRequestException(
        'Mark it as watched first before logging a rewatch',
      );
    }

    const normalizedRating =
      rating !== undefined ? this.normalizeRating(rating) : null;

    item.watchedAt = new Date();
    item.updatedAt = new Date();
    item.rewatchCount = (item.rewatchCount ?? 0) + 1;
    if (normalizedRating !== null) item.rating = normalizedRating;

    this.activityService
      .logActivity(userId, 'rewatched', {
        tmdbId: item.tmdbId,
        title: item.title,
        posterUrl: item.posterUrl,
        mediaType: item.mediaType,
        rating: normalizedRating,
      })
      .catch((err: unknown) =>
        this.logger.error(`Failed to log activity: ${getErrorMessage(err)}`),
      );

    this.achievementsService
      .checkAndNotify(userId)
      .catch((err: unknown) =>
        this.logger.error(
          `Failed to check achievements: ${getErrorMessage(err)}`,
        ),
      );

    return this.watchlistRepo.save(item);
  }

  async getRatingHistory(userId: number, tmdbId: number) {
    return this.activityService.getRatingHistory(userId, tmdbId);
  }

  async updateEpisodeProgress(
    userId: number,
    tmdbId: number,
    season: number,
    episode: number,
  ) {
    if (season < 1 || episode < 1) {
      throw new BadRequestException('Season and episode must be at least 1');
    }

    const item = await this.watchlistRepo.findOne({
      where: { user: { id: userId }, tmdbId },
    });

    if (!item) throw new NotFoundException('Media not found in your list');

    item.currentSeason = season;
    item.currentEpisode = episode;
    item.updatedAt = new Date();

    return this.watchlistRepo.save(item);
  }

  async toggleFavorite(userId: number, tmdbId: number) {
    const item = await this.watchlistRepo.findOne({
      where: { user: { id: userId }, tmdbId },
    });

    if (!item) throw new NotFoundException('Media not found in your list');

    if (!item.isFavorite) {
      const favoritesCount = await this.watchlistRepo.count({
        where: { user: { id: userId }, isFavorite: true },
      });
      if (favoritesCount >= FAVORITES_LIMIT) {
        throw new BadRequestException(
          `You can have at most ${FAVORITES_LIMIT} favorites. Remove one before adding another.`,
        );
      }
    }

    item.isFavorite = !item.isFavorite;
    item.updatedAt = new Date();

    if (item.isFavorite) {
      this.activityService
        .logActivity(userId, 'favorited', {
          tmdbId: item.tmdbId,
          title: item.title,
          posterUrl: item.posterUrl,
          mediaType: item.mediaType,
        })
        .catch((err: unknown) =>
          this.logger.error(`Failed to log activity: ${getErrorMessage(err)}`),
        );
    }

    const savedItem = await this.watchlistRepo.save(item);

    if (item.isFavorite) {
      this.achievementsService
        .checkAndNotify(userId)
        .catch((err: unknown) =>
          this.logger.error(
            `Failed to check achievements: ${getErrorMessage(err)}`,
          ),
        );
    }

    return savedItem;
  }

  async getMovieUserStatus(userId: number, tmdbId: number) {
    return (
      (await this.watchlistRepo.findOne({
        where: { user: { id: userId }, tmdbId },
      })) || null
    );
  }

  async getFriendsWhoWatched(
    userId: number,
    tmdbId: number,
    mediaType: string = 'movie',
  ) {
    const user = await this.usersRepo.findOne({
      where: { id: userId },
      relations: ['friends'],
    });

    const friendIds = (user?.friends || []).map((f) => f.id);
    if (friendIds.length === 0) return [];

    const items = await this.watchlistRepo.find({
      where: {
        tmdbId,
        mediaType,
        isWatched: true,
        user: { id: In(friendIds) },
      },
      relations: ['user'],
    });

    return items.map((item) => ({
      id: item.user.id,
      username: item.user.username,
      avatarUrl: item.user.avatarUrl,
      rating: item.rating,
    }));
  }

  async getTasteSourceTmdbIds(userId: number): Promise<number[]> {
    const items = await this.watchlistRepo.find({
      where: [
        { user: { id: userId }, isFavorite: true },
        { user: { id: userId }, rating: MoreThanOrEqual(4) },
      ],
    });
    return Array.from(new Set(items.map((item) => item.tmdbId)));
  }

  async getWatchedAndPlannedTmdbIds(userId: number): Promise<number[]> {
    const items = await this.watchlistRepo.find({
      where: { user: { id: userId } },
      select: ['tmdbId'],
    });
    return items.map((item) => item.tmdbId);
  }

  async removeFromWatchlist(userId: number, tmdbId: number) {
    const result = await this.watchlistRepo.delete({
      user: { id: userId },
      tmdbId,
    });

    if (result.affected === 0) {
      throw new NotFoundException(
        `Media with TMDB ID ${tmdbId} not found in your watchlist`,
      );
    }

    return { message: 'Successfully removed' };
  }

  async getRecommendationsForUser(userId: number): Promise<MovieResultDto[]> {
    const cacheKey = `recommendations:user:${userId}`;
    const cached =
      await this.cacheManager.get<RecommendationsCacheEntry>(cacheKey);

    if (cached) {
      const generatedAt = new Date(cached.generatedAt);
      const generatedToday =
        startOfDayInTimeZone(APP_TIME_ZONE, generatedAt).getTime() ===
        startOfDayInTimeZone(APP_TIME_ZONE).getTime();

      if (generatedToday) return cached.movies;

      const hasWatchedSinceLastGeneration = await this.watchlistRepo.exist({
        where: {
          user: { id: userId },
          isWatched: true,
          watchedAt: MoreThan(generatedAt),
        },
      });

      if (!hasWatchedSinceLastGeneration) {
        return cached.movies;
      }
    }

    try {
      const userItems = await this.watchlistRepo.find({
        where: { user: { id: userId }, isFavorite: true },
        take: 30,
      });

      if (userItems.length < this.RECOMMENDATIONS_REFERENCE_LIMIT) {
        const existingIds = new Set(userItems.map((i) => i.tmdbId));
        const watchedItems = await this.watchlistRepo.find({
          where: { user: { id: userId }, isWatched: true },
          order: { rating: 'DESC', updatedAt: 'DESC' },
        });
        for (const item of watchedItems) {
          if (userItems.length >= this.RECOMMENDATIONS_REFERENCE_LIMIT) break;
          if (!existingIds.has(item.tmdbId)) {
            userItems.push(item);
            existingIds.add(item.tmdbId);
          }
        }
      }

      if (userItems.length < 3) {
        const existingIds2 = new Set(userItems.map((i) => i.tmdbId));
        const inPlansItems = await this.watchlistRepo.find({
          where: { user: { id: userId }, isWatched: false },
          order: { addedAt: 'DESC' },
        });
        for (const item of inPlansItems) {
          if (userItems.length >= this.RECOMMENDATIONS_REFERENCE_LIMIT) break;
          if (!existingIds2.has(item.tmdbId)) {
            userItems.push(item);
            existingIds2.add(item.tmdbId);
          }
        }
      }

      if (userItems.length === 0) return [];

      const referenceTitles = userItems.map((item) => item.title).join(', ');

      const topRatedWatchlistItems = await this.watchlistRepo.find({
        where: { user: { id: userId } },
        order: { rating: 'DESC', updatedAt: 'DESC' },
        take: 100,
      });
      const userWatchlistTitles = topRatedWatchlistItems
        .map((item) => item.title)
        .join(', ');

      const allWatchlistIds = new Set(
        (
          await this.watchlistRepo.find({
            where: { user: { id: userId } },
            select: ['tmdbId'],
          })
        ).map((item) => item.tmdbId),
      );

      const prompt = `
        You are an elite movie recommendation engine. The user likes these movies/shows: ${referenceTitles}.
        The user ALREADY HAS these titles in their watchlist - DO NOT recommend any of them: ${userWatchlistTitles}.
        Suggest exactly ${this.RECOMMENDATIONS_LIMIT} highly relevant movies or tv shows that they would love.
        CRITICAL RULES:
        - DO NOT recommend any movies from the exclusion list above
        - DO NOT recommend any Russian or Soviet movies/shows
        - Focus on quality, diverse recommendations
        Respond ONLY with a JSON object of the exact shape {"titles": ["Title 1", "Title 2", "Title 3"]}. No markdown, no explanations, no backticks.
      `;

      const chatCompletion = await this.groq.chat.completions.create({
        messages: [{ role: 'user', content: prompt }],
        model: 'openai/gpt-oss-120b',
        temperature: 0.7,
        response_format: { type: 'json_object' },
      });

      this.aiUsageLogService
        .logUsage({
          userId,
          provider: 'groq',
          wasFailover: false,
          requestType: 'recommendations',
          tokenCount: chatCompletion.usage?.total_tokens ?? null,
        })
        .catch((err: unknown) =>
          this.logger.warn(`AI usage logging failed: ${getErrorMessage(err)}`),
        );

      const aiResponseText =
        chatCompletion.choices[0]?.message?.content || '{"titles":[]}';
      const cleanedText = aiResponseText
        .replace(/```json/gi, '')
        .replace(/```/g, '')
        .trim();

      let recommendedTitles: string[];
      try {
        const parsed: unknown = JSON.parse(cleanedText);
        recommendedTitles = Array.isArray(parsed)
          ? (parsed as string[])
          : ((parsed as { titles?: string[] })?.titles ?? []);
      } catch (parseError) {
        this.logger.warn(
          `Failed to parse AI recommendations JSON, raw response: ${aiResponseText}`,
        );
        throw parseError;
      }

      const tmdbResults = await Promise.all(
        recommendedTitles.map((title) => this.findMovieByTitle(title)),
      );

      const results = tmdbResults
        .filter(
          (movie): movie is MovieResultDto =>
            movie !== null && !allWatchlistIds.has(movie.id),
        )
        .slice(0, this.RECOMMENDATIONS_LIMIT);

      const entry: RecommendationsCacheEntry = {
        movies: results,
        generatedAt: new Date().toISOString(),
      };
      await this.cacheManager.set(cacheKey, entry, this.TTL_7D);
      return results;
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error generating AI recommendations: ${errorMsg}`);
      return cached?.movies ?? [];
    }
  }

  @Cron('0 9 * * *')
  async notifyAboutReleasedMovies() {
    this.logger.log('Running daily check for released movies...');

    const today = new Date().toISOString().split('T')[0];

    try {
      const releasedToday = await this.watchlistRepo.find({
        where: {
          releaseDate: today,
          isWatched: false,
        },
        relations: ['user'],
      });

      if (releasedToday.length === 0) {
        this.logger.log('No unreleased movies released today.');
        return;
      }

      for (const item of releasedToday) {
        if (!item.user) continue;

        try {
          await this.notificationsService.notify(item.user.id, {
            type: 'release',
            title: item.title,
            body: 'Released today',
            pushTitle: "🍿 It's out today!",
            pushBody: `"${item.title}" is officially released today.`,
            tmdbId: item.tmdbId,
            posterUrl: item.posterUrl,
            mediaType: item.mediaType,
            url: `/movie/${item.tmdbId}?type=${item.mediaType}`,
          });
          item.notified = true;
          await this.watchlistRepo.save(item);
        } catch (notifError: unknown) {
          this.logger.error(
            `Failed to create in-app notification for "${item.title}": ${
              notifError instanceof Error
                ? notifError.message
                : String(notifError)
            }`,
          );
        }

        if (!item.user.email) continue;

        try {
          await firstValueFrom(
            this.httpService.post(
              'https://api.resend.com/emails',
              {
                from: 'Lumen Movie Tracker <noreply@movietracker.ink>',
                to: [item.user.email],
                subject: `🍿 "${item.title}" is officially out today!`,
                html: `
                  <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #12100e; color: #f0e6cc; padding: 30px; border-radius: 12px; border: 1px solid #c8963c40;">
                    <h2 style="color: #c8963c; text-transform: uppercase;">It's Premiere Day! 🎬</h2>
                    <p>Hi ${item.user.username},</p>
                    <p>Great news! <strong>${item.title}</strong>, which you added to your "In Plans" list, is officially released today (${today}).</p>
                    ${item.posterUrl ? `<img src="${item.posterUrl}" alt="${item.title}" style="max-width: 200px; border-radius: 8px; margin: 20px 0; border: 1px solid #c8963c;" />` : ''}
                    <p>Grab some popcorn and enjoy the show! Don't forget to mark it as "Watched" and leave a rating.</p>
                    <a href="${this.frontendUrl}/movie/${item.tmdbId}?type=${item.mediaType}"
                       style="display: inline-block; padding: 12px 24px; background-color: #c8963c; color: #12100e; text-decoration: none; border-radius: 8px; font-weight: bold; margin-top: 10px;">
                      View Details
                    </a>
                  </div>
                `,
              },
              {
                headers: {
                  Authorization: `Bearer ${this.resendApiKey}`,
                  'Content-Type': 'application/json',
                },
              },
            ),
          );

          this.logger.log(
            `Sent release email to ${item.user.email} for "${item.title}"`,
          );
        } catch (emailError: unknown) {
          const errorMsg =
            emailError instanceof Error
              ? emailError.message
              : String(emailError);
          this.logger.error(
            `Failed to send email for "${item.title}": ${errorMsg}`,
          );
        }
      }
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to process daily movie releases: ${errorMsg}`);
    }
  }

  async getNotifications(userId: number, limit = 30, offset = 0) {
    return this.notificationsService.getNotifications(userId, limit, offset);
  }

  async markNotificationRead(userId: number, notificationId: number) {
    return this.notificationsService.markNotificationRead(
      userId,
      notificationId,
    );
  }

  async markAllNotificationsRead(userId: number) {
    return this.notificationsService.markAllNotificationsRead(userId);
  }

  private mapMediaToDto(
    media: TmdbMultiSearchResultDto,
    mediaType: 'movie' | 'tv',
  ): MovieResultDto {
    return {
      id: media.id,
      title: media.title || media.name || 'Unknown',
      originalTitle:
        media.original_title ||
        media.original_name ||
        media.title ||
        media.name ||
        'Unknown',
      description: media.overview || '',
      releaseYear:
        (media.release_date || media.first_air_date || '').split('-')[0] ||
        'N/A',
      releaseDate: media.release_date || media.first_air_date || null,
      rating: media.vote_average || 0,
      posterUrl: media.poster_path
        ? `https://image.tmdb.org/t/p/w500${media.poster_path}`
        : null,
      mediaType,
    };
  }

  async getTop100(type: 'movie' | 'tv'): Promise<MovieResultDto[]> {
    const cacheKey = `top_100_v2_${type}_filtered`;
    const cached = await this.cacheManager.get<MovieResultDto[]>(cacheKey);
    if (cached) return cached;

    try {
      const endpoint = type === 'tv' ? 'discover/tv' : 'discover/movie';
      const minVotes = type === 'movie' ? 10000 : 3000;

      const requests = Array.from({ length: 5 }, (_, i) =>
        firstValueFrom(
          this.httpService.get<TmdbMultiSearchResponseDto>(
            `${this.baseUrl}/${endpoint}`,
            {
              params: {
                language: 'en-US',
                page: i + 1,
                sort_by: 'vote_average.desc',
                'vote_count.gte': minVotes,
                without_original_language: 'ru',
                ...(type === 'tv' ? { without_genres: '10763,10767' } : {}),
              },
              headers: { Authorization: `Bearer ${this.tmdbToken}` },
            },
          ),
        ),
      );

      const responses = await Promise.all(requests);
      let results: MovieResultDto[] = [];

      responses.forEach((response) => {
        const resultArray: TmdbMultiSearchResultDto[] =
          response.data?.results ?? [];
        const mapped = resultArray
          .filter((media: TmdbMultiSearchResultDto) => media.poster_path)
          .map((media: TmdbMultiSearchResultDto) => ({
            id: media.id,
            title: media.title || media.name || 'Unknown Title',
            originalTitle:
              media.original_title ||
              media.original_name ||
              'Unknown Original Title',
            description: media.overview || '',
            releaseYear:
              (media.release_date || media.first_air_date || '').split(
                '-',
              )[0] || 'N/A',
            releaseDate: media.release_date || media.first_air_date || null,
            rating: media.vote_average || 0,
            posterUrl: media.poster_path
              ? `https://image.tmdb.org/t/p/w500${media.poster_path}`
              : 'https://via.placeholder.com/500x750?text=No+Poster',
            mediaType: type,
          }));
        results = [...results, ...mapped];
      });

      const final100 = results.slice(0, 100);
      await this.cacheManager.set(cacheKey, final100, this.TTL_7D);
      return final100;
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error fetching Top 100 ${type}: ${errorMsg}`);
      return [];
    }
  }

  @Cron('0 3 * * 0')
  async syncMoviesToVectorDB() {
    this.logger.log('Starting manual sync to Vector DB...');
    const movies = await this.getTop100('movie');
    const total = movies.length;
    let syncedCount = 0;

    let failedCount = 0;

    for (const movie of movies) {
      let genres: GenreDto[] = [];
      let releaseYear: number | null = null;
      let voteAverage: number | null = null;
      let runtime: number | null = null;
      try {
        const details = await this.getMovieDetails(movie.id, 'movie');
        genres = details.genres || [];
        releaseYear = details.releaseDate
          ? parseInt(details.releaseDate.split('-')[0], 10) || null
          : null;
        voteAverage = details.voteAverage ?? null;
        runtime = details.runtime ?? null;
      } catch (err) {
        this.logger.warn(
          `Failed to fetch genres for movie ${movie.id}: ${(err as Error).message}`,
        );
      }

      const success = await this.vectorService.addMovieToVectorStore({
        id: movie.id,
        title: movie.title,
        description: movie.description || '',
        genres,
        releaseYear,
        voteAverage,
        runtime,
        mediaType: 'movie',
      });

      if (success) {
        syncedCount += 1;
        this.logger.log(`Synced movie ${syncedCount}/${total}: ${movie.title}`);
      } else {
        failedCount += 1;
        this.logger.warn(`Failed to sync movie: ${movie.title}`);
      }
    }

    return {
      syncedMovies: syncedCount,
      failedMovies: failedCount,
      message:
        failedCount === 0
          ? `Successfully synced ${syncedCount} movie(s) to the vector database.`
          : `Synced ${syncedCount} movie(s), ${failedCount} failed. Check server logs for details.`,
    };
  }
}
