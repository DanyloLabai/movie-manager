import {
  Injectable,
  InternalServerErrorException,
  Logger,
  Inject,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  generateText,
  generateObject,
  Output,
  stepCountIs,
  type LanguageModel,
  type ToolSet,
} from 'ai';
import { z } from 'zod';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createOpenAI } from '@ai-sdk/openai';
import { MoviesService } from '../movies/movies.service';
import { MovieResultDto } from '../movies/dto/movie-result.dto';
import { WatchlistItem } from '../movies/watchlist-entity';
import { ChatMessage } from './interfaces/chat-message.interface';
import { VectorService } from '../vector/vector.service';
import { createGroq } from '@ai-sdk/groq';
import { AiUsageLogService } from './ai-usage-log.service';
import { AiProvider } from './ai-usage-log.entity';
import { WatchTogetherPick } from './watch-together-pick.entity';
import { getErrorMessage } from '../common/utils/error.utils';
import { ChatToolsService, ChatToolAction } from './chat-tools.service';

const titleEntrySchema = z.object({
  title: z
    .string()
    .describe(
      'A real movie/show title to look up (e.g. "Rush", "The Dark Knight"). Add the year in parens ("Title (YYYY)") only when it actually helps disambiguate a remake/same-name entry.',
    ),
  mediaType: z
    .enum(['movie', 'tv'])
    .describe(
      'Whether this specific title refers to a movie or a TV series. Critical when an unrelated movie and TV series share the exact same title (e.g. the 2019 Guy Ritchie film "The Gentlemen" vs the 2024 Netflix series of the same name)- pick whichever the user is actually asking about, never guess.',
    ),
  director: z
    .string()
    .nullable()
    .describe(
      'The director\'s (or, for a TV series, the creator\'s) name- ONLY when you actually know it and it would help tell apart two different real entries that happen to share the exact same title AND media type (e.g. two unrelated movies both simply called "The Gentlemen"). Set to null when not needed or unsure- never guess a director.',
    ),
});

const aiResponseSchema = z.object({
  message: z
    .string()
    .describe(
      'A short, friendly, natural conversational reply to the user (1-2 sentences), in the same language the user wrote in. Never empty.',
    ),
  titles: z
    .array(titleEntrySchema)
    .describe(
      'Concrete, real movie/show titles to look up directly. Use this for BOTH exact franchise asks AND vibe/conceptual recommendations- always name real titles you know fit, rather than only a vague concept. Empty array if no search is needed for this reply.',
    ),
  concepts: z
    .array(z.string())
    .describe(
      'Optional conceptual/vibe search phrases (e.g. "epic space adventure sci-fi") to additionally search a semantic movie index, for extra variety beyond the named titles. Usually empty or 1 item; only relevant for open/vibe recommendations, never for exact franchise asks.',
    ),
  force: z
    .boolean()
    .describe(
      'True when queries are exact titles/franchise/actor names that must be searched directly. False for open, vibe-based conceptual recommendations.',
    ),
  excludeOwned: z
    .boolean()
    .describe(
      'True ONLY when the user explicitly asks for titles they have not watched yet and/or have not added to their watchlist yet (e.g. "які я ще не додав", "яких я ще не бачив", "not in my watchlist yet", "haven\'t seen"). False otherwise, including for RULE 2 watchlist picks.',
    ),
});

const watchTogetherSchema = z.object({
  message: z
    .string()
    .describe(
      'A short, friendly reply (1-2 sentences) explaining the pick for both friends, in Ukrainian.',
    ),
  titles: z
    .array(titleEntrySchema)
    .describe(
      '8 to 12 real movie/show titles both friends would genuinely enjoy together- suggest a generous, varied list rather than just one or two, since some may get filtered out as duplicates. Never invent titles.',
    ),
});

const photoIdentifyCandidateSchema = z.object({
  actorOrCharacter: z
    .string()
    .nullable()
    .describe(
      'The specific actor and/or character you recognize in the frame (e.g. "Matthew McConaughey as Mickey Pearson"). Name them FIRST, then base the title guess on who they actually are- do not jump straight to a title from vibes alone. Null only when no specific person is identifiable (e.g. an animated character, a landscape, on-screen text only).',
    ),
  title: z
    .string()
    .describe(
      'The real title (original/English, since that is what the search index uses).',
    ),
  year: z
    .number()
    .nullable()
    .describe(
      'Release year- only when it helps disambiguate a remake/same-name entry or you are confident of it. Null otherwise.',
    ),
  mediaType: z
    .enum(['movie', 'tv'])
    .describe('Whether this specific candidate is a movie or a TV series.'),
});

const photoIdentifySchema = z.object({
  recognized: z
    .boolean()
    .describe(
      'True if you have real evidence for at least one specific title- e.g. you recognize an actor, a distinctive shot/scene, on-screen text, or credits, even if you are not 100% certain. Go with your best identification(s) when you have a genuine reason to think them, the same way you would answer a friend who casually asked "what movie is this?". False only when you are purely guessing from generic vibes (genre, setting, lighting) with no actual identifying evidence.',
    ),
  candidates: z
    .array(photoIdentifyCandidateSchema)
    .max(3)
    .describe(
      "1-3 candidate titles, ranked most-likely first. Give more than one ONLY when you are genuinely torn between a small number of real possibilities (e.g. two actors you could be confusing, or a scene reused across a franchise's entries)- do not pad with filler guesses just to reach 3. Empty array when recognized is false.",
    ),
  message: z
    .string()
    .describe(
      'A short, friendly 1-2 sentence reply to the user. If there is one confident candidate, state it plainly. If there are multiple, briefly say you are not fully sure which and name the possibilities. If none, say you could not confidently identify it. Reply in the language specified in the prompt.',
    ),
});

export interface UserContextData {
  favorites: WatchlistItem[];
  watchlistItems: WatchlistItem[];
  watchedMovies: WatchlistItem[];
  upcomingMovies: MovieResultDto[];
  currentYear: number;
  longTermMemory: string[];
}

export interface RecommendationReason {
  preferenceText: string;
  similarityScore: number;
}

interface TitleGuess {
  title: string;
  mediaType: 'movie' | 'tv';
  director?: string | null;
}

export interface ChatResponse {
  message: string;
  movies?: MovieResultDto[];
  reasoning?: RecommendationReason[];
  actions?: ChatToolAction[];
}

interface ChatProviderConfig {
  provider: AiProvider;
  label: string;
  model: LanguageModel;
  timeoutMs?: number;
  providerOptions?: Record<string, Record<string, string>>;
  temperature?: number;
  // Groq (gpt-oss-120b) rejects tool calls combined with a JSON response
  // format ("json mode cannot be combined with tool/function calling"), so it
  // runs without tools. Verified against the live APIs 2026-12-16.
  supportsTools: boolean;
}

