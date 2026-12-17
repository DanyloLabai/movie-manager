// The overlay card, rendered in a closed Shadow DOM so site CSS can't reach
// it. Lives only in the top frame. All actions go through the background.
import { GOLD } from '../config';
import {
  sendToBackground,
  type OverlayMode,
  type Result,
} from '../shared/messages';
import { movieLabel, type Movie } from '../shared/types';

const HOST_ID = 'lumen-extension-overlay';
const AUTO_HIDE_MS = 2500;

const STYLES = `
  :host { all: initial; }
  .card {
    position: fixed; top: 16px; right: 16px;
    z-index: 2147483647; width: 380px; max-width: calc(100vw - 32px);
    box-sizing: border-box; padding: 14px; border-radius: 12px;
    background: #15120d; color: #f2ead9; border: 1px solid ${GOLD}66;
    box-shadow: 0 12px 32px rgba(0,0,0,.55);
    font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  .row { display: flex; gap: 12px; align-items: flex-start; }
  .poster { width: 56px; height: 84px; border-radius: 6px; object-fit: cover; background: #241f17; flex-shrink: 0; }
  .poster.small { width: 32px; height: 48px; }
  .body { flex: 1; min-width: 0; }
  .eyebrow { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: ${GOLD}; margin-bottom: 2px; }
  .title { font-weight: 700; font-size: 15px; margin: 0 0 10px; }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; }
  button {
    font: inherit; font-size: 12px; cursor: pointer; border-radius: 999px;
    padding: 6px 12px; border: 1px solid #f2ead933; background: transparent; color: #f2ead9;
  }
  button:hover { border-color: ${GOLD}; color: ${GOLD}; }
  button.primary { background: ${GOLD}; border-color: ${GOLD}; color: #15120d; font-weight: 700; }
  button.primary:hover { background: #ddb062; color: #15120d; }
  button:disabled { opacity: .5; cursor: default; }
  .close { position: absolute; top: 6px; right: 8px; border: none; padding: 2px 6px; font-size: 16px; color: #8f8574; }
  .alt { display: flex; gap: 10px; align-items: center; width: 100%; text-align: left; border-radius: 8px; padding: 6px; margin-bottom: 4px; }
  .stars { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin-bottom: 10px; }
  .stars button { padding: 8px 0; border-radius: 8px; font-size: 14px; font-weight: 600; }
  .muted { color: #8f8574; font-size: 12px; }
  .error { color: #e08a7a; font-size: 12px; margin-top: 8px; }
`;

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = Object.assign(document.createElement(tag), props);
  for (const child of children) {
    if (child) el.append(child); // strings are inserted as text, never HTML
  }
  return el;
}

let host: HTMLElement | null = null;
let root: ShadowRoot | null = null;
let hideTimer: number | undefined;

function mountPoint(): Element {
  // In fullscreen only the fullscreen element's subtree is visible; a <video>
  // or <iframe> can't host children, so fall back to the document then.
  const fs = document.fullscreenElement;
  return fs && !['VIDEO', 'IFRAME'].includes(fs.tagName)
    ? fs
    : document.documentElement;
}

function ensureRoot(): ShadowRoot {
  if (!host || !root) {
    host = document.createElement('div');
    host.id = HOST_ID;
    root = host.attachShadow({ mode: 'closed' });
    root.append(h('style', { textContent: STYLES }));
    document.addEventListener('fullscreenchange', () => {
      if (host?.isConnected) mountPoint().append(host);
    });
  }
  if (!host.isConnected || host.parentElement !== mountPoint()) {
    mountPoint().append(host);
  }
  return root;
}

function render(card: HTMLElement): void {
  window.clearTimeout(hideTimer);
  const shadow = ensureRoot();
  shadow.querySelector('.card')?.remove();
  card.prepend(h('button', { className: 'close', textContent: '×', onclick: hide }));
  shadow.append(card);
}

function hide(): void {
  window.clearTimeout(hideTimer);
  host?.remove();
}

function poster(movie: Movie, small = false): HTMLElement {
  const className = small ? 'poster small' : 'poster';
  const placeholder = () => h('div', { className });
  if (!movie.posterUrl) return placeholder();
  const img = h('img', { className, alt: '', src: movie.posterUrl });
  // Some sites' CSP blocks external images- show the empty frame instead.
  img.onerror = () => img.replaceWith(placeholder());
  return img;
}

function showMessage(movie: Movie, text: string): void {
  render(
    h(
      'div',
      { className: 'card' },
      h('div', { className: 'row' }, poster(movie), h('div', { className: 'body' }, h('div', { className: 'title' }, text))),
    ),
  );
  hideTimer = window.setTimeout(hide, AUTO_HIDE_MS);
}

