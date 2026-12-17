import {
  IsIn,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
} from 'class-validator';

export class AddToWatchlistDto {
  @IsInt()
  @IsPositive()
  tmdbId!: number;

  @IsOptional()
  @IsIn(['movie', 'tv'])
  mediaType?: 'movie' | 'tv';

  // title, posterUrl and releaseDate are still accepted so the web app and
  // already-installed extension builds that send them keep working, but they
  // are ignored: the server takes them from TMDB.

  @IsOptional()
  @IsString()
  @MaxLength(500)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  posterUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  releaseDate?: string | null;
}
