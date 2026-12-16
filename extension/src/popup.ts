import { sendToBackground, type AuthState, type Result } from './shared/messages';
import type { AuthUser } from './shared/types';

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const loginView = $<HTMLFormElement>('login-view');
const accountView = $('account-view');
const loginError = $('login-error');
const loginButton = $<HTMLButtonElement>('login-button');

async function render(): Promise<void> {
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
