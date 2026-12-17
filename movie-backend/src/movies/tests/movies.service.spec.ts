import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { of } from 'rxjs';
import { MoviesService } from '../movies.service';
import { WatchlistItem } from '../watchlist-entity';
import { MovieDetailsExtendedDto } from '../dto/movie-details-extended.dto';
import { MovieResultDto } from '../dto/movie-result.dto';
import { User } from '../../users/users.entity';
import { VectorService } from '../../vector/vector.service';
import { ActivityService } from '../../activity/activity.service';
import { SearchHistoryService } from '../../search-history/search-history.service';
import { AchievementsService } from '../../achievements/achievements.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { AiUsageLogService } from '../../ai-chat/ai-usage-log.service';

jest.mock('groq-sdk', () => {
  const Groq = jest.fn().mockImplementation(() => ({}));
  return { default: Groq, __esModule: true };
});

const mockWatchlistItem = (
  overrides: Partial<WatchlistItem> = {},
): WatchlistItem =>
  ({
    id: 1,
    tmdbId: 550,
    title: 'Fight Club',
    mediaType: 'movie',
    posterUrl: '/poster.jpg',
    releaseDate: '1999-10-15',
    isWatched: false,
    isFavorite: false,
    rating: null,
    notified: false,
    addedAt: new Date(),
    updatedAt: new Date(),
    user: { id: 1 } as User,
    ...overrides,
  }) as WatchlistItem;

const mockWatchlistRepo = {
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  save: jest.fn(),
  delete: jest.fn(),
  exist: jest.fn(),
  count: jest.fn(),
  update: jest.fn(),
};

const mockUsersRepo = {
  findOne: jest.fn(),
};

const mockHttpService = {
  get: jest.fn(),
  post: jest.fn(),
};

const mockConfigService = {
  get: jest.fn((key: string) => {
    const config: Record<string, string | number> = {
      TMDB_API_TOKEN: 'mock-tmdb-token',
      GROQ_API_KEY: 'mock-groq-key',
      RESEND_API_KEY: 'mock-resend-key',
      FRONTEND_URL: 'http://localhost:5173',
      CACHE_TTL_24H: 86400000,
      CACHE_TTL_1H: 3600000,
      CACHE_TTL_7D: 604800000,
      SEARCH_RESULTS_LIMIT: 20,
      TRENDING_LIMIT: 12,
      UPCOMING_LIMIT: 16,
      SIMILAR_LIMIT: 10,
      ACTOR_KNOWN_FOR_LIMIT: 20,
      CAST_LIMIT: 12,
      PROFILE_RECENT_LIMIT: 10,
      PROFILE_FAVORITES_LIMIT: 5,
      PROFILE_DETAILS_CONCURRENCY: 8,
      PROFILE_TOP_RATED_LIMIT: 3,
      RECOMMENDATIONS_LIMIT: 20,
      RECOMMENDATIONS_REFERENCE_LIMIT: 10,
      GENRE_DISTRIBUTION_LIMIT: 5,
    };
    return config[key];
  }),
};

const mockCacheManager = {
  get: jest.fn().mockResolvedValue(null),
  set: jest.fn().mockResolvedValue(undefined),
  del: jest.fn().mockResolvedValue(undefined),
};

const mockActivityService = {
  logActivity: jest.fn().mockResolvedValue(undefined),
  getRatingHistory: jest.fn().mockResolvedValue([]),
};

const buildModule = async (): Promise<TestingModule> =>
  Test.createTestingModule({
    providers: [
      MoviesService,
      {
        provide: getRepositoryToken(WatchlistItem),
        useValue: mockWatchlistRepo,
      },
      { provide: getRepositoryToken(User), useValue: mockUsersRepo },
      { provide: HttpService, useValue: mockHttpService },
      { provide: ConfigService, useValue: mockConfigService },
      { provide: CACHE_MANAGER, useValue: mockCacheManager },
      {
        provide: VectorService,
        useValue: { addMovieToVectorStore: jest.fn().mockResolvedValue(true) },
      },
      {
        provide: ActivityService,
        useValue: mockActivityService,
      },
      {
        provide: SearchHistoryService,
        useValue: { logSearch: jest.fn().mockResolvedValue(undefined) },
      },
      {
        provide: AchievementsService,
        useValue: { checkAndNotify: jest.fn().mockResolvedValue(undefined) },
      },
      {
        provide: NotificationsService,
        useValue: {
          notify: jest.fn().mockResolvedValue(undefined),
          getNotifications: jest.fn().mockResolvedValue([]),
          markNotificationRead: jest.fn().mockResolvedValue(undefined),
          markAllNotificationsRead: jest.fn().mockResolvedValue(undefined),
        },
      },
      { provide: AiUsageLogService, useValue: {} },
    ],
  }).compile();

