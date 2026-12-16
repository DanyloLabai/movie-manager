import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { MovieResultDto } from './movie-result.dto';

export class ResolveMovieDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  rawTitle!: string;

  @IsOptional()
  @IsInt()
  @Min(1870)
  @Max(2100)
  year?: number;

  /** Hostname of the page (the extension never sends the full URL); a full URL is also accepted. */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  pageUrl?: string;
}

export class ResolveMovieResponseDto {
  /** The cleaned title that was searched. */
  query!: string;
  best!: MovieResultDto | null;
  alternatives!: MovieResultDto[];
}
