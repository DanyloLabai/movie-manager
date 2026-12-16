import { cleanRawTitle, normalizeForMatch } from './raw-title.util';

describe('cleanRawTitle', () => {
  it.each([
    [
      'Дюна (2021) дивитись онлайн — HDRezka',
      'hdrezka.ag',
      { title: 'Дюна', year: 2021 },
    ],
    [
      'Watch Dune (2021) Full Movie Online Free | 123movies',
      '123movies.to',
      { title: 'Dune', year: 2021 },
    ],
    [
      'Смотреть онлайн Интерстеллар (2014) в хорошем качестве HD 1080p',
      undefined,
      { title: 'Интерстеллар', year: 2014 },
    ],
    [
      'Фільм Дюна: Частина друга (2024) дивитися онлайн українською',
      undefined,
      { title: 'Дюна: Частина друга', year: 2024 },
    ],
    ['Oppenheimer - Netflix', 'www.netflix.com', { title: 'Oppenheimer' }],
    ['Netflix | Dune', 'netflix.com', { title: 'Dune' }],
    [
      'Oppenheimer [2023] - kinogo.biz',
      undefined,
      { title: 'Oppenheimer', year: 2023 },
    ],
  ])('cleans %p', (raw, hostname, expected) => {
    expect(cleanRawTitle(raw, hostname)).toEqual(expected);
  });

  it('keeps " - " inside a real title when the tail is not a site name', () => {
    expect(
      cleanRawTitle('Mission: Impossible - Dead Reckoning Part One'),
    ).toEqual({ title: 'Mission: Impossible - Dead Reckoning Part One' });
  });

  it('does not strip the word "movie" from titles that contain it', () => {
    expect(cleanRawTitle('The Lego Movie (2014)')).toEqual({
      title: 'The Lego Movie',
      year: 2014,
    });
  });

  it('returns an empty title when only junk is left', () => {
    expect(cleanRawTitle('Watch online HD 1080p').title).toBe('');
  });
});

describe('normalizeForMatch', () => {
  it('lowercases and drops punctuation', () => {
    expect(normalizeForMatch('Dune: Part Two!')).toBe('dune part two');
    expect(normalizeForMatch('Дюна')).toBe('дюна');
  });
});
