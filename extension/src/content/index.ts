// Runs in every frame. Iframes (where players usually live) only report long
// videos; the top frame also answers metadata requests and shows the overlay.
// Nothing here touches chrome.storage or the network- the background does.
import { FINISHED_PROGRESS_RATIO, MIN_MOVIE_DURATION_SECONDS } from '../config';
import {
  sendToBackground,
  type BackgroundToContent,
  type Result,
} from '../shared/messages';
import { collectPageMeta } from './metadata';
import { showOverlay } from './overlay';

const isTopFrame = window === window.top;

/**
 * Hostname of the site the user is on (for iframes: the top page's), or
 * undefined when an iframe can't know it- Firefox has no
 * location.ancestorOrigins. The background re-checks the site with the top
 * frame's metadata before anything is resolved, so that's safe.
 */
function topHostname(): string | undefined {
  if (isTopFrame) return location.hostname;
  const ancestors = location.ancestorOrigins;
  if (!ancestors?.length) return undefined;
  try {
    return new URL(ancestors[ancestors.length - 1]).hostname;
  } catch {
    return undefined;
  }
}

// The extension may have been reloaded under this (now orphaned) script.
const ignore = () => undefined;

// Diagnostics in the page's DevTools console; video facts only, no page data.
const log = (message: string) => console.info(`[LUMEN] ${message}`);

const tracked = new WeakSet<HTMLVideoElement>();
let detectedReported = false;
let finishedReported = false;

function trackVideo(video: HTMLVideoElement): void {
  if (tracked.has(video)) return;
  tracked.add(video);

  const check = () => {
    const duration = video.duration;
    // Infinity = live stream; short = trailer/ad.
    if (!Number.isFinite(duration) || duration < MIN_MOVIE_DURATION_SECONDS) {
      return;
    }
    if (!detectedReported) {
      detectedReported = true;
      sendToBackground({ type: 'VIDEO_DETECTED', duration }).catch(ignore);
    }
    if (
      !finishedReported &&
      (video.ended || video.currentTime / duration >= FINISHED_PROGRESS_RATIO)
    ) {
      finishedReported = true;
      sendToBackground({ type: 'VIDEO_FINISHED' }).catch(ignore);
    }
  };

  log(`watching a <video> on ${location.hostname}`);
  video.addEventListener('durationchange', () => {
    const minutes = Math.round(video.duration / 60);
    log(
      Number.isFinite(video.duration)
        ? `video duration ${minutes} min${video.duration < MIN_MOVIE_DURATION_SECONDS ? ' (too short, ignored)' : ''}`
        : 'video duration unknown/live (ignored)',
    );
  });

  // A new source (next movie in an SPA player) starts a new detection.
  video.addEventListener('loadstart', () => {
    detectedReported = false;
    finishedReported = false;
  });
  for (const event of ['loadedmetadata', 'durationchange', 'timeupdate', 'ended']) {
    video.addEventListener(event, check);
  }
  check();
}

function trackVideosIn(node: Node): void {
  if (node instanceof HTMLVideoElement) trackVideo(node);
  else if (node instanceof Element) {
    node.querySelectorAll('video').forEach(trackVideo);
  }
}

function watchForVideos(): void {
  trackVideosIn(document.documentElement);
  // Players often inject the <video> long after page load.
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      mutation.addedNodes.forEach(trackVideosIn);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
}

function listenToBackground(): void {
  chrome.runtime.onMessage.addListener(
    (message: BackgroundToContent, _sender, sendResponse) => {
      if (message.type === 'GET_PAGE_META') {
        sendResponse(collectPageMeta());
      } else if (message.type === 'SHOW_OVERLAY') {
        showOverlay(message.mode, message.movie, message.alternatives);
        sendResponse(true);
      }
    },
  );
}

async function main(): Promise<void> {
  const hostname = topHostname();
  let active: Result<boolean> | undefined;
  try {
    // Logged in and not disabled for this site (when the site is known)?
    active = await sendToBackground<Result<boolean>>({
      type: 'IS_ACTIVE',
      ...(hostname && { hostname }),
    });
  } catch {
    return; // extension reloaded/updated: this orphaned script stays idle
  }
  if (!active?.ok || !active.data) return;

  if (isTopFrame) listenToBackground();
  watchForVideos();
}

void main();