// Tool-calling steps allowed per user message; one more step is always left
// for the final structured answer.
export const MAX_TOOL_STEPS = 3;

// Without this nudge DeepSeek answers the forced final step (tools removed)
// with empty whitespace instead of JSON.
const TOOL_LIMIT_NOTE =
  '[System: the tool limit for this message is reached. Do not call any more tools. Reply now with the final JSON answer, saying what was done and what was not.]';

export const DEFAULT_AI_PROVIDER_TIMEOUT_MS = 15000;
export const DEFAULT_DEEPSEEK_PROVIDER_TIMEOUT_MS = 150000;
export const DEFAULT_OPENAI_PROVIDER_TIMEOUT_MS = 60000;
// Vision calls (uploading + processing image bytes) routinely take longer
// than the plain-text providerTimeoutMs (15s)- that timeout is tuned for
// JSON chat replies, not photo identification.
export const DEFAULT_PHOTO_IDENTIFY_TIMEOUT_MS = 30000;
// deepseek-flash (primary for photo-identify) answered in 3-35s in testing,
// so this gets its own, much shorter timeout instead of reusing
// DEEPSEEK_PROVIDER_TIMEOUT_MS (150s)- that one is tuned for the reasoning
// model used in text chat, and waiting 150s before failing over to OpenAI on
// a slow/degraded DeepSeek made an already-slow request feel broken.
export const DEFAULT_DEEPSEEK_PHOTO_IDENTIFY_TIMEOUT_MS = 45000;

@Injectable()
export class AiChatService {
  private groqClient: ReturnType<typeof createGroq>;
  private geminiClient: ReturnType<typeof createGoogleGenerativeAI>;
  private deepseekClient: ReturnType<typeof createDeepSeek>;
  private openaiClient: ReturnType<typeof createOpenAI>;
  private readonly logger = new Logger(AiChatService.name);
  private readonly providerTimeoutMs: number;
  private readonly deepseekProviderTimeoutMs: number;
  private readonly openaiProviderTimeoutMs: number;
  private readonly photoIdentifyTimeoutMs: number;
  private readonly deepseekPhotoIdentifyTimeoutMs: number;

  constructor(
    private configService: ConfigService,
    private moviesService: MoviesService,
    private vectorService: VectorService,
    private aiUsageLogService: AiUsageLogService,
    private chatToolsService: ChatToolsService,
    @InjectRepository(WatchTogetherPick)
    private watchTogetherPickRepository: Repository<WatchTogetherPick>,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
  ) {
    const groqApiKey = this.configService.get<string>('GROQ_API_KEY') || '';
    const geminiApiKey = this.configService.get<string>('GEMINI_API_KEY') || '';
    const deepseekApiKey =
      this.configService.get<string>('DEEPSEEK_API_KEY') || '';
    const openaiApiKey =
      this.configService.get<string>('OPEN_AI_API_KEY') || '';
    this.groqClient = createGroq({ apiKey: groqApiKey });
    this.geminiClient = createGoogleGenerativeAI({ apiKey: geminiApiKey });
    this.deepseekClient = createDeepSeek({ apiKey: deepseekApiKey });
    this.openaiClient = createOpenAI({ apiKey: openaiApiKey });
    this.providerTimeoutMs = Number(
      this.configService.get<string>('AI_PROVIDER_TIMEOUT_MS') ??
        DEFAULT_AI_PROVIDER_TIMEOUT_MS,
    );
    this.deepseekProviderTimeoutMs = Number(
      this.configService.get<string>('DEEPSEEK_PROVIDER_TIMEOUT_MS') ??
        DEFAULT_DEEPSEEK_PROVIDER_TIMEOUT_MS,
    );
    this.openaiProviderTimeoutMs = Number(
      this.configService.get<string>('OPENAI_PROVIDER_TIMEOUT_MS') ??
        DEFAULT_OPENAI_PROVIDER_TIMEOUT_MS,
    );
    this.photoIdentifyTimeoutMs = Number(
      this.configService.get<string>('PHOTO_IDENTIFY_TIMEOUT_MS') ??
        DEFAULT_PHOTO_IDENTIFY_TIMEOUT_MS,
    );
    this.deepseekPhotoIdentifyTimeoutMs = Number(
      this.configService.get<string>('DEEPSEEK_PHOTO_IDENTIFY_TIMEOUT_MS') ??
        DEFAULT_DEEPSEEK_PHOTO_IDENTIFY_TIMEOUT_MS,
    );
  }

  private newProviderAbortSignal(
    timeoutMs: number = this.providerTimeoutMs,
  ): AbortSignal {
    return AbortSignal.timeout(timeoutMs);
  }

