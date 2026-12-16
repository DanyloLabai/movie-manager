// Rating window opened from a "Remind me later" notification.
import { sendToBackground, type Result } from './shared/messages';
import { movieLabel, type Movie } from './shared/types';

const content = document.getElementById('content') as HTMLElement;
const tmdbId = Number(new URLSearchParams(location.search).get('tmdbId'));

function showText(text: string, closeAfterMs?: number): void {
  const p = document.createElement('p');
  p.textContent = text;
  content.replaceChildren(p);
  if (closeAfterMs) setTimeout(() => window.close(), closeAfterMs);
}

function renderMovie(movie: Movie): void {
  const header = document.createElement('div');
  header.className = 'movie';
  const img = document.createElement('img');
  img.alt = '';
  if (movie.posterUrl) img.src = movie.posterUrl;
  const text = document.createElement('div');
  const title = document.createElement('strong');
  title.textContent = movieLabel(movie);
  const question = document.createElement('p');
  question.className = 'muted';
  question.textContent = 'Did you finish it? Rate it 1–10:';
  text.append(title, question);
  header.append(img, text);

  const stars = document.createElement('div');
  stars.className = 'stars';
  const error = document.createElement('p');
  error.className = 'error';

  for (let rating = 1; rating <= 10; rating++) {
    const button = document.createElement('button');
    button.textContent = String(rating);
    button.onclick = async () => {
      stars.querySelectorAll('button').forEach((b) => (b.disabled = true));
      const result = await sendToBackground<Result<null>>({
        type: 'MARK_WATCHED',
        movie,
        rating,
      });
      if (result.ok) {
        showText(`Saved ★${rating}. Enjoy your next movie!`, 1500);
      } else {
        error.textContent = result.error;
        stars.querySelectorAll('button').forEach((b) => (b.disabled = false));
      }
    };
    stars.append(button);
  }

  const notWatched = document.createElement('button');
  notWatched.textContent = "Haven't finished it";
  notWatched.onclick = async () => {
    await sendToBackground({ type: 'CLEAR_REMINDER', tmdbId });
    window.close();
  };

  content.replaceChildren(header, stars, notWatched, error);
}

async function main(): Promise<void> {
  const reminder = await sendToBackground<Result<Movie | null>>({
    type: 'GET_REMINDER',
    tmdbId,
  });
  if (!reminder.ok) return showText(reminder.error);
  if (!reminder.data) return showText('Nothing to rate here anymore.', 2000);
  renderMovie(reminder.data);
}

void main();
