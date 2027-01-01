import { Injectable, inject, signal } from '@angular/core';

import { ConnectionLog } from './connection-log';

@Injectable({ providedIn: 'root' })
export class SpotifyAuthService {
  private log = inject(ConnectionLog);
  private clientId = '75adfe1e725a4804817d98c2c340d5af';

  // Return to whichever address we used to open the app.
  // Works with both the Mac's local address and an HTTPS tunnel.
  private redirectUri = `${window.location.origin}/callback`;

  readonly connected = signal(!!sessionStorage.getItem('spotify-access-token'));
  readonly status = signal('');
  readonly scopes = signal(sessionStorage.getItem('spotify-scopes')?.split(' ') ?? []);
  private refreshing?: Promise<string>;

  // A new login goes through a full-page redirect and creates a new service.
  private loggedOut = false;

  logout() {
    this.log.record('Logout');
    this.loggedOut = true;
    this.scopes.set([]);
    this.connected.set(false);
    this.status.set('');
    for (const key of [
      'account',
      'scopes',
      'access-token',
      'expiry',
      'refresh',
      'state',
      'verifier',
      'selected-playlist',
      'recovery-view',
    ]) {
      sessionStorage.removeItem('spotify-' + key);
    }
  }

  private saveTokens(tokens: {
    scope?: string;
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  }) {
    // A renewal already in flight must not restore a signed-out session.
    if (this.loggedOut) throw new Error('Signed out');
    if (!tokens.access_token) throw new Error('No access token returned.');
    if (tokens.scope !== undefined) {
      sessionStorage.setItem('spotify-scopes', tokens.scope);
      this.scopes.set(tokens.scope.split(' '));
    }
    sessionStorage.setItem('spotify-access-token', tokens.access_token);
    sessionStorage.setItem('spotify-expiry', String(Date.now() + tokens.expires_in * 1000));
    // Spotify may omit the refresh token when the previous one remains valid.
    if (tokens.refresh_token) sessionStorage.setItem('spotify-refresh', tokens.refresh_token);
    this.connected.set(true);
    this.status.set('');
    return tokens.access_token;
  }

  private expired(): never {
    for (const key of ['spotify-access-token', 'spotify-expiry', 'spotify-refresh']) {
      sessionStorage.removeItem(key);
    }
    this.log.record('Session expired');
    this.connected.set(false);
    this.status.set('Session expired. Please reconnect.');
    throw new Error(this.status());
  }

  // Share renewals between the SDK, playlist requests and playback polling.
  async token(rejected?: string): Promise<string> {
    if (this.loggedOut) throw new Error('Signed out');
    if (this.refreshing) return this.refreshing;
    const current = sessionStorage.getItem('spotify-access-token');
    const expiry = Number(sessionStorage.getItem('spotify-expiry'));
    if (current && current !== rejected && (!expiry || expiry > Date.now() + 60000)) return current;

    const refresh = sessionStorage.getItem('spotify-refresh');
    if (!refresh) return this.expired();
    this.refreshing = this.renew(refresh);
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }

  // Bound both the token request and reading its body. While the phone sleeps,
  // timers can be suspended, so also check elapsed time on return.
  private async exchange(params: URLSearchParams, renewing = false) {
    const action = renewing ? 'Token refresh' : 'Login exchange';
    this.log.record(action + ' started');
    const controller = new AbortController();
    const deadline = Date.now() + 12000;
    const timeout = window.setTimeout(() => controller.abort(), 12000);
    const checkDeadline = () => {
      if (Date.now() >= deadline) controller.abort();
    };
    document.addEventListener('visibilitychange', checkDeadline);
    window.addEventListener('pageshow', checkDeadline);
    try {
      const response = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        body: params,
        signal: controller.signal,
      });
      this.log.record(action + ' HTTP ' + response.status);
      if (renewing && (response.status === 400 || response.status === 401)) return this.expired();
      if (!response.ok) throw new Error(`Token request failed (${response.status})`);
      return await response.json();
    } catch (error) {
      this.log.record(action + (controller.signal.aborted ? ' timed out' : ' failed'));
      if (controller.signal.aborted) throw new Error('Spotify sign-in timed out. Please retry.');
      throw error;
    } finally {
      window.clearTimeout(timeout);
      document.removeEventListener('visibilitychange', checkDeadline);
      window.removeEventListener('pageshow', checkDeadline);
    }
  }

  private async renew(refresh: string) {
    const tokens = await this.exchange(
      new URLSearchParams({
        client_id: this.clientId,
        grant_type: 'refresh_token',
        refresh_token: refresh,
      }),
      true,
    );
    return this.saveTokens(tokens);
  }

  async request(url: string, init: RequestInit = {}) {
    const send = async (token: string) => {
      if (this.loggedOut) throw new Error('Signed out');
      const headers = new Headers(init.headers);
      headers.set('Authorization', 'Bearer ' + token);
      const poll = url.endsWith('/me/player');
      try {
        const response = await fetch(url, {
          cache: 'no-store',
          signal: AbortSignal.timeout(20000),
          ...init,
          headers,
        });
        if (this.loggedOut) throw new Error('Signed out');
        if (!response.ok) {
          if (poll) this.log.poll('HTTP ' + response.status);
          else this.log.record('Spotify API HTTP ' + response.status);
        }
        return response;
      } catch (error) {
        const reason =
          error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network failure';
        if (poll) this.log.poll(reason);
        else this.log.record('Spotify API ' + reason);
        throw error;
      }
    };
    const token = await this.token();
    const response = await send(token);
    if (response.status !== 401) return response;
    // A positional delete or append must never be replayed automatically.
    if (init.method === 'POST' || init.method === 'DELETE') {
      if (!this.loggedOut && token === sessionStorage.getItem('spotify-access-token'))
        sessionStorage.setItem('spotify-expiry', '1');
      return response;
    }
    const retry = await send(await this.token(token));
    if (retry.status === 401) return this.expired();
    return retry;
  }

  private randomString(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((value) => value.toString(16).padStart(2, '0'))
      .join('');
  }

  async login(): Promise<void> {
    try {
      const verifier = this.randomString();
      const state = this.randomString();

      sessionStorage.setItem('spotify-verifier', verifier);
      sessionStorage.setItem('spotify-state', state);

      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));

      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

      const params = new URLSearchParams({
        client_id: this.clientId,
        response_type: 'code',
        // Ask Spotify to show consent even if the browser remembers an account.
        show_dialog: 'true',
        redirect_uri: this.redirectUri,
        code_challenge_method: 'S256',
        code_challenge: challenge,
        state,
        scope: [
          'playlist-modify-private',
          'playlist-modify-public',
          'playlist-read-private',
          'playlist-read-collaborative',
          'user-read-playback-state',
          'user-modify-playback-state',
          // Permissions for playing audio inside the browser.
          'streaming',
          'user-read-email',
          'user-read-private',
        ].join(' '),
      });

      window.location.assign(`https://accounts.spotify.com/authorize?${params}`);
    } catch (error) {
      this.status.set(`Login failed: ${String(error)}`);
    }
  }

  async handleCallback(): Promise<void> {
    if (window.location.pathname !== '/callback') return;

    this.status.set('Connecting…');

    try {
      const params = new URLSearchParams(window.location.search);
      const expectedState = sessionStorage.getItem('spotify-state');
      const verifier = sessionStorage.getItem('spotify-verifier');

      if (!expectedState || params.get('state') !== expectedState) {
        throw new Error('Login state did not match. Please reconnect.');
      }

      if (params.has('error')) {
        throw new Error(params.get('error')!);
      }

      const code = params.get('code');
      if (!code || !verifier) {
        throw new Error('Missing login details. Please reconnect.');
      }

      const tokens = await this.exchange(
        new URLSearchParams({
          client_id: this.clientId,
          grant_type: 'authorization_code',
          code,
          redirect_uri: this.redirectUri,
          code_verifier: verifier,
        }),
      );
      sessionStorage.removeItem('spotify-refresh');
      sessionStorage.removeItem('spotify-account');
      this.saveTokens({ ...tokens, scope: tokens.scope ?? '' });
    } catch (error) {
      this.status.set(`Connection failed: ${String(error)}`);
    } finally {
      sessionStorage.removeItem('spotify-verifier');
      sessionStorage.removeItem('spotify-state');
      window.history.replaceState({}, '', '/');
    }
  }
}
