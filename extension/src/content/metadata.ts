import type { PageMeta } from '../shared/types';

const MAX_RAW_TITLE_LENGTH = 300; // backend limit
const TV_TYPES = new Set(['TVEpisode', 'TVSeries', 'TVSeason']);

interface JsonLdInfo {
  movieName?: string;
  year?: number;
  isTvContent: boolean;
}

/**
 * Title sources in priority order: JSON-LD schema.org Movie, og:title, h1,
 * document.title. Called only after a long video was detected.
 */
export function collectPageMeta(): PageMeta {
  const jsonLd = readJsonLd();
  const rawTitle =
    jsonLd.movieName ||
    metaContent('meta[property="og:title"]') ||
    document.querySelector('h1')?.textContent ||
    document.title;

  return {
    rawTitle: rawTitle.replace(/\s+/g, ' ').trim().slice(0, MAX_RAW_TITLE_LENGTH),
    ...(jsonLd.year !== undefined && { year: jsonLd.year }),
    hostname: location.hostname,
    isTvContent: jsonLd.isTvContent,
  };
}

function metaContent(selector: string): string | undefined {
  return (
    document.querySelector<HTMLMetaElement>(selector)?.content?.trim() ||
    undefined
  );
}

function readJsonLd(): JsonLdInfo {
  const nodes: Record<string, unknown>[] = [];
  document
    .querySelectorAll('script[type="application/ld+json"]')
    .forEach((script) => {
      try {
        collectNodes(JSON.parse(script.textContent ?? ''), nodes);
      } catch {
        /* sites ship broken JSON-LD all the time */
      }
    });

  let isTvContent = false;
  let movie: Record<string, unknown> | undefined;
  for (const node of nodes) {
    const types = typesOf(node);
    if (types.some((t) => TV_TYPES.has(t))) isTvContent = true;
    if (!movie && types.includes('Movie')) movie = node;
  }

  const name = typeof movie?.name === 'string' ? movie.name.trim() : undefined;
  return {
    isTvContent,
    ...(name && { movieName: name }),
    ...(movie && { year: yearOf(movie) }),
  };
}

function collectNodes(value: unknown, out: Record<string, unknown>[]): void {
  if (Array.isArray(value)) {
    value.forEach((v) => collectNodes(v, out));
  } else if (value && typeof value === 'object') {
    const node = value as Record<string, unknown>;
    out.push(node);
    if (node['@graph']) collectNodes(node['@graph'], out);
  }
}

function typesOf(node: Record<string, unknown>): string[] {
  const raw = node['@type'];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.replace(/^https?:\/\/schema\.org\//, ''));
}

function yearOf(movie: Record<string, unknown>): number | undefined {
  for (const key of ['datePublished', 'dateCreated', 'releaseDate']) {
    const value = movie[key];
    const match = typeof value === 'string' ? value.match(/\b(19|20)\d{2}\b/) : null;
    if (match) return Number(match[0]);
  }
  return undefined;
}