/** Runs a background action with the card's buttons disabled; shows the error in the card on failure. */
async function runAction(
  card: HTMLElement,
  action: () => Promise<Result<unknown>>,
  onSuccess: () => void,
): Promise<void> {
  card.querySelectorAll('button').forEach((b) => (b.disabled = true));
  card.querySelector('.error')?.remove();
  let result: Result<unknown>;
  try {
    result = await action();
  } catch (err) {
    result = { ok: false, error: String(err) };
  }
  if (result.ok) {
    onSuccess();
    return;
  }
  card.querySelectorAll('button').forEach((b) => (b.disabled = false));
  card.append(
    h('div', {
      className: 'error',
      textContent:
        result.error.includes('log in') || result.error.includes('Not logged in')
          ? 'Please log in again via the LUMEN extension icon.'
          : `Something went wrong: ${result.error}`,
    }),
  );
}

function detectedCard(movie: Movie, alternatives: Movie[]): void {
  const card = h('div', { className: 'card' });
  card.append(
    h(
      'div',
      { className: 'row' },
      poster(movie),
      h(
        'div',
        { className: 'body' },
        h('div', { className: 'eyebrow', textContent: 'LUMEN' }),
        h('div', { className: 'title' }, "Looks like you're watching ", movieLabel(movie)),
        h(
          'div',
          { className: 'actions' },
          h('button', {
            className: 'primary',
            textContent: 'Mark as watched',
            onclick: () =>
              void runAction(
                card,
                () => sendToBackground({ type: 'MARK_WATCHED', movie }),
                () => rateCard(movie, true),
              ),
          }),
          h('button', {
            textContent: 'Remind me later',
            onclick: () =>
              void runAction(
                card,
                () => sendToBackground({ type: 'REMIND_LATER', movie }),
                () => showMessage(movie, "OK, I'll remind you later."),
              ),
          }),
          h('button', {
            textContent: 'Not this movie',
            onclick: () => alternativesCard(movie, alternatives),
          }),
        ),
      ),
    ),
  );
  render(card);
}

function alternativesCard(rejected: Movie, alternatives: Movie[]): void {
  const card = h('div', { className: 'card' });
  const pick = (movie: Movie) =>
    void runAction(
      card,
      () => sendToBackground({ type: 'SELECT_MOVIE', movie }),
      () => detectedCard(movie, alternatives.filter((m) => m.id !== movie.id).concat(rejected)),
    );

  card.append(
    h('div', { className: 'eyebrow', textContent: 'Which one is it?' }),
    ...alternatives.map((movie) =>
      h(
        'button',
        { className: 'alt', onclick: () => pick(movie) },
        poster(movie, true),
        movieLabel(movie),
      ),
    ),
    ...(alternatives.length === 0
      ? [h('p', { className: 'muted', textContent: 'No other matches found.' })]
      : []),
    h(
      'div',
      { className: 'actions' },
      h('button', {
        textContent: 'None of these',
        onclick: () =>
          void runAction(card, () => sendToBackground({ type: 'REJECT_MOVIE' }), hide),
      }),
    ),
  );
  render(card);
}

/**
 * Rating picker. `justMarked`: shown right after "Mark as watched", so only the
 * rating is saved; otherwise (end of the movie) it also adds + marks watched.
 */
function rateCard(movie: Movie, justMarked = false): void {
  const card = h('div', { className: 'card' });
  const stars = h('div', { className: 'stars' });
  for (let rating = 1; rating <= 10; rating++) {
    stars.append(
      h('button', {
        textContent: String(rating),
        title: `${rating}/10`,
        onclick: () =>
          void runAction(
            card,
            () =>
              sendToBackground(
                justMarked
                  ? { type: 'RATE_MOVIE', movie, rating }
                  : { type: 'MARK_WATCHED', movie, rating },
              ),
            () => showMessage(movie, `Saved ★${rating}`),
          ),
      }),
    );
  }
  card.append(
    h(
      'div',
      { className: 'row' },
      poster(movie),
      h(
        'div',
        { className: 'body' },
        h('div', {
          className: 'eyebrow',
          textContent: justMarked ? 'Marked as watched ✓' : 'Finished?',
        }),
        h('div', { className: 'title' }, 'Rate ', movieLabel(movie)),
        stars,
        h(
          'div',
          { className: 'actions' },
          h('button', { textContent: justMarked ? 'Skip' : 'Not now', onclick: hide }),
        ),
      ),
    ),
  );
  render(card);
}

export function showOverlay(mode: OverlayMode, movie: Movie, alternatives: Movie[]): void {
  if (mode === 'rate') rateCard(movie);
  else detectedCard(movie, alternatives);
}
