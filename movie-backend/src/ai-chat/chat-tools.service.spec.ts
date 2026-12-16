import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MoviesService } from '../movies/movies.service';
import { MovieResultDto } from '../movies/dto/movie-result.dto';
import { ChatToolAction, ChatToolsService } from './chat-tools.service';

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

const dune2021 = movie(438631, 'Dune', '2021');
const dune1984 = movie(841, 'Dune', '1984');
const dunePartTwo = movie(693134, 'Dune: Part Two', '2024');
const interstellar = movie(157336, 'Interstellar', '2014');

describe('ChatToolsService', () => {
  let service: ChatToolsService;
  let actions: ChatToolAction[];
  const userId = 7;

  const mockMoviesService = {
    searchMovies: jest.fn(),
    getMovieUserStatus: jest.fn(),
    addToWatchlist: jest.fn(),
    markAsWatched: jest.fn(),
    rateMovie: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    actions = [];
    mockMoviesService.searchMovies.mockResolvedValue([]);
    mockMoviesService.getMovieUserStatus.mockResolvedValue(null);
    mockMoviesService.addToWatchlist.mockResolvedValue({});
    mockMoviesService.markAsWatched.mockResolvedValue({});
    mockMoviesService.rateMovie.mockImplementation(
      (_userId: number, _tmdbId: number, rating: number) =>
        Promise.resolve({ rating }),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ChatToolsService,
        { provide: MoviesService, useValue: mockMoviesService },
      ],
    }).compile();
    service = module.get(ChatToolsService);
  });

  describe('argument validation', () => {
    it('rejects an empty title without touching TMDB or the list', async () => {
      const result = await service.addToWatchlist(
        userId,
        { title: '   ' },
        actions,
      );
      expect(result).toEqual({
        status: 'invalid_arguments',
        error: 'title must not be empty',
      });
      expect(mockMoviesService.searchMovies).not.toHaveBeenCalled();
    });

    it.each([0, 11, -3, Number.NaN])(
      'rejects rating %p for rate_movie',
      async (rating) => {
        const result = await service.rateMovie(
          userId,
          { title: 'Oppenheimer', rating },
          actions,
        );
        expect(result.status).toBe('invalid_arguments');
        expect(mockMoviesService.rateMovie).not.toHaveBeenCalled();
      },
    );

    it('requires a rating for rate_movie but not for mark_as_watched', async () => {
      expect(
        (await service.rateMovie(userId, { title: 'Oppenheimer' }, actions))
          .status,
      ).toBe('invalid_arguments');

      mockMoviesService.searchMovies.mockResolvedValueOnce([interstellar]);
      expect(
        (
          await service.markAsWatched(
            userId,
            { title: 'Interstellar' },
            actions,
          )
        ).status,
      ).toBe('done');
    });

    it('rejects a nonsense year', async () => {
      const result = await service.addToWatchlist(
        userId,
        { title: 'Dune', year: 21 },
        actions,
      );
      expect(result.status).toBe('invalid_arguments');
    });
  });

  describe('movie resolution', () => {
    it('does not guess between same-title movies when no year was given', async () => {
      mockMoviesService.searchMovies.mockResolvedValueOnce([
        dunePartTwo,
        dune2021,
        dune1984,
      ]);

      const result = await service.addToWatchlist(
        userId,
        { title: 'Dune' },
        actions,
      );

      expect(result).toMatchObject({
        status: 'ambiguous',
        candidates: [
          { title: 'Dune', year: '2021', posterUrl: dune2021.posterUrl },
          { title: 'Dune', year: '1984', posterUrl: dune1984.posterUrl },
        ],
      });
      expect(mockMoviesService.addToWatchlist).not.toHaveBeenCalled();
      expect(actions).toEqual([]);
    });

    it('picks the exact match when the year is given', async () => {
      mockMoviesService.searchMovies.mockResolvedValueOnce([
        dunePartTwo,
        dune2021,
        dune1984,
      ]);

      const result = await service.addToWatchlist(
        userId,
        { title: 'Dune', year: 2021 },
        actions,
      );

      expect(result).toEqual({ status: 'done', title: 'Dune', year: '2021' });
      expect(mockMoviesService.addToWatchlist).toHaveBeenCalledWith(
        userId,
        dune2021.id,
        'Dune',
        dune2021.posterUrl,
        'movie',
        dune2021.releaseDate,
      );
      expect(actions).toEqual([
        expect.objectContaining({
          type: 'added_to_watchlist',
          tmdbId: dune2021.id,
          releaseYear: '2021',
        }),
      ]);
    });

    it('matches a Ukrainian title through englishTitle', async () => {
      // TMDB finds "Дюна" but returns English titles (the app searches with en-US).
      mockMoviesService.searchMovies.mockResolvedValueOnce([
        dunePartTwo,
        dune2021,
      ]);

      const result = await service.addToWatchlist(
        userId,
        { title: 'Дюна', englishTitle: 'Dune', year: 2021 },
        actions,
      );

      expect(mockMoviesService.searchMovies).toHaveBeenCalledWith('Дюна');
      expect(result).toMatchObject({ status: 'done', title: 'Dune' });
    });

    it('falls back to the English title when the original query finds nothing', async () => {
      mockMoviesService.searchMovies
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([interstellar]);

      const result = await service.addToWatchlist(
        userId,
        { title: 'Інтерстелар', englishTitle: 'Interstellar' },
        actions,
      );

      expect(mockMoviesService.searchMovies).toHaveBeenNthCalledWith(
        1,
        'Інтерстелар',
      );
      expect(mockMoviesService.searchMovies).toHaveBeenNthCalledWith(
        2,
        'Interstellar',
      );
      expect(result).toMatchObject({ status: 'done', title: 'Interstellar' });
    });

    it('returns not_found when TMDB has nothing', async () => {
      const result = await service.addToWatchlist(
        userId,
        { title: 'Qwertyuiop' },
        actions,
      );
      expect(result).toEqual({ status: 'not_found', query: 'Qwertyuiop' });
    });

    it('respects mediaType so a same-name series does not make it ambiguous', async () => {
      mockMoviesService.searchMovies.mockResolvedValueOnce([
        movie(872585, 'Oppenheimer', '2023'),
        movie(1, 'Oppenheimer', '1980', 'tv'),
      ]);

      const result = await service.rateMovie(
        userId,
        { title: 'Oppenheimer', mediaType: 'movie', rating: 8 },
        actions,
      );

      expect(result).toEqual({
        status: 'done',
        title: 'Oppenheimer',
        year: '2023',
        rating: 8,
      });
    });
  });

  describe('list changes', () => {
    it('reports already_in_list instead of failing or recording an action', async () => {
      mockMoviesService.searchMovies.mockResolvedValueOnce([interstellar]);
      mockMoviesService.getMovieUserStatus.mockResolvedValueOnce({
        isWatched: true,
      });

      const result = await service.addToWatchlist(
        userId,
        { title: 'Interstellar' },
        actions,
      );

      expect(result).toEqual({
        status: 'already_in_list',
        title: 'Interstellar',
        year: '2014',
        isWatched: true,
      });
      expect(mockMoviesService.addToWatchlist).not.toHaveBeenCalled();
      expect(actions).toEqual([]);
    });

    it('mark_as_watched adds the movie first, marks it and saves the rating', async () => {
      mockMoviesService.searchMovies.mockResolvedValueOnce([interstellar]);

      const result = await service.markAsWatched(
        userId,
        { title: 'Interstellar', rating: 9 },
        actions,
      );

      expect(mockMoviesService.addToWatchlist).toHaveBeenCalled();
      expect(mockMoviesService.markAsWatched).toHaveBeenCalledWith(
        userId,
        interstellar.id,
      );
      expect(mockMoviesService.rateMovie).toHaveBeenCalledWith(
        userId,
        interstellar.id,
        9,
      );
      expect(result).toMatchObject({ status: 'done', rating: 9 });
      expect(actions).toEqual([
        expect.objectContaining({ type: 'marked_watched', rating: 9 }),
      ]);
    });

    it('still marks as watched when the movie is already in the list', async () => {
      mockMoviesService.searchMovies.mockResolvedValueOnce([interstellar]);
      mockMoviesService.addToWatchlist.mockRejectedValueOnce(
        new BadRequestException('Media is already in your watchlist'),
      );

      const result = await service.markAsWatched(
        userId,
        { title: 'Interstellar' },
        actions,
      );

      expect(result.status).toBe('done');
      expect(mockMoviesService.markAsWatched).toHaveBeenCalled();
      expect(mockMoviesService.rateMovie).not.toHaveBeenCalled();
    });

    it('turns unexpected failures into an error result instead of throwing', async () => {
      mockMoviesService.searchMovies.mockResolvedValueOnce([interstellar]);
      mockMoviesService.markAsWatched.mockRejectedValueOnce(
        new Error('DB down'),
      );

      const result = await service.markAsWatched(
        userId,
        { title: 'Interstellar' },
        actions,
      );

      expect(result.status).toBe('error');
      expect(actions).toEqual([]);
    });
  });

  describe('buildTools', () => {
    it('always acts on the bound user, ignoring any userId the LLM sneaks into the input', async () => {
      mockMoviesService.searchMovies.mockResolvedValueOnce([interstellar]);
      const execute = service.buildTools(userId, actions).add_to_watchlist
        .execute!;

      await execute(
        { title: 'Interstellar', userId: 999 },
        {} as Parameters<typeof execute>[1],
      );

      expect(mockMoviesService.getMovieUserStatus).toHaveBeenCalledWith(
        userId,
        interstellar.id,
      );
      expect(mockMoviesService.addToWatchlist).toHaveBeenCalledWith(
        userId,
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(actions).toHaveLength(1);
    });
  });
});