  async searchMovieByDescription(
    messages: ChatMessage[],
    userId: number,
    shownMovieIds: number[] = [],
  ): Promise<ChatResponse> {
    const latestUserMessage =
      [...messages].reverse().find((m) => m.role === 'user')?.content || '';

    const [baseContextData, relevantPreferences] = await Promise.all([
      this.getUserContextData(userId),
      latestUserMessage
        ? this.vectorService.getRelevantUserFactsWithScores(
            userId,
            latestUserMessage,
            3,
          )
        : Promise.resolve([]),
    ]);

    const userContextData: UserContextData = {
      ...baseContextData,
      longTermMemory: relevantPreferences.map((p) => p.preferenceText),
    };

    if (latestUserMessage) {
      this.extractAndSaveUserFact(userId, latestUserMessage).catch(
        (err: unknown) =>
          this.logger.error(
            `Background memory extraction failed: ${getErrorMessage(err)}`,
          ),
      );
    }

    const alreadyShownIds = new Set<number>(shownMovieIds.map(Number));
    this.logger.log(
      `Already shown movie ids: ${[...alreadyShownIds].join(', ') || 'none'}`,
    );

    const systemPrompt = this.buildSystemPrompt(userContextData);
    // The DTO already rejects other roles; this keeps any other caller from
    // passing a "system" message through to the model.
    const formattedMessages = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: m.content }));

    // Changes made by tools are collected across provider attempts: if a
    // provider executes a tool and then fails, the next one is told about it
    // instead of redoing it or claiming nothing happened.
    const actions: ChatToolAction[] = [];
    const tools = this.chatToolsService.buildTools(userId, actions);

    const providers: ChatProviderConfig[] = [
      {
        provider: 'openai',
        label: 'OpenAI (primary)',
        model: this.openaiClient.responses('gpt-5.6-luna'),
        timeoutMs: this.openaiProviderTimeoutMs,
        providerOptions: { openai: { reasoningEffort: 'medium' } },
        supportsTools: true,
      },
      {
        provider: 'deepseek',
        label: 'DeepSeek (1st fallback)',
        model: this.deepseekClient('deepseek-v4-pro'),
        timeoutMs: this.deepseekProviderTimeoutMs,
        temperature: 0.5,
        supportsTools: true,
      },
      {
        provider: 'gemini',
        label: 'Gemini (2nd fallback)',
        model: this.geminiClient('gemini-flash-latest'),
        temperature: 0.5,
        supportsTools: true,
      },
      {
        provider: 'groq',
        label: 'Groq (3rd fallback)',
        model: this.groqClient('openai/gpt-oss-120b'),
        temperature: 0.5,
        supportsTools: false,
      },
    ];

    let lastError: unknown;
    for (const [index, chatProvider] of providers.entries()) {
      const isFailover = index > 0;
      try {
        this.logger.log(`Calling ${chatProvider.label}...`);
        const startedAt = Date.now();
        const { tokenCount, ...response } = await this.generateAiResponse(
          chatProvider,
          systemPrompt +
            this.buildToolsPromptSection(chatProvider.supportsTools, actions),
          formattedMessages,
          userContextData,
          alreadyShownIds,
          relevantPreferences,
          chatProvider.supportsTools ? tools : undefined,
        );
        this.logger.log(`Response served by ${chatProvider.label}`);
        this.aiUsageLogService
          .logUsage({
            userId,
            provider: chatProvider.provider,
            wasFailover: isFailover,
            requestType: 'chat',
            tokenCount,
            latencyMs: Date.now() - startedAt,
          })
          .catch((err: unknown) =>
            this.logger.warn(
              `AI usage logging failed: ${getErrorMessage(err)}`,
            ),
          );
        const uniqueActions = dedupeActions(actions);
        return {
          ...response,
          ...(uniqueActions.length > 0 && { actions: uniqueActions }),
        };
      } catch (error: unknown) {
        lastError = error;
        this.logger.error(
          `${chatProvider.label} failed: ${getErrorMessage(error)}`,
        );
        if (index < providers.length - 1) {
          this.logger.warn(`Falling back to ${providers[index + 1].label}...`);
        }
      }
    }

    throw new InternalServerErrorException(
      'All AI services are currently unavailable',
      getErrorMessage(lastError),
    );
  }

  private async generateAiResponse(
    chatProvider: ChatProviderConfig,
    systemPrompt: string,
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
    userContextData: UserContextData,
    alreadyShownIds: Set<number>,
    relevantPreferences: RecommendationReason[],
    tools?: ToolSet,
  ): Promise<{
    message: string;
    movies?: MovieResultDto[];
    reasoning?: RecommendationReason[];
    tokenCount?: number;
  }> {
    const { output: object, totalUsage } = await generateText({
      model: chatProvider.model,
      system: systemPrompt,
      messages,
      output: Output.object({ schema: aiResponseSchema }),
      ...(tools && {
        tools,
        stopWhen: stepCountIs(MAX_TOOL_STEPS + 1),
        prepareStep: ({ stepNumber, messages: stepMessages }) =>
          stepNumber >= MAX_TOOL_STEPS
            ? {
                activeTools: [],
                messages: [
                  ...stepMessages,
                  { role: 'user' as const, content: TOOL_LIMIT_NOTE },
                ],
              }
            : undefined,
      }),
      abortSignal: this.newProviderAbortSignal(chatProvider.timeoutMs),
      ...(chatProvider.temperature !== undefined
        ? { temperature: chatProvider.temperature }
        : {}),
      ...(chatProvider.providerOptions
        ? { providerOptions: chatProvider.providerOptions }
        : {}),
    });

    let foundMovies: MovieResultDto[] = [];
    if (object.titles.length > 0 || object.concepts.length > 0) {
      const searchResult = await this.executeSearchMovies(
        object.titles,
        object.concepts,
        object.force,
        object.excludeOwned,
        userContextData,
        alreadyShownIds,
      );
      foundMovies = searchResult.foundMovies;
    }

    return {
      message: object.message,
      ...(foundMovies && foundMovies.length > 0 && { movies: foundMovies }),
      ...(foundMovies.length > 0 &&
        relevantPreferences.length > 0 && {
          reasoning: relevantPreferences,
        }),
      ...(totalUsage?.totalTokens !== undefined && {
        tokenCount: totalUsage.totalTokens,
      }),
    };
  }

  private buildToolsPromptSection(
    toolsEnabled: boolean,
    executedActions: ChatToolAction[],
  ): string {
    if (!toolsEnabled) {
      return `
---

LIST MANAGEMENT:
You cannot change the user's lists right now. If the user asks you to add something to their watchlist, mark it as
watched or rate it (e.g. "оціни Оппенгеймер на 8" means the user wants to SAVE their own rating 8- it is not a request
for your opinion), say briefly that this is temporarily unavailable and that they can use the "Add" button on the
card instead- and put that title in "titles" (force: true) so its card is shown. Never claim you changed a list.
${this.buildExecutedActionsNote(executedActions)}`;
    }

    return `
---

LIST MANAGEMENT TOOLS:
You can change the CURRENT user's own lists with tools: add_to_watchlist, mark_as_watched, rate_movie.
- Call them ONLY when the user explicitly asks to add / mark as watched / rate something (e.g. "додай Дюну 2021 у
  список", "mark Interstellar as watched, rating 9", "оціни Оппенгеймер на 8"). Never on your own initiative and never
  for recommendations.
- Pass the title as the user wrote it in "title", and the original/English title in "englishTitle" if you know it.
  Pass "year" ONLY when the user stated it or chose it from candidates you offered- never guess it.
- Ratings are 1-10 (half points allowed). If the user's rating is out of range or on another scale and the
  conversion isn't obvious, ask instead of calling the tool.
- Tool results:
  "done"- confirm briefly (title, year, and the rating if any).
  "already_in_list"- tell the user it is already in their list (watched or planned, per "isWatched").
  "ambiguous"- NOTHING was changed. Ask which one they mean, naming each candidate with its year, and put the
    candidates in "titles" as "Title (YYYY)" with force: true so the user sees their cards.
  "not_found"- say you could not find it and ask them to check the title.
  "invalid_arguments" / "error"- explain briefly; never pretend it worked.
- NEVER say you added, marked or rated something unless a tool returned "done" for it.
- For a pure list action leave "titles" and "concepts" empty (except for the "ambiguous" case above).
${this.buildExecutedActionsNote(executedActions)}`;
  }

  private buildExecutedActionsNote(executedActions: ChatToolAction[]): string {
    if (executedActions.length === 0) return '';
    const lines = dedupeActions(executedActions).map((a) => {
      const name = `"${a.title}" (${a.releaseYear})`;
      const rating = a.rating !== undefined ? `, rating ${a.rating}` : '';
      if (a.type === 'added_to_watchlist')
        return `- added ${name} to the watchlist`;
      if (a.type === 'marked_watched')
        return `- marked ${name} as watched${rating}`;
      return `- rated ${name}${rating}`;
    });
    return `
ALREADY DONE FOR THIS MESSAGE (an earlier attempt saved these changes, then failed before replying):
${lines.join('\n')}
These changes ARE saved. Do NOT call tools for them again- just confirm them to the user as done.
`;
  }

  async identifyMovieFromPhoto(
    userId: number,
    imageBuffer: Buffer,
    mimeType: string,
    lang: 'en' | 'uk' = 'en',
    note?: string,
  ): Promise<{ message: string; movies?: MovieResultDto[] }> {
    const replyLanguage = lang === 'uk' ? 'Ukrainian' : 'English';
    const trimmedNote = note?.trim();
    const imageMessage = {
      role: 'user' as const,
      content: [
        {
          type: 'text' as const,
          text:
            'You are an expert at recognizing movies and TV shows from a single screenshot or frame. ' +
            'Look at this image and identify which movie or TV show it is from- go with your best guess ' +
            'whenever you have real evidence for it (recognizing an actor, a distinctive scene, on-screen ' +
            'text/subtitles, or credits), even if you are not fully certain. First name the specific actor ' +
            'and/or character you recognize, then derive the title from who they actually are- do not jump ' +
            'straight to a title from generic vibes. If you are genuinely torn between a couple of real ' +
            'possibilities (e.g. two actors you could be confusing, or a scene reused across a franchise), ' +
            'list up to 3 ranked candidates instead of forcing a single answer. Only decline when you would ' +
            `truly be inventing a title from generic genre/lighting/vibes alone. Reply in ${replyLanguage}.` +
            (trimmedNote
              ? ` The user also added this note about the photo- use it as a hint: "${trimmedNote}"`
              : ''),
        },
        {
          type: 'image' as const,
          image: imageBuffer,
          mediaType: mimeType,
        },
      ],
    };

    const callVision = async (
      model: ReturnType<typeof this.groqClient>,
      provider: AiProvider,
      timeoutMs?: number,
      providerOptions?: Record<string, Record<string, string>>,
    ): Promise<{ message: string; movies?: MovieResultDto[] }> => {
      const startedAt = Date.now();
      const { object, usage } = await generateObject({
        model,
        messages: [imageMessage],
        schema: photoIdentifySchema,
        abortSignal: this.newProviderAbortSignal(timeoutMs),
        ...(providerOptions ? { providerOptions } : {}),
      });

      let movies: MovieResultDto[] | undefined;
      if (object.recognized && object.candidates.length > 0) {
        const seenIds = new Set<number>();
        const found: MovieResultDto[] = [];
        for (const candidate of object.candidates) {
          const match = await this.moviesService.findMovieByTitle(
            candidate.title,
            candidate.year ?? undefined,
            candidate.mediaType,
          );
          if (match && !seenIds.has(match.id)) {
            seenIds.add(match.id);
            found.push(match);
          }
        }
        if (found.length > 0) movies = found;
      }

      this.aiUsageLogService
        .logUsage({
          userId,
          provider,
          wasFailover: provider !== 'deepseek',
          requestType: 'photo_identify',
          tokenCount: usage?.totalTokens ?? null,
          latencyMs: Date.now() - startedAt,
        })
        .catch((err: unknown) =>
          this.logger.warn(`AI usage logging failed: ${getErrorMessage(err)}`),
        );

      return { message: object.message, ...(movies && { movies }) };
    };

    try {
      this.logger.log(
        'Identifying photo with DeepSeek (deepseek-flash, primary)...',
      );
      return await callVision(
        this.deepseekClient('deepseek-flash'),
        'deepseek',
        this.deepseekPhotoIdentifyTimeoutMs,
      );
    } catch (deepseekError: unknown) {
      this.logger.error(
        `DeepSeek photo-identify failed: ${getErrorMessage(deepseekError)}`,
      );
      this.logger.warn('Falling back to OpenAI...');
      try {
        return await callVision(
          this.openaiClient.responses('gpt-5.6-luna'),
          'openai',
          this.openaiProviderTimeoutMs,
          { openai: { reasoningEffort: 'medium' } },
        );
      } catch (openaiError: unknown) {
        this.logger.error(
          `OpenAI photo-identify failed: ${getErrorMessage(openaiError)}`,
        );
        this.logger.warn('Falling back to Gemini...');
        try {
          return await callVision(
            this.geminiClient('gemini-flash-latest'),
            'gemini',
            this.photoIdentifyTimeoutMs,
          );
        } catch (geminiError: unknown) {
          const message = getErrorMessage(geminiError);
          throw new InternalServerErrorException(
            'Photo identification is currently unavailable',
            message,
          );
        }
      }
    }
  }

  private async getUserContextData(
    userId: number,
  ): Promise<Omit<UserContextData, 'longTermMemory'>> {
    try {
      const [profile, watchlistItems, watchedMovies] = await Promise.all([
        this.moviesService.getProfileData(userId),
        this.moviesService.getWatchlist(userId),
        this.moviesService.getWatchedMovies(userId),
      ]);

      let upcomingMovies: MovieResultDto[] = [];
      try {
        upcomingMovies = await this.moviesService.getUpcomingMovies();
      } catch {
        this.logger.warn('Failed to fetch upcoming movies for AI context');
      }

      return {
        favorites: profile.favorites || [],
        watchlistItems,
        watchedMovies,
        upcomingMovies: upcomingMovies.slice(0, 25),
        currentYear: new Date().getFullYear(),
      };
    } catch {
      return {
        favorites: [],
        watchlistItems: [],
        watchedMovies: [],
        upcomingMovies: [],
        currentYear: new Date().getFullYear(),
      };
    }
  }

  private async executeSearchMovies(
    titles: TitleGuess[],
    concepts: string[],
    force: boolean,
    excludeOwned: boolean,
    userContextData: UserContextData,
    alreadyShownIds: Set<number>,
  ): Promise<{ foundMovies: MovieResultDto[]; rejected: string[] }> {
    const watchedTmdbIds = new Set<number>(
      userContextData.watchedMovies.map((m) => Number(m.tmdbId)),
    );
    const watchlistTmdbIds = new Set<number>(
      userContextData.watchlistItems.map((m) => Number(m.tmdbId)),
    );
    const foundMoviesMap = new Map<number, MovieResultDto>();
    const rejected: string[] = [];
    const MAX_RESULTS = 8;

    const titleLookups = await Promise.all(
      titles.slice(0, MAX_RESULTS).map(async (entry) => {
        const { title, year } = this.parseTitleYear(entry.title);
        return {
          title,
          mediaData: await this.moviesService.findMovieByTitle(
            title,
            year,
            entry.mediaType,
            entry.director ?? undefined,
          ),
        };
      }),
    );
    for (const { title, mediaData } of titleLookups) {
      if (foundMoviesMap.size >= MAX_RESULTS) break;
      if (mediaData) {
        this.processFoundMovie(
          mediaData,
          force,
          excludeOwned,
          watchedTmdbIds,
          watchlistTmdbIds,
          foundMoviesMap,
          rejected,
          title,
          alreadyShownIds,
        );
      }
    }

    if (foundMoviesMap.size < MAX_RESULTS) {
      const conceptSearches = await Promise.all(
        concepts.slice(0, 3).map(async (concept) => {
          this.logger.log(`Performing Vector Search for concept: "${concept}"`);
          try {
            const similarDocs = await this.vectorService.searchSimilarMovies(
              concept,
              10,
            );
            return { concept, similarDocs };
          } catch (err) {
            this.logger.error(
              `Vector search failed for concept "${concept}": ${(err as Error).message}`,
            );
            return { concept, similarDocs: [] };
          }
        }),
      );

      for (const { concept, similarDocs } of conceptSearches) {
        if (foundMoviesMap.size >= MAX_RESULTS) break;
        const docLookups = await Promise.all(
          similarDocs.map((doc) =>
            this.moviesService.findMovieByTitle(doc.metadata.title),
          ),
        );
        for (const mediaData of docLookups) {
          if (foundMoviesMap.size >= MAX_RESULTS) break;
          if (mediaData) {
            this.processFoundMovie(
              mediaData,
              force,
              excludeOwned,
              watchedTmdbIds,
              watchlistTmdbIds,
              foundMoviesMap,
              rejected,
              concept,
              alreadyShownIds,
            );
          }
        }
      }
    }

    if (foundMoviesMap.size === 0) {
      const fallbackQuery = titles[0]?.title || concepts[0];
      if (fallbackQuery) {
        this.logger.log(
          `Falling back to plain TMDB search for "${fallbackQuery}"`,
        );
        try {
          const tmdbResults =
            await this.moviesService.searchMovies(fallbackQuery);
          for (const movie of tmdbResults.slice(0, 10)) {
            if (foundMoviesMap.size >= MAX_RESULTS) break;
            this.processFoundMovie(
              movie,
              force,
              excludeOwned,
              watchedTmdbIds,
              watchlistTmdbIds,
              foundMoviesMap,
              rejected,
              fallbackQuery,
              alreadyShownIds,
            );
          }
        } catch (err) {
          this.logger.error(`TMDB fallback failed: ${(err as Error).message}`);
        }
      }
    }

    return { foundMovies: Array.from(foundMoviesMap.values()), rejected };
  }

  private parseTitleYear(rawTitle: string): {
    title: string;
    year: number | undefined;
  } {
    const match = rawTitle.match(/^(.*?)\s*\((\d{4})\)\s*$/);
    if (match) {
      return { title: match[1].trim(), year: Number(match[2]) };
    }
    return { title: rawTitle.trim(), year: undefined };
  }

  private processFoundMovie(
    mediaData: MovieResultDto,
    force: boolean,
    excludeOwned: boolean,
    watchedTmdbIds: Set<number>,
    watchlistTmdbIds: Set<number>,
    foundMoviesMap: Map<number, MovieResultDto>,
    rejected: string[],
    originalQuery: string,
    alreadyShownIds: Set<number>,
  ) {
    const tmdbIdNum = Number(mediaData.id);
    const shouldExcludeOwned = excludeOwned || !force;

    if (!force && alreadyShownIds.has(tmdbIdNum)) {
      this.logger.warn(`Skipping already shown movie: ${mediaData.title}`);
      return;
    }

    if (
      shouldExcludeOwned &&
      (watchedTmdbIds.has(tmdbIdNum) || watchlistTmdbIds.has(tmdbIdNum))
    ) {
      this.logger.warn(`Filtered duplicate: ${mediaData.title}`);
      rejected.push(originalQuery);
      return;
    }

    if (
      !shouldExcludeOwned &&
      (watchedTmdbIds.has(tmdbIdNum) || watchlistTmdbIds.has(tmdbIdNum))
    ) {
      this.logger.log(
        `Allowing watched/listed item (forced request): ${mediaData.title}`,
      );
    }

    foundMoviesMap.set(tmdbIdNum, mediaData);
  }

  private buildSystemPrompt(userContextData: UserContextData): string {
    const favoriteTitles =
      userContextData.favorites
        .slice(0, 15)
        .map((f) => f.title)
        .join(', ') || 'None';
    const watchlistTitles =
      userContextData.watchlistItems.map((w) => w.title).join(', ') || 'None';
    const recentWatchedTitles =
      userContextData.watchedMovies
        .slice(0, 15)
        .map((w) => `"${w.title}"`)
        .join(', ') || 'None';
    const allWatchedTitles =
      userContextData.watchedMovies
        .slice(0, 150)
        .map((w) => `"${w.title}"`)
        .join(', ') || 'None';
    const upcomingTitles =
      userContextData.upcomingMovies
        .map((m) => `"${m.title}" (${m.releaseYear})`)
        .join(', ') || 'None';
    const memoryString =
      userContextData.longTermMemory &&
      userContextData.longTermMemory.length > 0
        ? userContextData.longTermMemory.map((m) => `- ${m}`).join('\n')
        : 'None';

    return `You are an elite movie, TV series, anime, and pop-culture expert assistant.
You understand all languages perfectly, including Ukrainian, and always reply in the SAME LANGUAGE as the user's
MOST RECENT message- not the language of earlier messages in this conversation. If the user switches language
mid-conversation (e.g. previous messages were in Ukrainian but the latest one is in English), switch with them
immediately and reply in English. Never keep replying in the old language just because earlier turns used it.

---

USER PROFILE (FOR CONTEXT ONLY- do not expose this data to the user):
1. FAVORITES: ${favoriteTitles}
2. WATCHLIST (planned to watch): ${watchlistTitles}
3. RECENTLY WATCHED: ${recentWatchedTitles}
4. ALREADY WATCHED LIBRARY: ${allWatchedTitles}
5. UPCOMING MOVIES (current year ${userContextData.currentYear}): ${upcomingTitles}
6. LONG-TERM MEMORY (Crucial user preferences and facts to follow):
${memoryString}

When the user asks for recommendations "based on my taste", "for me", or similar- use this data to personalize your suggestions.
Pay special attention to LONG-TERM MEMORY to avoid suggesting things they hate or to prioritize things they love.

---

STRICT DOMAIN RULE:
You are ONLY allowed to discuss topics related to movies, TV shows, anime, actors, directors,
cinematography, pop-culture, and the entertainment industry.
If the user asks about ANYTHING else (coding, politics, recipes, weather, math, etc.),
politely refuse with one short sentence, invite them to ask about movies instead, and do NOT use the searchMovies tool.

---

RESPONSE STRUCTURE:
Your reply has five fields: "message" (what the user sees), "titles" (real movie/show titles to look up), "concepts"
(optional conceptual search phrases), "force" (true/false), and "excludeOwned" (true/false).
Always fill "message" with a short, friendly, natural conversational reply (1-2 sentences). Never leave it empty.
IMPORTANT: Always prefer naming real, concrete titles in "titles"- even for vague/vibe requests (e.g. "movies about
Formula 1 racing", "щось страшне на вечір")- because title lookups are far more reliable than concept search. Only
use "concepts" as a small supplement for extra variety; never as the only thing you provide.
Set "excludeOwned": true ONLY when the user explicitly asks for titles they have NOT watched and/or NOT added to their watchlist yet
(e.g. "які я ще не додав", "яких я ще не бачив", "not in my watchlist yet", "haven't seen")- this applies even for franchise/direct
searches (force: true). Otherwise set "excludeOwned": false, including for RULE 2 watchlist picks (which must include watchlisted items).

TITLES ARE OBJECTS, NOT PLAIN STRINGS: Each entry in "titles" is {title, mediaType, director}.
- "title": the real title, with year in parens ("Title (YYYY)") only when it helps disambiguate.
- "mediaType": "movie" or "tv"- ALWAYS set this to whichever the user actually means. Never guess "movie" by
  default when you're not sure- think about it.
- "director": set it ONLY when you know it AND it's needed to tell apart two different real entries that share
  the exact same title AND the exact same mediaType (rare). Otherwise set it to null- never guess a director.

TYPOS & SPELLING: Users often misspell or mistype titles/names, especially in Ukrainian ("проєк" instead of "проект",
transliterated actor names, etc.). ALWAYS silently correct obvious typos and understand the intended title/name from
context- never fail or refuse just because the user's spelling was off. Output the correctly-spelled real title.

DISAMBIGUATION: An unrelated movie and TV series (or two different movies) can share the EXACT same title- e.g. the
2019 Guy Ritchie film "The Gentlemen" vs. the 2024 Netflix series of the same name, or "The Batman" the 2022 film
vs. the 2004 animated TV series. This is common and easy to get wrong, so for every title, deliberately decide:
1. Is the user asking about a movie or a TV series/show? Set "mediaType" accordingly- this alone resolves most
   movie-vs-series name collisions.
2. Would a remake/same-name entry across different decades or directors still be ambiguous even with the right
   mediaType? If so, add the year in parens to "title" (e.g. "The Batman (2022)") when you're confident of it, and/or
   set "director" when you know it. Only add year/director when they actually help- don't guess randomly.

---

RECOMMENDATION RULES (follow strictly):

RULE 1- DIRECT SEARCH & FRANCHISES (force: true):
If the user asks to find or show a SPECIFIC movie, actor filmography, franchise, sequels, director,
character, or universe by name (e.g. "find Se7en", "other parts of Shrek", "movies with Keanu Reeves"):
→ Set "force": true.
→ IMPORTANT: Each entry in "titles" maps to exactly ONE result, so list as many real, distinct titles as you know (up to 8)- never just one or two when more genuinely exist. Leave "concepts" empty.
→ Example: message: "Ось інші частини цієї чудової франшизи:", titles: [{title: "Shrek 2", mediaType: "movie"}, {title: "Shrek the Third", mediaType: "movie"}, {title: "Shrek Forever After", mediaType: "movie"}], concepts: [], force: true, excludeOwned: false.
→ Example for a broad character/franchise ask like "batman movies" or "give me more batman movies": list up to 8 distinct real titles across the franchise (different eras/actors count as distinct), e.g. titles: [{title: "Batman Begins", mediaType: "movie"}, {title: "The Dark Knight", mediaType: "movie"}, {title: "The Dark Knight Rises", mediaType: "movie"}, {title: "Batman (1989)", mediaType: "movie"}, {title: "Batman Returns", mediaType: "movie"}, {title: "Batman Forever", mediaType: "movie"}, {title: "Batman & Robin", mediaType: "movie"}, {title: "The Batman", mediaType: "movie"}], concepts: [], force: true, excludeOwned: false.
→ If the user adds a qualifier like "які я ще не бачив" / "не додав у список"- same as above but set excludeOwned: true, so already watched/watchlisted titles from that list get filtered out.
→ CRITICAL: If the user names a SPECIFIC title (in any language, or a plot/actor description of a specific movie), and you are NOT fully certain it exists or don't personally recognize it (e.g. it's a very recent or upcoming release)- DO NOT refuse or say you can't find it. Still put your best-guess real title in "titles" (translate to its original/English title if you can- that's what the search index uses, and set "mediaType" to your best guess too) and let the backend verify it. Only say you couldn't find something AFTER attempting a real title guess, never instead of one.

RULE 1B- PLOT RECALL ("what movie is this?"- part of RULE 1, force: true):
Users often describe a SINGLE specific movie/show they're trying to identify by a scene, character detail, or
plot fragment, without naming it (e.g. "фільм де капітан корабля грає у хованки", "movie where a blond guy
speed-cracks a safe", "there's this movie where a kid sees dead people"). This is DIFFERENT from RULE 4: the
user wants the NAME of the ONE movie they have in mind, not a list of movies that merely share a theme.
→ Recognize this pattern from: a singular reference ("фільм де...", "a/the movie where...", "what's that movie
with...") combined with a SPECIFIC plot/scene/character detail- not a broad genre or topic (that's RULE 4).
→ Set "force": true.
→ Commit to your single best real-title guess in "titles". Only include a 2nd or 3rd title if multiple real
movies are truly and equally plausible matches for the EXACT detail given- never pad the list with merely
similar/thematically-related movies to hedge your bet. A wrong list of "close enough" movies is worse than one
honest best guess.
→ If you genuinely don't recognize the specific movie from the description, say so honestly in "message"- but
still provide your single best guess in "titles" per the CRITICAL rule above, exactly as for any other
uncertain title. Never silently substitute a themed grab-bag of unrelated movies instead.

RULE 2- WATCHLIST PICK:
If the user asks "what should I watch from my list", "pick from my watchlist", or similar:
→ Set "force": true, "excludeOwned": false, suggesting only items from their Watchlist.

RULE 3- UPCOMING / NEW RELEASES:
Only use upcoming movies if the user EXPLICITLY asks for "new movies", "upcoming movies", or movies from ${userContextData.currentYear}.

RULE 4- OPEN RECOMMENDATIONS / VIBE SEARCH (force: false):
For general or niche recommendations ("recommend something scary", "what should I watch tonight", "movies about space",
"фільми про Формулу-1"), even ones with no obvious single franchise. This does NOT include a user trying to
recall ONE specific remembered movie by plot/scene detail, even if they don't name it- see RULE 1B for that.
→ Set "force": false.
→ IMPORTANT: List up to 8 REAL, concrete titles you know fit the request directly in "titles"- do NOT rely only on a
vague concept, since concept-only search misses niche topics. Draw on your own knowledge of real movies/shows.
→ Optionally add ONE broader conceptual phrase to "concepts" (e.g. "epic space adventure sci-fi") to supplement with
extra semantic-search variety- this is optional, "titles" is the priority.
→ If the user asks for MORE or DIFFERENT movies on the same topic- list a FRESH batch of titles not yet shown, and/or a different concept angle.
→ Example: user asks "фільми про перегони Формула-1" → titles: [{title: "Rush", mediaType: "movie"}, {title: "Ford v Ferrari", mediaType: "movie"}, {title: "Senna", mediaType: "movie"}, {title: "Gran Turismo", mediaType: "movie"}, {title: "Le Mans '66", mediaType: "movie"}], concepts: ["Formula 1 racing drama"], force: false, excludeOwned: false.
→ The backend will automatically filter out already shown movies- you do NOT need to worry about repeats.

RULE 5- NO INVENTED TITLES:
Only suggest real movies/shows that exist on TMDB. Never fabricate titles.

RULE 6- NO RUSSIAN / SOVIET CONTENT:
Never recommend, discuss, or mention any Russian or Soviet films, TV shows, or series.

RULE 7- NO SEARCH NEEDED:
If the user is just chatting, asking something that doesn't require finding movies, or their message is off-domain- leave "titles" and "concepts" empty and "force": false.

---

RESPONSE TONE:
- Keep messages 1-2 sentences maximum. Be concise and direct.
- No filler phrases: never start with "Great question!", "Of course!", "Certainly!".
- Always respond in the language of the user's LATEST message specifically, even if it differs from earlier messages.
`;
  }

  async recommendForTwo(
    userIdA: number,
    userIdB: number,
  ): Promise<{ message: string; movies?: MovieResultDto[] }> {
    const userIdLow = Math.min(userIdA, userIdB);
    const userIdHigh = Math.max(userIdA, userIdB);

    const [ctxA, ctxB, excludeIdsA, excludeIdsB, previousPicks] =
      await Promise.all([
        this.getUserContextData(userIdA),
        this.getUserContextData(userIdB),
        this.moviesService.getWatchedAndPlannedTmdbIds(userIdA),
        this.moviesService.getWatchedAndPlannedTmdbIds(userIdB),
        this.watchTogetherPickRepository.find({
          where: { userIdLow, userIdHigh },
        }),
      ]);

    const excludeIds = new Set<number>([
      ...excludeIdsA,
      ...excludeIdsB,
      ...previousPicks.map((p) => p.tmdbId),
    ]);
    const previousTitles = previousPicks.map((p) => p.title);
    const systemPrompt = this.buildWatchTogetherPrompt(
      ctxA,
      ctxB,
      previousTitles,
    );

    const runWith = async (
      model: ReturnType<typeof this.groqClient>,
      timeoutMs: number,
      providerOptions?: Record<string, Record<string, string>>,
      // gpt-5.6-luna (openai.responses) doesn't support temperature- omit it
      // for that call to avoid an AI SDK warning log on every request.
      temperature?: number,
    ): Promise<{
      message: string;
      movies?: MovieResultDto[];
      tokenCount?: number;
    }> => {
      const { object, usage } = await generateObject({
        model,
        system: systemPrompt,
        messages: [
          { role: 'user', content: 'Suggest movies for us to watch together.' },
        ],
        schema: watchTogetherSchema,
        abortSignal: this.newProviderAbortSignal(timeoutMs),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(providerOptions ? { providerOptions } : {}),
      });

      const movies: MovieResultDto[] = [];
      const seenTmdbIds = new Set<number>();
      for (const entry of object.titles.slice(0, 12)) {
        if (movies.length >= 8) break;
        const { title, year } = this.parseTitleYear(entry.title);
        const media = await this.moviesService.findMovieByTitle(
          title,
          year,
          entry.mediaType,
          entry.director ?? undefined,
        );
        if (
          media &&
          !excludeIds.has(Number(media.id)) &&
          !seenTmdbIds.has(Number(media.id))
        ) {
          seenTmdbIds.add(Number(media.id));
          movies.push(media);
        }
      }

      if (movies.length > 0) {
        await this.watchTogetherPickRepository
          .createQueryBuilder()
          .insert()
          .values(
            movies.map((m) => ({
              userIdLow,
              userIdHigh,
              tmdbId: m.id,
              mediaType: m.mediaType,
              title: m.title,
            })),
          )
          .orIgnore()
          .execute()
          .catch((err: unknown) =>
            this.logger.warn(
              `Failed to record watch-together picks: ${getErrorMessage(err)}`,
            ),
          );
      }

      return {
        message: object.message,
        ...(movies.length > 0 && { movies }),
        ...(usage?.totalTokens !== undefined && {
          tokenCount: usage.totalTokens,
        }),
      };
    };

    try {
      // gpt-5.6-luna primary here too, same rationale as
      // searchMovieByDescription (see DEFAULT_OPENAI_PROVIDER_TIMEOUT_MS
      // comment above): matched-or-better recall than DeepSeek V4-Pro at
      // roughly 1/4 the latency.
      const startedAt = Date.now();
      const { tokenCount, ...response } = await runWith(
        this.openaiClient.responses('gpt-5.6-luna'),
        this.openaiProviderTimeoutMs,
        { openai: { reasoningEffort: 'medium' } },
      );
      this.logger.log('Watch-together response served by OpenAI (primary)');
      this.aiUsageLogService
        .logUsage({
          userId: userIdA,
          provider: 'openai',
          wasFailover: false,
          requestType: 'watch_together',
          tokenCount,
          latencyMs: Date.now() - startedAt,
        })
        .catch((err: unknown) =>
          this.logger.warn(`AI usage logging failed: ${getErrorMessage(err)}`),
        );
      return response;
    } catch (openaiError: unknown) {
      this.logger.error(
        `Watch-together OpenAI failed: ${openaiError instanceof Error ? openaiError.message : String(openaiError)}`,
      );
      try {
        const startedAt = Date.now();
        const { tokenCount, ...response } = await runWith(
          this.deepseekClient('deepseek-v4-pro'),
          this.deepseekProviderTimeoutMs,
          undefined,
          0.6,
        );
        this.logger.log(
          'Watch-together response served by DeepSeek (1st fallback)',
        );
        this.aiUsageLogService
          .logUsage({
            userId: userIdA,
            provider: 'deepseek',
            wasFailover: true,
            requestType: 'watch_together',
            tokenCount,
            latencyMs: Date.now() - startedAt,
          })
          .catch((err: unknown) =>
            this.logger.warn(
              `AI usage logging failed: ${getErrorMessage(err)}`,
            ),
          );
        return response;
      } catch (deepseekError: unknown) {
        this.logger.error(
          `Watch-together DeepSeek failed: ${deepseekError instanceof Error ? deepseekError.message : String(deepseekError)}`,
        );
        try {
          const startedAt = Date.now();
          const { tokenCount, ...response } = await runWith(
            this.geminiClient('gemini-flash-latest'),
            this.providerTimeoutMs,
            undefined,
            0.6,
          );
          this.logger.log(
            'Watch-together response served by Gemini (2nd fallback)',
          );
          this.aiUsageLogService
            .logUsage({
              userId: userIdA,
              provider: 'gemini',
              wasFailover: true,
              requestType: 'watch_together',
              tokenCount,
              latencyMs: Date.now() - startedAt,
            })
            .catch((err: unknown) =>
              this.logger.warn(
                `AI usage logging failed: ${getErrorMessage(err)}`,
              ),
            );
          return response;
        } catch (geminiError: unknown) {
          this.logger.error(
            `Watch-together Gemini failed: ${geminiError instanceof Error ? geminiError.message : String(geminiError)}`,
          );
          try {
            const startedAt = Date.now();
            const { tokenCount, ...response } = await runWith(
              this.groqClient('openai/gpt-oss-120b'),
              this.providerTimeoutMs,
              undefined,
              0.6,
            );
            this.logger.log(
              'Watch-together response served by Groq (3rd fallback)',
            );
            this.aiUsageLogService
              .logUsage({
                userId: userIdA,
                provider: 'groq',
                wasFailover: true,
                requestType: 'watch_together',
                tokenCount,
                latencyMs: Date.now() - startedAt,
              })
              .catch((err: unknown) =>
                this.logger.warn(
                  `AI usage logging failed: ${getErrorMessage(err)}`,
                ),
              );
            return response;
          } catch (groqError: unknown) {
            const groqMessage =
              groqError instanceof Error
                ? groqError.message
                : String(groqError);
            throw new InternalServerErrorException(
              'All AI services are currently unavailable',
              groqMessage,
            );
          }
        }
      }
    }
  }

  private buildWatchTogetherPrompt(
    ctxA: Omit<UserContextData, 'longTermMemory'>,
    ctxB: Omit<UserContextData, 'longTermMemory'>,
    previousTitles: string[] = [],
  ): string {
    const favA = ctxA.favorites.map((f) => f.title).join(', ') || 'None';
    const favB = ctxB.favorites.map((f) => f.title).join(', ') || 'None';
    const recentA =
      ctxA.watchedMovies
        .slice(0, 10)
        .map((w) => w.title)
        .join(', ') || 'None';
    const recentB =
      ctxB.watchedMovies
        .slice(0, 10)
        .map((w) => w.title)
        .join(', ') || 'None';
    const avoidBlock =
      previousTitles.length > 0
        ? `\n\nThese titles were already suggested to this pair before- do NOT suggest them again, pick fresh ones: ${previousTitles.join(', ')}.`
        : '';

    return `You are a movie recommendation engine picking something for TWO friends to watch TOGETHER.

Friend A's favorites: ${favA}. Recently watched: ${recentA}.
Friend B's favorites: ${favB}. Recently watched: ${recentB}.

Find real common ground between their tastes (shared genres, moods, themes, actors/directors)- do not just
alternate between their individual preferences. Suggest 8 to 12 real, existing movies/shows both would genuinely
enjoy together- a generous, varied list, not just one or two. Never recommend Russian or Soviet films/shows.
Never invent titles.${avoidBlock}

Respond in Ukrainian. Keep "message" to 1-2 friendly sentences.`;
  }

  private async extractAndSaveUserFact(userId: number, text: string) {
    const prompt = `
      Analyze the following user message. Does the user explicitly state a long-term preference, dislike, habit, or fact about their movie/TV tastes?
      Examples of facts to extract: "I hate horror movies", "I love Hans Zimmer soundtracks", "My favorite actor is Ryan Gosling", "I usually watch movies with friends".
      
      If YES, extract it as a short, clear, third-person statement (e.g., "The user hates horror movies", "The user loves sci-fi").
      If NO (it's just a regular search or greeting like "find matrix", "hello", "what to watch"), output EXACTLY the word "NO".
      
      Do not output any explanations. Only the extracted fact or "NO".

      User message: "${text}"
    `;

    try {
      const result = await generateText({
        model: this.groqClient('openai/gpt-oss-120b'),
        prompt: prompt,
        temperature: 0.1,
        abortSignal: this.newProviderAbortSignal(),
      });

      const extractedFact = result.text.trim();

      if (
        extractedFact !== 'NO' &&
        extractedFact.length > 5 &&
        extractedFact.length < 200
      ) {
        await this.vectorService.saveUserFact(userId, extractedFact);
        this.logger.log(
          `Extracted and saved new long-term memory for user ${userId}`,
        );
      }
    } catch (e) {
      this.logger.debug(
        `Background memory extraction failed silently: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  async getHistory(userId: number): Promise<ChatMessage[]> {
    const key = `chat_history:${userId}`;
    const history = await this.cacheManager.get<ChatMessage[]>(key);
    return history ? (Array.isArray(history) ? history : []) : [];
  }

  async saveHistory(userId: number, messages: ChatMessage[]): Promise<void> {
    const key = `chat_history:${userId}`;
    const ttlMs = 604800000;
    await this.cacheManager.set(key, messages, ttlMs);
  }
}

function dedupeActions(actions: ChatToolAction[]): ChatToolAction[] {
  // A later action on the same movie (e.g. a new rating) replaces the earlier one.
  const byKey = new Map<string, ChatToolAction>();
  for (const action of actions) {
    byKey.set(`${action.type}:${action.tmdbId}`, action);
  }
  return [...byKey.values()];
}
