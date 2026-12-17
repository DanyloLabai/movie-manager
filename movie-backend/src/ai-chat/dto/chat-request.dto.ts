import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import type { MovieResultDto } from '../../movies/dto/movie-result.dto';

export const MAX_CHAT_MESSAGE_LENGTH = 4000;
// The web app sends the last VITE_MAX_HISTORY (default 20) messages.
export const MAX_CHAT_MESSAGES = 50;
// Cards shown across those messages (up to 8 per reply).
export const MAX_SHOWN_MOVIE_IDS = 500;
// The web app saves the whole conversation; the server keeps only the tail.
export const MAX_SAVED_HISTORY_MESSAGES = 500;
export const KEPT_HISTORY_MESSAGES = 200;

/**
 * Only "user" and "assistant" are accepted: a client-supplied "system" message
 * would let a request override the server's system prompt and its rules.
 */
export class ChatMessageDto {
  @IsIn(['user', 'assistant'])
  role!: 'user' | 'assistant';

  @IsString()
  @MaxLength(MAX_CHAT_MESSAGE_LENGTH)
  content!: string;

  /** Movie cards of a saved reply. Stored for display only, never sent to the model. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  movies?: MovieResultDto[];
}

export class ChatSearchDto {
  @IsArray()
  @ArrayMaxSize(MAX_CHAT_MESSAGES)
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  messages!: ChatMessageDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SHOWN_MOVIE_IDS)
  @IsInt({ each: true })
  shownMovieIds?: number[];
}

export class SaveChatHistoryDto {
  @IsArray()
  @ArrayMaxSize(MAX_SAVED_HISTORY_MESSAGES)
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  messages!: ChatMessageDto[];
}