describe('MoviesService', () => {
  let service: MoviesService;

  beforeEach(async () => {
    const module = await buildModule();
    service = module.get<MoviesService>(MoviesService);
    jest.clearAllMocks();
    mockCacheManager.get.mockResolvedValue(null);
  });

  describe('addToWatchlist', () => {
    const tmdbDetails = {
      id: 550,
      title: 'Fight Club',
      overview: '',
      releaseDate: '1999-10-15',
      voteAverage: 8.4,
      posterPath: '/poster.jpg',
      backdropPath: null,
      runtime: 139,
      genres: [],
      mediaType: 'movie' as const,
      trailerUrl: null,
      watchProviders: null,
      productionCountries: [],
      cast: [],
    } as unknown as MovieDetailsExtendedDto;

    let getDetailsSpy: jest.SpyInstance;

    beforeEach(() => {
      getDetailsSpy = jest
        .spyOn(service, 'getMovieDetails')
        .mockResolvedValue(tmdbDetails);
    });

    it('should add a new item to the watchlist', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);
      const newItem = mockWatchlistItem();
      mockWatchlistRepo.create.mockReturnValue(newItem);
      mockWatchlistRepo.save.mockResolvedValue(newItem);

      const result = await service.addToWatchlist(1, 550, 'movie');

      expect(result).toEqual(newItem);
      expect(mockWatchlistRepo.save).toHaveBeenCalledTimes(1);
      expect(mockCacheManager.del).not.toHaveBeenCalled();
    });

    it('should store the title, poster and release date from TMDB', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);
      const newItem = mockWatchlistItem();
      mockWatchlistRepo.create.mockReturnValue(newItem);
      mockWatchlistRepo.save.mockResolvedValue(newItem);

      await service.addToWatchlist(1, 550, 'movie');

      expect(getDetailsSpy).toHaveBeenCalledWith(550, 'movie');
      expect(mockWatchlistRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          tmdbId: 550,
          title: 'Fight Club',
          posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
          releaseDate: '1999-10-15',
        }),
      );
    });

    it('should not add an id TMDB does not know', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);
      getDetailsSpy.mockRejectedValue(
        new NotFoundException('Media details not found'),
      );

      await expect(service.addToWatchlist(1, 999999999)).rejects.toThrow(
        NotFoundException,
      );
      expect(mockWatchlistRepo.save).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException if item already exists', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(mockWatchlistItem());

      await expect(service.addToWatchlist(1, 550)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should use "movie" as default media type', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);
      const newItem = mockWatchlistItem();
      mockWatchlistRepo.create.mockReturnValue(newItem);
      mockWatchlistRepo.save.mockResolvedValue(newItem);

      await service.addToWatchlist(1, 550);

      expect(mockWatchlistRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ mediaType: 'movie' }),
      );
    });
  });

  describe('getWatchlist', () => {
    it('should return only unwatched items for the user', async () => {
      const items = [mockWatchlistItem({ isWatched: false })];
      mockWatchlistRepo.find.mockResolvedValue(items);

      const result = await service.getWatchlist(1);

      expect(result).toEqual(items);
      expect(mockWatchlistRepo.find).toHaveBeenCalledWith({
        where: { user: { id: 1 }, isWatched: false },
        order: { addedAt: 'DESC', id: 'DESC' },
      });
    });

    it('should return empty array when watchlist is empty', async () => {
      mockWatchlistRepo.find.mockResolvedValue([]);

      const result = await service.getWatchlist(99);

      expect(result).toEqual([]);
    });
  });

  describe('getWatchedMovies', () => {
    it('should return only watched items', async () => {
      const watched = [mockWatchlistItem({ isWatched: true })];
      mockWatchlistRepo.find.mockResolvedValue(watched);

      const result = await service.getWatchedMovies(1);

      expect(result).toEqual(watched);
      expect(mockWatchlistRepo.find).toHaveBeenCalledWith({
        where: { user: { id: 1 }, isWatched: true },
        order: { addedAt: 'DESC', id: 'DESC' },
      });
    });
  });

  describe('markAsWatched', () => {
    it('should mark item as watched and save', async () => {
      const item = mockWatchlistItem({ isWatched: false });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockResolvedValue({ ...item, isWatched: true });

      const result = await service.markAsWatched(1, 550);

      expect(result.isWatched).toBe(true);
      expect(mockWatchlistRepo.save).toHaveBeenCalledTimes(1);
      expect(mockCacheManager.del).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when item is not in watchlist', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);

      await expect(service.markAsWatched(1, 9999)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('rateMovie', () => {
    it('should set rating and mark as watched', async () => {
      const item = mockWatchlistItem({ isWatched: false, rating: null });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      const result = await service.rateMovie(1, 550, 8);

      expect(result.rating).toBe(8);
      expect(result.isWatched).toBe(true);
    });

    it('should store a valid half-star value as-is', async () => {
      const item = mockWatchlistItem({ isWatched: false, rating: null });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      const result = await service.rateMovie(1, 550, 8.5);

      expect(result.rating).toBe(8.5);
    });

    it('should round a value with an invalid step to the nearest 0.5', async () => {
      const item = mockWatchlistItem({ isWatched: false, rating: null });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      const result = await service.rateMovie(1, 550, 7.3);

      expect(result.rating).toBe(7.5);
    });

    it('should clamp a negative rating to 0', async () => {
      const item = mockWatchlistItem({ isWatched: false, rating: null });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      const result = await service.rateMovie(1, 550, -3);

      expect(result.rating).toBe(0);
    });

    it('should clamp a rating above the max to 10', async () => {
      const item = mockWatchlistItem({ isWatched: false, rating: null });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      const result = await service.rateMovie(1, 550, 25);

      expect(result.rating).toBe(10);
    });

    it('should throw NotFoundException when item is not found', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);

      await expect(service.rateMovie(1, 9999, 5)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should not clear the recommendations cache after rating', async () => {
      const item = mockWatchlistItem();
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockResolvedValue({ ...item, rating: 7 });

      await service.rateMovie(1, 550, 7);

      expect(mockCacheManager.del).not.toHaveBeenCalled();
    });
  });

  describe('rewatchMovie', () => {
    it('should bump watchedAt without changing the rating when none is given', async () => {
      const item = mockWatchlistItem({ isWatched: true, rating: 8 });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      const result = await service.rewatchMovie(1, 550);

      expect(result.rating).toBe(8);
      expect(mockActivityService.logActivity).toHaveBeenCalledWith(
        1,
        'rewatched',
        expect.objectContaining({ rating: null }),
      );
    });

    it('should overwrite the rating while still logging the rewatch activity', async () => {
      const item = mockWatchlistItem({ isWatched: true, rating: 6 });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      const result = await service.rewatchMovie(1, 550, 9);

      expect(result.rating).toBe(9);
      expect(mockActivityService.logActivity).toHaveBeenCalledWith(
        1,
        'rewatched',
        expect.objectContaining({ rating: 9 }),
      );
    });

    it('should normalize the new rating the same way rateMovie does', async () => {
      const item = mockWatchlistItem({ isWatched: true, rating: 6 });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      const result = await service.rewatchMovie(1, 550, 25);

      expect(result.rating).toBe(10);
    });

    it('should throw NotFoundException when item is not in watchlist', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);

      await expect(service.rewatchMovie(1, 9999, 8)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw BadRequestException when the item was never watched', async () => {
      const item = mockWatchlistItem({ isWatched: false });
      mockWatchlistRepo.findOne.mockResolvedValue(item);

      await expect(service.rewatchMovie(1, 550, 8)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should not clear the recommendations cache on rewatch', async () => {
      const item = mockWatchlistItem({ isWatched: true, rating: 6 });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockImplementation(
        (saved: WatchlistItem) => saved,
      );

      await service.rewatchMovie(1, 550, 9);

      expect(mockCacheManager.del).not.toHaveBeenCalled();
    });
  });

  describe('getRatingHistory', () => {
    it('should delegate to ActivityService.getRatingHistory', async () => {
      const history = [
        { rating: 6, isRewatch: false, createdAt: new Date('2026-01-01') },
        { rating: 9, isRewatch: true, createdAt: new Date('2026-02-01') },
      ];
      mockActivityService.getRatingHistory.mockResolvedValue(history);

      const result = await service.getRatingHistory(1, 550);

      expect(result).toEqual(history);
      expect(mockActivityService.getRatingHistory).toHaveBeenCalledWith(1, 550);
    });
  });

  describe('toggleFavorite', () => {
    it('should toggle isFavorite from false to true', async () => {
      const item = mockWatchlistItem({ isFavorite: false });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.count.mockResolvedValue(0);
      mockWatchlistRepo.save.mockResolvedValue({ ...item, isFavorite: true });

      const result = await service.toggleFavorite(1, 550);

      expect(result.isFavorite).toBe(true);
    });

    it('should toggle isFavorite from true to false', async () => {
      const item = mockWatchlistItem({ isFavorite: true });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.save.mockResolvedValue({ ...item, isFavorite: false });

      const result = await service.toggleFavorite(1, 550);

      expect(result.isFavorite).toBe(false);
    });

    it('should throw NotFoundException when item is not in watchlist', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);

      await expect(service.toggleFavorite(1, 9999)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw BadRequestException when adding a favorite past the limit of 10', async () => {
      const item = mockWatchlistItem({ isFavorite: false });
      mockWatchlistRepo.findOne.mockResolvedValue(item);
      mockWatchlistRepo.count.mockResolvedValue(10);

      await expect(service.toggleFavorite(1, 550)).rejects.toThrow(
        BadRequestException,
      );
      expect(mockWatchlistRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('getMovieUserStatus', () => {
    it('should return the watchlist item when it exists', async () => {
      const item = mockWatchlistItem();
      mockWatchlistRepo.findOne.mockResolvedValue(item);

      const result = await service.getMovieUserStatus(1, 550);

      expect(result).toEqual(item);
    });

    it('should return null when item is not in watchlist', async () => {
      mockWatchlistRepo.findOne.mockResolvedValue(null);

      const result = await service.getMovieUserStatus(1, 9999);

      expect(result).toBeNull();
    });
  });

  describe('removeFromWatchlist', () => {
    it('should remove item and return success message', async () => {
      mockWatchlistRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.removeFromWatchlist(1, 550);

      expect(result.message).toBe('Successfully removed');
      expect(mockWatchlistRepo.delete).toHaveBeenCalledWith({
        user: { id: 1 },
        tmdbId: 550,
      });
      expect(mockCacheManager.del).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when item does not exist', async () => {
      mockWatchlistRepo.delete.mockResolvedValue({ affected: 0 });

      await expect(service.removeFromWatchlist(1, 9999)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('searchMovies', () => {
    const mockTmdbResponse = {
      data: {
        results: [
          {
            id: 550,
            title: 'Fight Club',
            media_type: 'movie',
            poster_path: '/poster.jpg',
            release_date: '1999-10-15',
            vote_average: 8.8,
            vote_count: 25000,
            overview: 'A depressed man...',
          },
        ],
        total_pages: 1,
      },
    };

    it('should return cached results when available', async () => {
      const cached = [{ id: 550, title: 'Fight Club' }];
      mockCacheManager.get.mockResolvedValue(cached);

      const result = await service.searchMovies('fight club');

      expect(result).toEqual(cached);
      expect(mockHttpService.get).not.toHaveBeenCalled();
    });

    it('should query TMDB API on cache miss', async () => {
      mockCacheManager.get.mockResolvedValue(null);
      mockHttpService.get.mockReturnValue(of(mockTmdbResponse));

      await service.searchMovies('fight club');

      expect(mockHttpService.get).toHaveBeenCalled();
    });

    it('should cache results after TMDB API call', async () => {
      mockCacheManager.get.mockResolvedValue(null);
      mockHttpService.get.mockReturnValue(of(mockTmdbResponse));

      await service.searchMovies('fight club');

      expect(mockCacheManager.set).toHaveBeenCalled();
    });
  });

  describe('getProfileData stats', () => {
    const detail = (overrides: Partial<MovieDetailsExtendedDto>) =>
      ({
        runtime: 100,
        genres: [{ id: 1, name: 'Drama' }],
        mediaType: 'movie',
        ...overrides,
      }) as MovieDetailsExtendedDto;

    const setupWatched = (watched: WatchlistItem[]) => {
      mockUsersRepo.findOne.mockResolvedValue({ id: 1, username: 'bob' });
      mockWatchlistRepo.count.mockResolvedValue(watched.length);
      mockWatchlistRepo.update.mockResolvedValue(undefined);
      mockWatchlistRepo.find.mockImplementation(
        ({ where }: { where: { isWatched?: boolean } }) =>
          Promise.resolve(where.isWatched === true ? watched : []),
      );
    };

    it('uses stored facts for every watched title without calling TMDB', async () => {
      const watched = Array.from({ length: 35 }, (_, i) =>
        mockWatchlistItem({
          id: i + 1,
          tmdbId: 1000 + i,
          isWatched: true,
          runtimeMinutes: 100,
          episodeCount: 1,
          genres: ['Drama'],
          rewatchCount: 0,
        }),
      );
      setupWatched(watched);
      const detailsSpy = jest.spyOn(service, 'getMovieDetails');

      const { stats } = await service.getProfileData(1);

      expect(detailsSpy).not.toHaveBeenCalled();
      expect(stats.totalMinutes).toBe(35 * 100);
      expect(stats.genreDistribution[0]).toEqual({ name: 'Drama', value: 35 });
    });

    it('fills unfilled rows once and counts a show as runtime x episodes', async () => {
      setupWatched([
        mockWatchlistItem({
          id: 7,
          tmdbId: 1,
          mediaType: 'tv',
          isWatched: true,
          runtimeMinutes: null,
        }),
      ]);
      jest.spyOn(service, 'getMovieDetails').mockResolvedValue(
        detail({
          mediaType: 'tv',
          runtime: 40,
          seasons: [
            { seasonNumber: 1, name: 'S1', episodeCount: 10 },
            { seasonNumber: 2, name: 'S2', episodeCount: 8 },
          ],
        }),
      );

      const { stats } = await service.getProfileData(1);

      expect(mockWatchlistRepo.update).toHaveBeenCalledWith(
        { id: 7 },
        { runtimeMinutes: 40, episodeCount: 18, genres: ['Drama'] },
      );
      expect(stats.totalMinutes).toBe(40 * 18);
    });

    it('counts each rewatch as another full watch', async () => {
      setupWatched([
        mockWatchlistItem({
          isWatched: true,
          runtimeMinutes: 120,
          episodeCount: 1,
          genres: ['Drama'],
          rewatchCount: 2,
        }),
      ]);

      const { stats } = await service.getProfileData(1);

      expect(stats.totalMinutes).toBe(120 * 3);
    });

    it('stores TV composite genres as their movie genres', async () => {
      setupWatched([
        mockWatchlistItem({
          id: 1,
          tmdbId: 1,
          isWatched: true,
          runtimeMinutes: 100,
          episodeCount: 1,
          genres: ['Science Fiction'],
        }),
        mockWatchlistItem({
          id: 2,
          tmdbId: 2,
          mediaType: 'tv',
          isWatched: true,
          runtimeMinutes: null,
        }),
      ]);
      jest.spyOn(service, 'getMovieDetails').mockResolvedValue(
        detail({
          mediaType: 'tv',
          genres: [{ id: 10765, name: 'Sci-Fi & Fantasy' }],
          seasons: [{ seasonNumber: 1, name: 'S1', episodeCount: 1 }],
        }),
      );

      const { stats } = await service.getProfileData(1);

      expect(stats.genreDistribution).toEqual(
        expect.arrayContaining([
          { name: 'Science Fiction', value: 2 },
          { name: 'Fantasy', value: 1 },
        ]),
      );
      expect(
        stats.genreDistribution.find((g) => g.name === 'Sci-Fi & Fantasy'),
      ).toBeUndefined();
    });

    it('leaves a row unfilled when TMDB fails, without breaking stats', async () => {
      setupWatched([
        mockWatchlistItem({ isWatched: true, runtimeMinutes: null }),
      ]);
      jest
        .spyOn(service, 'getMovieDetails')
        .mockRejectedValue(new Error('TMDB down'));

      const { stats } = await service.getProfileData(1);

      expect(mockWatchlistRepo.update).not.toHaveBeenCalled();
      expect(stats.totalMinutes).toBe(0);
    });
  });
  describe('resolveMovie', () => {
    const movie = (
      id: number,
      title: string,
      releaseYear: string,
      mediaType: 'movie' | 'tv' = 'movie',
    ): MovieResultDto => ({
      id,
      title,
      originalTitle: title,
      description: '',
      releaseYear,
      rating: 8,
      posterUrl: `https://image.tmdb.org/t/p/w500/${id}.jpg`,
      mediaType,
      releaseDate: `${releaseYear}-01-01`,
    });

    const dunePartTwo = movie(693134, 'Dune: Part Two', '2024');
    const dune2021 = movie(438631, 'Dune', '2021');
    const dune1984 = movie(841, 'Dune', '1984');
    const duneProphecy = movie(90228, 'Dune: Prophecy', '2024', 'tv');

    const mockGroqCreate = jest.fn();
    const mockLogUsage = jest.fn().mockResolvedValue(undefined);
    let searchSpy: jest.SpyInstance;

    beforeEach(() => {
      const internals = service as unknown as {
        groq: unknown;
        aiUsageLogService: unknown;
      };
      internals.groq = { chat: { completions: { create: mockGroqCreate } } };
      internals.aiUsageLogService = { logUsage: mockLogUsage };
      searchSpy = jest.spyOn(service, 'searchMovies');
    });

    const llmReply = (content: string) => ({
      choices: [{ message: { content } }],
      usage: { total_tokens: 42 },
    });

    it('cleans the raw title, prefers the exact title + year and returns up to 3 alternatives (movies only)', async () => {
      searchSpy.mockResolvedValueOnce([
        dunePartTwo,
        duneProphecy,
        dune2021,
        dune1984,
        movie(1, 'Dune Drifter', '2020'),
        movie(2, 'Jodorowsky’s Dune', '2013'),
      ]);

      const result = await service.resolveMovie(
        1,
        'Дюна (2021) дивитись онлайн — HDRezka',
        undefined,
        'hdrezka.ag',
      );

      expect(searchSpy).toHaveBeenCalledWith('Дюна');
      // "Дюна" is not an exact match for the English titles, so the year decides.
      expect(result.best?.id).toBe(dune2021.id);
      expect(result.alternatives.map((m) => m.id)).toEqual([
        dunePartTwo.id,
        dune1984.id,
        1,
      ]);
      expect(
        [result.best, ...result.alternatives].some(
          (m) => m?.mediaType === 'tv',
        ),
      ).toBe(false);
      expect(mockGroqCreate).not.toHaveBeenCalled();
    });

    it('ranks an exact title match above more popular partial matches', async () => {
      searchSpy.mockResolvedValueOnce([dunePartTwo, dune2021, dune1984]);

      const result = await service.resolveMovie(1, 'Dune', 1984);

      expect(result.best?.id).toBe(dune1984.id);
      expect(result.alternatives[0].id).toBe(dune2021.id);
    });

    it('asks the LLM to normalize the title once when TMDB finds nothing, then retries', async () => {
      searchSpy.mockResolvedValueOnce([]).mockResolvedValueOnce([dune2021]);
      mockGroqCreate.mockResolvedValueOnce(
        llmReply('{"title": "Dune", "year": 2021}'),
      );

      const result = await service.resolveMovie(
        1,
        'DUNE.2021.1080p.WEB-DL.x264',
      );

      expect(mockGroqCreate).toHaveBeenCalledTimes(1);
      expect(searchSpy).toHaveBeenCalledTimes(2);
      expect(searchSpy).toHaveBeenLastCalledWith('Dune');
      expect(result.best?.id).toBe(dune2021.id);
      expect(mockLogUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 1,
          provider: 'groq',
          requestType: 'title_resolve',
          tokenCount: 42,
        }),
      );
    });

    it('returns an empty result (never throws) when the LLM call fails or times out', async () => {
      searchSpy.mockResolvedValue([]);
      mockGroqCreate.mockRejectedValueOnce(new Error('Request timed out.'));

      const result = await service.resolveMovie(1, 'Some obscure page title');

      expect(result).toEqual({
        query: 'Some obscure page title',
        best: null,
        alternatives: [],
      });
    });

    it('returns an empty result when the LLM says it is not a movie', async () => {
      searchSpy.mockResolvedValue([]);
      mockGroqCreate.mockResolvedValueOnce(llmReply('{"title": null}'));

      const result = await service.resolveMovie(1, 'My holiday video');

      expect(result.best).toBeNull();
      expect(searchSpy).toHaveBeenCalledTimes(1);
    });

    it('returns a cached result without searching again', async () => {
      const cached = { query: 'Dune', best: dune2021, alternatives: [] };
      mockCacheManager.get.mockResolvedValueOnce(cached);

      await expect(service.resolveMovie(1, 'Dune (2021)')).resolves.toBe(
        cached,
      );
      expect(searchSpy).not.toHaveBeenCalled();
    });
  });
});
