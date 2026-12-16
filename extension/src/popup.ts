import { API_URL } from './api';
import { sendToBackground, type AuthState, type Result } from './shared/messages';
import type { AuthUser } from './shared/types';

// Chrome grants these at install; Firefox may leave them for the user to allow.
const REQUIRED_ORIGINS = ['<all_urls>', `${new URL(API_URL).origin}/*`];

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const loginView = $<HTMLFormElement>('login-view');
const accountView = $('account-view');
const loginError = $('login-error');
const loginButton = $<HTMLButtonElement>('login-button');

async function renderPermissions(): Promise<void> {
  const granted = await chrome.permissions.contains({ origins: REQUIRED_ORIGINS });
  $('permissions-view').classList.toggle('hidden', granted);
}

$('grant-button').addEventListener('click', async () => {
  // Must run directly in the click handler (user gesture).
  await chrome.permissions.request({ origins: REQUIRED_ORIGINS });
  await renderPermissions();
});

async function render(): Promise<void> {
  await renderPermissions();
  const state = await sendToBackground<Result<AuthState>>({ type: 'GET_AUTH_STATE' });
  const loggedIn = state.ok && state.data.loggedIn;
  loginView.classList.toggle('hidden', loggedIn);
  accountView.classList.toggle('hidden', !loggedIn);
  if (state.ok && state.data.user) {
    $('username').textContent = state.data.user.username;
    await renderSiteToggle();
  }
}

/** Per-site toggle for the active tab (activeTab grants its URL while the popup is open). */
async function renderSiteToggle(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let hostname = '';
  try {
    const url = new URL(tab?.url ?? '');
    if (url.protocol === 'http:' || url.protocol === 'https:') hostname = url.hostname;
  } catch {
    /* chrome:// pages etc. */
  }
  $('site-row').classList.toggle('hidden', !hostname);
  if (!hostname) return;

  $('site-hostname').textContent = hostname;
  const checkbox = $<HTMLInputElement>('site-disabled');
  const disabled = await sendToBackground<Result<boolean>>({
    type: 'GET_SITE_DISABLED',
    hostname,
  });
  checkbox.checked = disabled.ok && disabled.data;
  checkbox.onchange = async () => {
    await sendToBackground({
      type: 'SET_SITE_DISABLED',
      hostname,
      disabled: checkbox.checked,
    });
    $('site-note').classList.remove('hidden');
  };
}

loginView.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginButton.disabled = true;
  loginError.classList.add('hidden');
  const result = await sendToBackground<Result<AuthUser>>({
    type: 'LOGIN',
    email: $<HTMLInputElement>('email').value.trim(),
    password: $<HTMLInputElement>('password').value,
  });
  loginButton.disabled = false;
  if (!result.ok) {
    loginError.textContent = result.error;
    loginError.classList.remove('hidden');
    return;
  }
  $<HTMLInputElement>('password').value = '';
  await render();
});

$('logout-button').addEventListener('click', async () => {
  await sendToBackground({ type: 'LOGOUT' });
  await render();
});

void render();
