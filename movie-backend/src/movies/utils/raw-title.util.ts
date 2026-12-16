// Cleans page titles like "Дюна (2021) дивитись онлайн — HDRezka" into a
// searchable movie title ("Дюна") plus the year in parentheses (2021).

const JUNK_PATTERNS: RegExp[] = [
  /\bwatch\s+(?:full\s+)?(?:movie\s+)?online(?:\s+free)?\b/gi,
  /\b(?:online|watch)\s+(?:for\s+)?free\b/gi,
  /\bfree\s+online\b/gi,
  /\bfull\s+movie\b/gi,
  /\b(?:full\s+)?hd\b/gi,
  /\b(?:fhd|uhd|4k|hdr)\b/gi,
  /\b(?:480|720|1080|2160)p\b/gi,
  /\b(?:bdrip|webrip|web-?dl|hdrip|camrip|dvdrip|blu-?ray)\b/gi,
  /\bstreaming\b/gi,
  /\bonline\b/gi,
  /^\s*watch\s+/gi,
  // Cyrillic words: \b does not work with non-ASCII letters, so match on
  // whitespace/start/end boundaries instead.
  /(?:^|\s)(?:дивитис[ья]|смотреть|дивитися)(?=\s|$)/giu,
  /(?:^|\s)онлайн(?=\s|$)/giu,
  /(?:^|\s)(?:безкоштовно|бесплатно)(?=\s|$)/giu,
  /(?:^|\s)(?:українською|на\s+русском)(?=\s|$)/giu,
  // "в HD якості", "у хорошій якості", "в хорошем качестве" ("HD" is already
  // gone by now, which leaves "в якості").
  /(?:^|\s)[ву]\s+(?:(?:хорошій|високій|гарній|найкращій|хорошем|высоком)\s+)?(?:якості|качестве)(?=\s|$)/giu,
  /(?:^|\s)в\s+hd(?=\s|$)/giu,
  // Only a leading media word (e.g. "Мультфільм Дюна"), never inside a title.
  /^\s*(?:фільм|фильм|мультфільм|мультфильм|серіал|сериал|аніме|аниме)\s+/giu,
];

// " | ", " — " and " – " always separate the title from the rest; " - " only
// when the part after it looks like a site name (titles like
// "Mission: Impossible - Dead Reckoning" use it too).
const STRONG_SEPARATOR = /\s+[|—–]\s+|\s+::\s+/;
const DOMAIN_LIKE = /\b[a-z0-9-]+\.(?:[a-z]{2,}|рф|укр)\b/i;
const YEAR_IN_BRACKETS = /[([]\s*((?:19|20)\d{2})\s*[)\]]/;

export interface CleanedTitle {
  title: string;
  year?: number;
}

export function normalizeForMatch(title: string | null | undefined): string {
  return (title ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function siteLabel(hostname?: string): string | null {
  if (!hostname) return null;
  const parts = hostname
    .toLowerCase()
    .replace(/^www\./, '')
    .split('.');
  const label = parts.length > 1 ? parts[parts.length - 2] : parts[0];
  return label && label.length >= 3 ? label : null;
}

function removeJunk(text: string): string {
  let result = text;
  for (const pattern of JUNK_PATTERNS) result = result.replace(pattern, ' ');
  return result
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:|,.]+|[\s\-–—:|,.]+$/g, '')
    .trim();
}

function looksLikeSiteName(segment: string, label: string | null): boolean {
  if (DOMAIN_LIKE.test(segment)) return true;
  if (!label) return false;
  const compact = normalizeForMatch(segment).replace(/\s+/g, '');
  return (
    compact.length >= 3 && (compact.includes(label) || label.includes(compact))
  );
}

export function cleanRawTitle(raw: string, hostname?: string): CleanedTitle {
  const label = siteLabel(hostname);
  const yearMatch = raw.match(YEAR_IN_BRACKETS);
  const year = yearMatch ? Number(yearMatch[1]) : undefined;

  let segments = raw.split(STRONG_SEPARATOR);
  // Peel trailing " - SiteName" parts off the first segment.
  const dashParts = segments[0].split(/\s+-\s+/);
  while (
    dashParts.length > 1 &&
    looksLikeSiteName(dashParts[dashParts.length - 1], label)
  ) {
    dashParts.pop();
  }
  segments = [dashParts.join(' - '), ...segments.slice(1)];

  const candidates = segments
    .map((s) => removeJunk(s.replace(YEAR_IN_BRACKETS, ' ')))
    .filter((s) => s.length > 0 && !looksLikeSiteName(s, label));

  return { title: candidates[0] ?? '', ...(year !== undefined && { year }) };
}
