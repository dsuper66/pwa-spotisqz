import { TestBed } from '@angular/core/testing';
import { describe, vi } from 'vitest';
import { App } from './app';
import { SpotifyAuthService } from './spotify-auth.service';

beforeEach(() => {
  sessionStorage.clear();
  localStorage.removeItem('spotisqz-connection-log');
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  sessionStorage.clear();
  localStorage.removeItem('spotisqz-connection-log');
  vi.unstubAllGlobals();
});

it('shows Connect when signed out', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  expect(fixture.nativeElement.querySelector('button').textContent.trim()).toBe('Connect Spotify');
});

it('keeps a request pink until the matching playlist and track are confirmed', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  app.auth.connected.set(true);
  app.browserDeviceId.set('browser');
  app.selectedPlaylist.set({ id: '1', uri: 'list', name: 'Playlist' });
  app.tracks.set([
    { name: 'A', uri: 'a' },
    { name: 'B', uri: 'b' },
  ]);
  app.applyPlayback('list', 'a');
  fixture.detectChanges();
  const controls = fixture.nativeElement.querySelectorAll(
    'nav button',
  ) as NodeListOf<HTMLButtonElement>;
  expect(Array.from(controls, (button) => button.ariaLabel)).toEqual([
    'Home',
    'Previous',
    'Play',
    'Next',
    'History',
    'Settings',
  ]);
  const tiles = fixture.nativeElement.querySelectorAll('.track-square');
  tiles[1].click();
  app.browserPlaying.set(true);
  app.applyPlayback('list', 'a');
  fixture.detectChanges();
  expect(tiles[0].classList.contains('playing')).toBe(true);
  expect(tiles[1].classList.contains('selected')).toBe(true);
  app.applyPlayback('other', 'b');
  expect(app.selectedIndex()).toBe(1);
  vi.spyOn(app.api, 'getPlaybackState').mockResolvedValue(null);
  const pending = app.refreshPlayback();
  app.applyPlayback('list', 'b');
  await pending;
  fixture.detectChanges();
  expect(app.selectedIndex()).toBeNull();
  expect(tiles[1].classList.contains('playing')).toBe(true);
  expect(tiles[1].classList.contains('selected')).toBe(false);
});

it('shares one refresh and keeps the previous refresh token when omitted', async () => {
  sessionStorage.setItem('spotify-refresh', 'refresh');
  const request = vi
    .fn()
    .mockResolvedValue(Response.json({ access_token: 'new', expires_in: 3600 }));
  vi.stubGlobal('fetch', request);
  const auth = TestBed.inject(SpotifyAuthService);
  expect(await Promise.all([auth.token(), auth.token()])).toEqual(['new', 'new']);
  expect(await auth.token()).toBe('new');
  expect(request).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem('spotify-refresh')).toBe('refresh');
});

it('requests a new login when a legacy token is rejected', async () => {
  sessionStorage.setItem('spotify-access-token', 'old');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
  const auth = TestBed.inject(SpotifyAuthService);
  await expect(auth.request('example')).rejects.toThrow('Session expired');
  expect(auth.connected()).toBe(false);
});

it('uses the browser queue and accepts confirmation from the SDK', async () => {
  const listeners = new Map<string, Function>();
  const activate = vi.fn();
  vi.stubGlobal('Spotify', {
    Player: class {
      addListener(name: string, listener: Function) {
        listeners.set(name, listener);
      }
      connect() {
        listeners.get('ready')!({ device_id: 'browser' });
        return Promise.resolve(true);
      }
      activateElement = activate;
      disconnect() {}
    },
  });
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  app.auth.connected.set(true);
  await app.enableBrowserPlayer();
  app.selectedPlaylist.set({ id: '1', uri: 'list', name: 'Playlist' });
  app.tracks.set([{ name: 'A', uri: 'a' }]);
  const request = vi
    .spyOn(app.auth, 'request')
    .mockResolvedValue(new Response(null, { status: 204 }));
  await app.playTrack(0);
  expect(activate).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toContain('device_id=browser');
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
    context_uri: 'list',
    offset: { uri: 'a' },
    position_ms: 0,
  });
  expect(app.selectedIndex()).toBe(0);
  listeners.get('player_state_changed')!({
    context: { uri: 'list' },
    track_window: { current_track: { uri: 'a' } },
  });
  expect(app.playingIndex()).toBe(0);
  expect(app.selectedIndex()).toBeNull();
  const updated = { id: '2', name: 'New playlist', uri: 'new' };
  const refresh = vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([updated]);
  fixture.detectChanges();
  fixture.nativeElement.querySelector('[aria-label="Home"]').click();
  expect(app.selectedPlaylist()).toBeNull();
  await fixture.whenStable();
  expect(refresh).toHaveBeenCalledOnce();
  expect(app.playlists()).toEqual([updated]);
  expect(app.browserDeviceId()).toBe('browser');

  listeners.get('not_ready')!();
  expect(app.browserDeviceId()).toBeNull();
  app.reconnect();
  expect(app.browserDeviceId()).toBe('browser');
});

it.each(['pending', 'connected'])(
  'recovers when connect is %s without a ready event',
  async (mode) => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;
    const disconnect = vi.fn();
    const connect = vi.fn(() =>
      mode === 'pending' ? new Promise(() => {}) : Promise.resolve(true),
    );
    vi.stubGlobal('Spotify', {
      Player: class {
        addListener() {}
        connect = connect;
        disconnect = disconnect;
      },
    });
    vi.useFakeTimers();
    try {
      app.auth.connected.set(true);
      await app.enableBrowserPlayer();
      await vi.advanceTimersByTimeAsync(15000);
      expect(app.browserPlayerLoading()).toBe(false);
      expect(app.browserPlayerStatus()).toContain('device ID');
      expect(disconnect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5000);
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      fixture.destroy();
      vi.useRealTimers();
    }
  },
);

it('releases the loading screen when the SDK never arrives', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  vi.stubGlobal('Spotify', undefined);
  vi.useFakeTimers();
  try {
    app.auth.connected.set(true);
    const startup = app.enableBrowserPlayer();
    await vi.advanceTimersByTimeAsync(15000);
    await startup;
    expect(app.browserPlayerLoading()).toBe(false);
    expect(app.browserPlayerStatus()).toContain('SDK download timed out');
  } finally {
    fixture.destroy();
    vi.useRealTimers();
  }
});

it('logs out from the playlist grid and ignores a late token renewal', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  const disconnect = vi.fn();
  vi.stubGlobal('Spotify', {
    Player: class {
      addListener() {}
      connect() {
        return Promise.resolve(true);
      }
      disconnect = disconnect;
    },
  });
  app.auth.connected.set(true);
  await app.enableBrowserPlayer();
  app.playlists.set([{ id: '1', name: 'Private playlist', uri: 'list' }]);
  sessionStorage.setItem('spotify-selected-playlist', '1');
  sessionStorage.setItem('spotify-refresh', 'refresh');
  sessionStorage.setItem('spotify-access-token', 'old');
  sessionStorage.setItem('spotify-expiry', '1');
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(Response.json({ access_token: 'late', expires_in: 3600 })),
  );
  const renewal = app.auth.token();
  fixture.detectChanges();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const logout = fixture.nativeElement.querySelector('.logout');
  logout.click();
  expect(app.auth.connected()).toBe(true);
  expect(disconnect).not.toHaveBeenCalled();
  expect(sessionStorage.getItem('spotify-refresh')).toBe('refresh');
  logout.click();
  expect(confirm).toHaveBeenCalledTimes(2);
  confirm.mockRestore();
  await expect(renewal).rejects.toThrow('Signed out');
  fixture.detectChanges();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(app.playlists()).toEqual([]);
  expect(sessionStorage.length).toBe(0);
  expect(fixture.nativeElement.querySelector('button').textContent.trim()).toBe('Connect Spotify');
});

it('numbers playable tracks and shows artist credits in the grid and summary', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  app.auth.connected.set(true);
  vi.spyOn(app.api, 'getPlaybackState').mockResolvedValue(null);
  vi.spyOn(app.auth, 'request').mockResolvedValue(
    Response.json({
      items: [
        { item: { is_playable: false } },
        { item: { name: 'Intro', uri: 'a' } },
        { item: { name: 'Let Down', uri: 'b', artists: [{ name: 'Radiohead' }] } },
      ],
      next: null,
    }),
  );
  await app.selectPlaylist({ id: '1', name: 'vocals', uri: 'list' });
  fixture.detectChanges();
  const labels = fixture.nativeElement.querySelectorAll('.track-label');
  expect(labels[0].textContent).toBe('Intro');
  expect(labels[1].textContent).toBe('Let Down : Radiohead');
  app.selectedIndex.set(1);
  expect(app.trackSummary()).toBe('vocals 2/2 : Let Down : Radiohead');
  app.applyPlayback('list', 'b');
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector('.track-summary').textContent.trim()).toBe(
    app.trackSummary(),
  );
  app.applyPlayback('list', 'a');
  expect(app.trackSummary()).toBe('vocals 1/2 : Intro');
});

it('records observed playback on Home and replays the selected suffix without creating playlists', async () => {
  const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const listeners = new Map<string, Function>();
  vi.stubGlobal('Spotify', {
    Player: class {
      addListener(name: string, listener: Function) {
        listeners.set(name, listener);
      }
      connect() {
        listeners.get('ready')!({ device_id: 'browser' });
        return Promise.resolve(true);
      }
      activateElement = vi.fn();
      disconnect() {}
    },
  });
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  app.auth.connected.set(true);
  const request = vi
    .spyOn(app.auth, 'request')
    .mockResolvedValueOnce(Response.json({ account_id: 'one', display_name: 'Sam' }))
    .mockResolvedValue(new Response(null, { status: 204 }));
  await app.openHistory();
  await app.enableBrowserPlayer();
  const history = app.history()!;
  app.playlists.set([{ id: 'source', name: 'Vocals', uri: 'spotify:playlist:source' }]);
  const track = (name: string) => ({
    uri: 'spotify:track:' + name,
    external_urls: { spotify: 'https://open.spotify.com/track/' + name + '?si=history' },
    name,
    artists: [{ name: 'Vocalist' }],
    album: { uri: 'spotify:album:album', name: 'Album', images: [{ url: 'cover' }] },
  });
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector('.track-summary').textContent.trim()).toBe(
    'user:Sam · playlists:1',
  );
  const poll = vi.spyOn(app.api, 'getPlaybackState');
  for (const name of ['A', 'B', 'C', 'B']) {
    poll.mockResolvedValue({
      is_playing: true,
      context: { uri: 'spotify:playlist:source' },
      item: track(name),
      progress_ms: 10000,
    });
    await app.refreshPlayback();
  }
  function checkControls() {
    fixture.detectChanges();
    const buttons = fixture.nativeElement.querySelectorAll(
      '.playback-controls button',
    ) as NodeListOf<HTMLButtonElement>;
    expect(Array.from(buttons, (b) => b.ariaLabel)).toEqual([
      'Home',
      'Previous',
      app.browserPlaying() ? 'Pause' : 'Play',
      'Next',
      'History',
      'Settings',
    ]);
    return buttons;
  }
  checkControls()[4].click();
  checkControls();
  expect(fixture.nativeElement.querySelector('.track-label').textContent).toContain('4 plays');
  const day = history.days()[0].day;
  const openingDay = app.selectDay(day);
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector('.track-loading').textContent).toContain(day);
  expect(fixture.nativeElement.querySelector('.day-square')).toBeNull();
  await openingDay;
  expect(app.tracks().map((t) => t.name)).toEqual(['A', 'B', 'C', 'B']);
  fixture.detectChanges();
  const times = fixture.nativeElement.querySelectorAll(
    '.history-track time',
  ) as NodeListOf<HTMLElement>;
  expect(Array.from(times, (t) => t.textContent)).toEqual(
    app.daily()!.map((entry) => new Date(entry.playedAt).toTimeString().slice(0, 5)),
  );
  await app.playTrack(1);
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector('app-spotify-attribution a').href).toBe(
    'https://open.spotify.com/track/B?si=history',
  );
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1][0]).toContain('/me/player/play?device_id=browser');
  expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({
    uris: ['spotify:track:B', 'spotify:track:C', 'spotify:track:B'],
    position_ms: 0,
  });
  expect((await history.read(day)).length).toBe(4);
  for (const [index, name] of ['B', 'C', 'B'].entries()) {
    listeners.get('player_state_changed')!({
      paused: false,
      position: 0,
      context: { uri: null },
      track_window: { current_track: track(name) },
    });
    poll.mockResolvedValue({
      is_playing: true,
      context: null,
      item: track(name),
      progress_ms: 100,
    });
    await app.refreshPlayback();
    expect(app.playingIndex()).toBe(index + 1);
  }
  expect(app.selectedIndex()).toBeNull();
  const plays = await history.read(day);
  expect(plays.length).toBe(7);
  expect(plays[6]).toMatchObject({
    id: 'B',
    sourceUri: 'spotify:playlist:source',
    sourceName: 'Vocals',
    artist: 'Vocalist',
    album: 'Album',
    artwork: 'cover',
  });
  expect(app.tracks().length).toBe(4);
  const refresh = vi.spyOn(app.api, 'getPlaylists').mockResolvedValue(app.playlists());
  checkControls()[4].click();
  expect(app.daily()).toBeNull();
  expect(app.historyView()).toBe(true);
  await app.selectDay(day);
  checkControls()[0].click();
  fixture.detectChanges();
  expect(refresh).toHaveBeenCalledOnce();
  expect(app.historyView()).toBe(false);
  expect(app.daily()).toBeNull();
  expect(fixture.nativeElement.querySelector('.track-label').textContent).toContain('Vocals');
  expect(app.browserDeviceId()).toBe('browser');
  const confirmLogout = vi.spyOn(window, 'confirm').mockReturnValue(true);
  app.logout();
  confirmLogout.mockRestore();
  expect(app.username()).toBe('');
  expect(app.history()).toBeNull();
});

it('follows the browser player and opens the current playlist from Home without starting a track', async () => {
  const listeners = new Map<string, Function>();
  const toggle = vi.fn();
  const state = {
    context: { uri: 'spotify:playlist:1' },
    paused: false,
    position: 1000,
    track_window: {
      current_track: { name: 'Let Down', uri: 'spotify:track:a', artists: [{ name: 'Radiohead' }] },
    },
  };
  vi.stubGlobal('Spotify', {
    Player: class {
      addListener(name: string, listener: Function) {
        listeners.set(name, listener);
      }
      connect() {
        listeners.get('ready')!({ device_id: 'browser' });
        return Promise.resolve(true);
      }
      activateElement = vi.fn();
      togglePlay = toggle;
      getCurrentState() {
        return Promise.resolve({ ...state, paused: true });
      }
      disconnect() {}
    },
  });
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  app.auth.connected.set(true);
  await app.enableBrowserPlayer();
  const playlist = { name: 'Vocals', id: '1', uri: state.context.uri };
  app.playlists.set([playlist]);
  listeners.get('player_state_changed')!(state);
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector('app-spotify-attribution a').href).toBe(
    'https://open.spotify.com/track/a',
  );
  const button = fixture.nativeElement.querySelector('[aria-label="Pause"]');
  expect(button).toBeTruthy();
  expect(fixture.nativeElement.querySelector('.playlist-link').textContent).toContain(
    'Vocals : Let Down : Radiohead',
  );
  button.click();
  await fixture.whenStable();
  expect(toggle).toHaveBeenCalledOnce();
  expect(button.ariaLabel).toBe('Play');
  vi.spyOn(app.api, 'getPlaybackState').mockResolvedValue({
    context: state.context,
    item: state.track_window.current_track,
    device: { id: 'other' },
    is_playing: true,
  });
  await app.refreshPlayback();
  expect(app.browserPlaying()).toBe(false);
  const load = vi
    .spyOn(app.api, 'getPlaylistTracks')
    .mockResolvedValue([state.track_window.current_track]);
  fixture.nativeElement.querySelector('.playlist-link').click();
  await fixture.whenStable();
  expect(load).toHaveBeenCalledWith('1');
  expect(app.selectedPlaylist()).toEqual(playlist);
  expect(app.playingIndex()).toBe(0);
  expect(toggle).toHaveBeenCalledOnce();

  listeners.get('player_state_changed')!(state);
  fixture.detectChanges();
  const play = vi.spyOn(app, 'playTrack').mockResolvedValue(undefined);
  const square = fixture.nativeElement.querySelector('.track-square.playing');
  square.click();
  await fixture.whenStable();
  expect(toggle).toHaveBeenCalledTimes(2);
  expect(app.browserPlaying()).toBe(false);
  expect(square.matches('.paused')).toBe(true);
  expect(square.matches('.playing')).toBe(false);
  expect(square.getAttribute('aria-busy')).toBe('false');
  expect(play).not.toHaveBeenCalled();
  square.click();
  expect(play).toHaveBeenCalledWith(0);
  listeners.get('player_state_changed')!(state);
  fixture.detectChanges();
  expect(square.matches('.playing')).toBe(true);
  expect(square.matches('.paused')).toBe(false);
});

it('replaces the playlist grid while loading, restores it on failure and respects Home', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  app.auth.connected.set(true);
  const playlist = { name: 'Vocals', id: '1', uri: 'spotify:playlist:1' };
  app.playlists.set([playlist]);
  const load = vi.spyOn(app.api, 'getPlaylistTracks').mockRejectedValueOnce(new Error('Offline'));
  vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([playlist]);
  const root = fixture.nativeElement;
  fixture.detectChanges();
  const select = vi.spyOn(app, 'selectPlaylist');
  root.querySelector('.track-square').click();
  fixture.detectChanges();
  expect(root.querySelector('.track-square')).toBeNull();
  expect(root.querySelector('.track-loading').textContent).toContain('Vocals');
  expect(root.querySelector('[aria-label="History"]').disabled).toBe(false);
  await select.mock.results[0].value;
  fixture.detectChanges();
  expect(root.textContent).toContain('Offline');
  expect(root.querySelector('.track-square')).toBeTruthy();
  load.mockResolvedValueOnce([]);
  const pending = app.selectPlaylist(playlist);
  root.querySelector('[aria-label="Home"]').click();
  await pending;
  fixture.detectChanges();
  expect(app.selectedPlaylist()).toBeNull();
  expect(root.querySelector('.track-loading')).toBeNull();
  expect(root.querySelector('.track-square')).toBeTruthy();
});

it('abandons an overdue token renewal on wake and lets the next attempt renew', async () => {
  sessionStorage.setItem('spotify-access-token', 'old');
  sessionStorage.setItem('spotify-expiry', '1');
  sessionStorage.setItem('spotify-refresh', 'refresh');
  const auth = TestBed.inject(SpotifyAuthService);
  const fetchToken = vi
    .fn()
    .mockImplementationOnce(
      (_url, init) =>
        new Promise((_, reject) =>
          init.signal.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    )
    .mockResolvedValueOnce(Response.json({ access_token: 'new', expires_in: 3600 }));
  vi.stubGlobal('fetch', fetchToken);
  vi.useFakeTimers();
  try {
    const renewal = auth.token();
    vi.setSystemTime(Date.now() + 60000);
    document.dispatchEvent(new Event('visibilitychange'));
    await expect(renewal).rejects.toThrow('timed out');
    expect(await auth.token()).toBe('new');
    expect(fetchToken).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('recovers on wake, leaves a healthy player alone and bounds repeated connection failures', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  const handlers = new Map<string, Function>();
  const connect = vi.fn(() => new Promise(() => {}));
  const disconnect = vi.fn();
  vi.stubGlobal('Spotify', {
    Player: class {
      addListener(name: string, fn: Function) {
        handlers.set(name, fn);
      }
      connect = connect;
      disconnect = disconnect;
    },
  });
  vi.spyOn(app.api, 'getPlaybackState').mockResolvedValue(null);
  vi.useFakeTimers();
  try {
    app.auth.connected.set(true);
    await app.enableBrowserPlayer();
    handlers.get('ready')!({ device_id: 'live' });
    window.dispatchEvent(new Event('pageshow'));
    expect(disconnect).not.toHaveBeenCalled();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    handlers.get('not_ready')!();
    await vi.advanceTimersByTimeAsync(30000);
    expect(connect).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(connect).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 60000);
    window.dispatchEvent(new Event('pageshow'));
    expect(connect).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60000);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(app.browserPlayerLoading()).toBe(false);
    expect(app.offerReload()).toBe(true);
    app.reconnect();
    handlers.get('ready')!({ device_id: 'new' });
    expect(app.browserDeviceId()).toBe('new');
    expect(app.offerReload()).toBe(false);
    visibility.mockRestore();
  } finally {
    fixture.destroy();
    vi.useRealTimers();
  }
});

it('preserves bounded diagnostics across reloads without copying token or API details', async () => {
  const { ConnectionLog } = await import('./connection-log');
  const log = TestBed.inject(ConnectionLog);
  for (let i = 0; i < log.limit + 10; i++) log.record('event ' + i);
  log.poll('browser device');
  log.poll('browser device');
  sessionStorage.setItem('spotify-access-token', 'secret-access');
  sessionStorage.setItem('spotify-refresh', 'secret-refresh');
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response('secret-body', { status: 401 }))
      .mockRejectedValueOnce(new Error('secret-error')),
  );
  await expect(
    TestBed.inject(SpotifyAuthService).request('https://example.org/secret-path'),
  ).rejects.toThrow();
  const restored = new ConnectionLog();
  expect(restored.lines()).toHaveLength(1000);
  expect(restored.display()).toContain('HTTP 401');
  expect(restored.display()).toContain('Token refresh failed');
  expect(restored.display().match(/browser device/g)).toHaveLength(1);
  expect(restored.display()).not.toContain('secret');
  restored.clear();
  expect(new ConnectionLog().lines()).toEqual([]);
});

it.each(['success', 'second 404', 'home', 'expired', 'inactive', 'restricted', 'missing'])(
  'handles a stale device after wake: %s',
  async (outcome) => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;
    const ready: Function[] = [];
    vi.stubGlobal('Spotify', {
      Player: class {
        addListener(name: string, cb: Function) {
          if (name === 'ready') ready.push(cb);
        }
        connect() {
          return Promise.resolve(true);
        }
        activateElement = vi.fn();
        disconnect() {}
      },
    });
    app.auth.connected.set(true);
    await app.enableBrowserPlayer();
    ready[0]({ device_id: 'old' });
    app.selectedPlaylist.set({ id: '1', name: 'Vocals', uri: 'spotify:playlist:1' });
    app.tracks.set([{ name: 'A', uri: 'spotify:track:a' }]);
    const request = vi
      .spyOn(app.auth, 'request')
      .mockResolvedValueOnce(
        Response.json(
          { error: { reason: 'NO_ACTIVE_DEVICE', message: 'private details' } },
          { status: 404 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          devices:
            outcome === 'missing'
              ? []
              : [
                  {
                    id: 'new',
                    is_active: outcome !== 'inactive',
                    is_restricted: outcome === 'restricted',
                  },
                ],
        }),
      );
    if (outcome === 'missing') {
      const reload = vi.spyOn(app, 'reloadApp').mockImplementation(() => {});
      for (let i = 0; i < 4; i++) request.mockResolvedValueOnce(Response.json({ devices: [] }));
      await app.playTrack(0);
      vi.useFakeTimers();
      try {
        const pending = ready[1]({ device_id: 'new' });
        await vi.advanceTimersByTimeAsync(7000);
        await pending;
        expect(request).toHaveBeenCalledTimes(6);
        expect(reload).toHaveBeenCalledOnce();
        expect(sessionStorage.getItem('spotify-recovery-view')).toContain('spotify:track:a');
      } finally {
        vi.useRealTimers();
      }
      return;
    }
    if (outcome === 'inactive') {
      request
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(Response.json({ devices: [{ id: 'new', is_active: true }] }));
    }
    request.mockResolvedValueOnce(
      new Response(null, { status: outcome === 'second 404' ? 404 : 204 }),
    );
    await app.playTrack(0);
    expect(ready).toHaveLength(2);
    if (outcome === 'home') {
      vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([]);
      app.showPlaylists();
    }
    if (outcome === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30000);
    await ready[1]({ device_id: 'new' });
    await fixture.whenStable();
    if (outcome === 'expired') vi.mocked(Date.now).mockRestore();
    if (outcome === 'home' || outcome === 'expired') {
      expect(request).toHaveBeenCalledTimes(1);
      return;
    }
    expect(request.mock.calls[1][0]).toMatch(/player\/devices$/);
    expect(app.log.display()).not.toContain('private details');
    if (outcome === 'restricted') {
      expect(request).toHaveBeenCalledTimes(2);
      expect(app.offerReload()).toBe(true);
      return;
    }
    if (outcome === 'inactive') {
      expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({
        device_ids: ['new'],
        play: false,
      });
      expect(request.mock.calls[3][0]).toMatch(/player\/devices$/);
    }
    expect(request).toHaveBeenCalledTimes(outcome === 'inactive' ? 5 : 3);
    expect(request.mock.calls.at(-1)?.[0]).toContain('device_id=new');
    expect(request.mock.calls.at(-1)?.[1]?.body).toBe(request.mock.calls[0][1]?.body);
    expect(ready).toHaveLength(2);
    if (outcome === 'second 404') expect(app.offerReload()).toBe(true);
  },
);

it.each(['playlist', 'day'])(
  'reloads once for a device 404 after wake and restores and requests the selected %s track once',
  async (view) => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;
    app.auth.connected.set(true);
    const playlist = { id: '1', name: 'Vocals', uri: 'spotify:playlist:1' };
    const entry = { id: 'a', name: 'A', uri: 'spotify:track:a', day: '2026-12-30', playedAt: 1 };
    const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.spyOn(app.api, 'getProfile').mockResolvedValue({ account: 'test', username: 'Test' });
    await app.openHistory();
    await app.history()!.observe({ track: entry, playing: true, position: 0 });
    vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([playlist]);
    vi.spyOn(app.api, 'getPlaylistTracks').mockResolvedValue([entry]);
    vi.spyOn(app.api, 'getPlaybackState').mockResolvedValue(null);
    vi.stubGlobal('Spotify', {
      Player: class {
        addListener(name: string, callback: Function) {
          if (name === 'ready') callback({ device_id: 'browser' });
        }
        connect() {
          return Promise.resolve(true);
        }
        activateElement = vi.fn();
        disconnect() {}
      },
    });
    await app.enableBrowserPlayer();
    if (view === 'day') {
      app.showHistory();
      await app.selectDay(entry.day);
    } else await app.selectPlaylist(playlist);
    const reload = vi.spyOn(app, 'reloadApp').mockImplementation(() => {});
    const request = vi
      .spyOn(app.auth, 'request')
      .mockImplementation(async () =>
        Response.json({ error: { reason: 'NO_ACTIVE_DEVICE' } }, { status: 404 }),
      );
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    expect(reload).not.toHaveBeenCalled();
    await app.playTrack(0);
    expect(reload).toHaveBeenCalledOnce();
    app.selectedPlaylist.set(null);
    app.daily.set(null);
    app.tracks.set([]);
    await app.restoreDisplay();
    expect(app.tracks()).toEqual([entry]);
    expect(!!app.daily()).toBe(view === 'day');
    expect(sessionStorage.getItem('spotify-recovery-view')).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]?.body).toEqual(request.mock.calls[0][1]?.body);
    expect(app.recoveredIndex()).toBe(0);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.resume-track').textContent).toContain('A');
    await app.playTrack(0);
    expect(reload).toHaveBeenCalledOnce();
  },
);

it.each(['ready late', 'late block', 'expired', 'removed', 'navigated'])(
  'guards recovery when the playlist loads first: %s',
  async (mode) => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;
    const listeners = new Map<string, Function>();
    vi.stubGlobal('Spotify', {
      Player: class {
        addListener(name: string, callback: Function) {
          listeners.set(name, callback);
        }
        activateElement = vi.fn();
        connect() {
          return Promise.resolve(true);
        }
        disconnect() {}
      },
    });
    const playlist = { id: '1', uri: 'spotify:playlist:1', name: 'Test' };
    const track = { name: 'Wanted', uri: 'spotify:track:a' };
    sessionStorage.setItem('spotify-selected-playlist', '1');
    sessionStorage.setItem(
      'spotify-recovery-view',
      JSON.stringify({
        playlist: '1',
        uri: track.uri,
        index: 0,
        expires: Date.now() + (mode === 'expired' ? -1 : 30000),
      }),
    );
    app.auth.connected.set(true);
    vi.spyOn(app, 'openHistory').mockResolvedValue();
    vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([playlist]);
    vi.spyOn(app.api, 'getPlaylistTracks').mockResolvedValue([
      { name: 'Other', uri: 'spotify:track:b' },
      ...(mode === 'removed' ? [] : [track]),
    ]);
    vi.spyOn(app.api, 'getPlaybackState').mockResolvedValue(null);
    const request = vi
      .spyOn(app.auth, 'request')
      .mockResolvedValue(new Response(null, { status: 204 }));
    await app.restoreDisplay();
    expect(request).not.toHaveBeenCalled();
    if (mode === 'navigated') app.showPlaylists();
    await listeners.get('ready')!({ device_id: 'new' });
    await listeners.get('ready')!({ device_id: 'new' });
    if (mode !== 'ready late' && mode !== 'late block') {
      expect(request).not.toHaveBeenCalled();
      return;
    }
    expect(request).toHaveBeenCalledOnce();
    expect(JSON.parse(String(request.mock.calls[0][1]?.body)).offset.uri).toBe(track.uri);
    expect(app.recoveredIndex()).toBe(1);
    const reportPlaying = () =>
      listeners.get('player_state_changed')!({
        paused: false,
        position: 0,
        context: playlist,
        track_window: { current_track: track },
      });
    if (mode === 'late block') {
      reportPlaying();
      expect(app.recoveredIndex()).toBeNull();
    }
    listeners.get('autoplay_failed')!();
    reportPlaying();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.resume-track').textContent).toContain('Wanted');
    expect(app.recoveredIndex()).toBe(1);
    expect(app.selectedIndex()).toBe(1);
    expect(app.browserPlaying()).toBe(false);
    expect(app.playingIndex()).toBeNull();
    await app.togglePlayback();
    expect(request).toHaveBeenCalledTimes(2);
    reportPlaying();
    expect(app.recoveredIndex()).toBeNull();
    expect(app.playingIndex()).toBe(1);
  },
);

it.each([
  'paused',
  'connecting',
  'brief',
  'playing',
  'lock screen resume',
  'failed poll',
  'offline until online',
  'still playing',
  'history list',
  'history day',
])('checks playback before a foreground reload: %s', async (mode) => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  app.auth.connected.set(true);
  app.browserDeviceId.set('browser');
  const playlist = { id: '1', name: 'Test', uri: 'spotify:playlist:1' };
  const entry = { id: 'a', uri: 'spotify:track:a', name: 'A', day: '2026-12-30', playedAt: 1 };
  const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.spyOn(app.api, 'getProfile').mockResolvedValue({ account: 'test', username: 'Test' });
  await app.openHistory();
  await app.history()!.observe({ track: entry, position: 0, playing: true });
  vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([playlist]);
  vi.spyOn(app.api, 'getPlaylistTracks').mockResolvedValue([entry]);
  vi.spyOn(app, 'enableBrowserPlayer').mockResolvedValue();
  const request = vi.spyOn(app.auth, 'request');
  const poll = vi.spyOn(app.api, 'getPlaybackState').mockResolvedValue(null);
  if (mode.startsWith('history')) {
    app.showHistory();
    if (mode === 'history day') await app.selectDay(entry.day);
  } else await app.selectPlaylist(playlist);
  await fixture.whenStable();
  app.playingIndex.set(mode === 'history list' ? null : 0);
  app.browserPlaying.set(mode === 'playing' || mode === 'still playing');
  if (mode === 'failed poll') poll.mockRejectedValueOnce(new Error('offline'));
  if (mode === 'lock screen resume' || mode === 'still playing')
    poll.mockResolvedValueOnce({
      is_playing: true,
      context: playlist,
      item: entry,
      device: { id: 'browser' },
    });
  const reload = vi.spyOn(app, 'reloadApp').mockImplementation(() => {});
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  try {
    if (mode === 'connecting') {
      app.browserDeviceId.set(null);
      app.browserPlayerLoading.set(true);
    }
    document.dispatchEvent(new Event('visibilitychange'));
    if (mode === 'connecting') {
      app.browserPlayerLoading.set(false);
      app.browserDeviceId.set('browser');
    }
    clock.mockReturnValue(mode === 'brief' ? 130000 : 131000);
    const offline =
      mode === 'offline until online'
        ? vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
        : undefined;
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pageshow'));
    await Promise.resolve();
    await Promise.resolve();
    if (offline) {
      offline.mockRestore();
      expect(reload).not.toHaveBeenCalled();
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    }
    if (['brief', 'lock screen resume', 'still playing'].includes(mode)) {
      expect(reload).not.toHaveBeenCalled();
      return;
    }
    expect(reload).toHaveBeenCalledOnce();
    app.tracks.set([]);
    app.selectedPlaylist.set(null);
    app.daily.set(null);
    app.playingIndex.set(null);
    app.historyView.set(false);
    await app.restoreDisplay();
    expect(app.historyView()).toBe(mode.startsWith('history'));
    expect(app.daily()?.[0].day).toBe(mode === 'history day' ? entry.day : undefined);
    expect(app.selectedIndex()).toBe(mode === 'history list' ? null : 0);
    expect(app.recoveredIndex()).toBeNull();
    expect(request).not.toHaveBeenCalled();
  } finally {
    visibility.mockRestore();
    clock.mockRestore();
  }
});

it('a suspended poll cannot block or overwrite the fresh wake check', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  app.auth.connected.set(true);
  app.browserDeviceId.set('browser');
  const reload = vi.spyOn(app, 'reloadApp').mockImplementation(() => {});
  let finishOld!: () => void;
  let finishWake!: () => void;
  const poll = vi
    .spyOn(app.api, 'getPlaybackState')
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = () =>
            resolve({ is_playing: true, context: null, item: null, device: { id: 'browser' } });
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWake = () => resolve(null);
        }),
    );
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  try {
    const old = app.refreshPlayback();
    window.dispatchEvent(new Event('pagehide'));
    clock.mockReturnValue(887000);
    window.dispatchEvent(new Event('pageshow'));
    expect(poll).toHaveBeenCalledTimes(2);
    finishOld();
    await old;
    expect(app.refreshingPlayback()).toBe(true);
    expect(app.browserPlaying()).toBe(false);
    finishWake();
    await fixture.whenStable();
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it.each(['playlist', 'history'])(
  'Play rebuilds the paused %s queue on a fresh player from Home',
  async (mode) => {
    const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const toggle = vi.fn();
    const activate = vi.fn();
    const listeners = new Map<string, Function>();
    let device = 0;
    vi.stubGlobal('Spotify', {
      Player: class {
        addListener(name: string, callback: Function) {
          listeners.set(name, callback);
        }
        connect() {
          listeners.get('ready')!({ device_id: 'device' + ++device });
          return Promise.resolve(true);
        }
        disconnect() {}
        activateElement = activate;
        togglePlay = toggle;
        getCurrentState = vi.fn().mockResolvedValue(null);
      },
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;
    app.auth.connected.set(true);
    vi.spyOn(app.api, 'getProfile').mockResolvedValue({ account: 'test', username: 'Test' });
    vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([]);
    vi.spyOn(app.api, 'getPlaybackState').mockResolvedValue(null);
    const request = vi
      .spyOn(app.auth, 'request')
      .mockResolvedValue(new Response(null, { status: 204 }));
    await app.openHistory();
    await app.enableBrowserPlayer();
    const entries = ['a', 'b', 'a', 'c'].map((id, i) => ({
      id,
      uri: 'spotify:track:' + id,
      name: id,
      day: '2026-12-30',
      playedAt: i,
    }));
    const context = mode === 'playlist' ? 'spotify:playlist:test' : null;
    if (!context) app.history()!.startQueue(entries, 2);
    const state = {
      context: { uri: context },
      track_window: { current_track: entries[2] },
      position: 32100,
    };
    listeners.get('player_state_changed')!({ ...state, paused: false });
    listeners.get('player_state_changed')!({ ...state, paused: true });
    await app.history()!.read(entries[0].day);
    const reload = vi.spyOn(app, 'reloadApp').mockImplementation(() => {});
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
    try {
      window.dispatchEvent(new Event('pagehide'));
      clock.mockReturnValue(400000);
      window.dispatchEvent(new Event('pageshow'));
      await fixture.whenStable();
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
    fixture.destroy();
    const next = TestBed.createComponent(App);
    await next.whenStable();
    const fresh = next.componentInstance;
    await fresh.restoreDisplay();
    await vi.waitFor(() => expect(fresh.history()).toBeTruthy());
    expect(request).not.toHaveBeenCalled();
    await fresh.togglePlayback();
    expect(toggle).not.toHaveBeenCalled();
    expect(activate).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toContain('device_id=device2');
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual(
      context
        ? { context_uri: context, offset: { uri: entries[2].uri }, position_ms: 32100 }
        : { uris: entries.slice(2).map((e) => e.uri), position_ms: 32100 },
    );
    await fresh.togglePlayback();
    expect(toggle).toHaveBeenCalledOnce();
  },
);

describe('single playlist move', () => {
  async function setup() {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    const pause = vi.fn().mockResolvedValue(undefined);
    const toggle = vi.fn();
    vi.stubGlobal('Spotify', {
      Player: class {
        ready!: Function;
        addListener(name: string, fn: Function) {
          if (name === 'ready') this.ready = fn;
        }
        connect() {
          this.ready({ device_id: 'browser' });
          return Promise.resolve(true);
        }
        activateElement = vi.fn();
        togglePlay = toggle;
        getCurrentState = async () => ({ paused: false });
        pause = pause;
        disconnect() {}
      },
    });
    app.auth.connected.set(true);
    app.auth.scopes.set(['playlist-modify-private']);
    await app.enableBrowserPlayer();
    const playlist = {
      id: 'one',
      uri: 'spotify:playlist:one',
      name: 'List',
      public: false,
      collaborative: true,
      snapshot_id: 'v1',
    };
    app.selectedPlaylist.set(playlist);
    const original = ['A', 'B', 'A', 'C'].map((name, i) => ({
      name,
      uri: 'spotify:track:' + name,
      position: [0, 2, 3, 4][i],
    }));
    app.tracks.set(original);
    app.browserPlaying.set(true);
    app.playingIndex.set(2);
    const versions = vi
      .spyOn(app.api, 'playlistSnapshot')
      .mockResolvedValueOnce('v1')
      .mockResolvedValue('v2');
    const move = vi.spyOn(app.api, 'moveTrack').mockResolvedValue('v2');
    const reload = vi.spyOn(app.api, 'getPlaylistTracks').mockResolvedValue(original);
    const request = vi
      .spyOn(app.auth, 'request')
      .mockResolvedValue(new Response(null, { status: 204 }));
    fixture.detectChanges();
    const dialog = root.querySelector<HTMLDialogElement>('.insert-dialog')!;
    // jsdom does not implement native modal methods.
    dialog.showModal = () => {
      dialog.open = true;
    };
    dialog.close = () => {
      dialog.open = false;
    };
    const edit = root.querySelector<HTMLDialogElement>('.edit-dialog')!;
    edit.showModal = () => {
      edit.open = true;
    };
    edit.close = () => {
      edit.open = false;
    };
    const tap = (i: number) => root.querySelectorAll<HTMLButtonElement>('.track-square')[i].click();
    return {
      app,
      fixture,
      root,
      pause,
      toggle,
      move,
      reload,
      request,
      versions,
      dialog,
      tap,
      original,
      playlist,
    };
  }

  it('freezes the selected occurrence while choosing, then pauses, writes, verifies and starts the new queue', async () => {
    const {
      app,
      fixture,
      root,
      pause,
      toggle,
      move,
      reload,
      request,
      versions,
      dialog,
      tap,
      original,
    } = await setup();
    const actual = [
      original[0],
      { ...original[2], position: 2 },
      { ...original[1], position: 3 },
      original[3],
    ];
    reload.mockResolvedValue(actual);
    root.querySelector<HTMLButtonElement>('.track-row button')!.click();
    fixture.detectChanges();
    root.querySelectorAll<HTMLButtonElement>('.edit-dialog button')[1].click();
    fixture.detectChanges();
    expect(root.querySelector('.track-summary')!.textContent).toContain('Tap destination');
    app.applyPlayback('spotify:playlist:one', 'spotify:track:C');
    tap(1);
    fixture.detectChanges();
    expect(dialog.open).toBe(true);
    expect(pause).not.toHaveBeenCalled();
    dialog.querySelector('button')!.click();
    await app.insertTrack(true);
    await fixture.whenStable();
    expect(move).toHaveBeenCalledExactlyOnceWith('one', 3, 2, 'v1');
    expect(pause).toHaveBeenCalledBefore(move);
    expect(move).toHaveBeenCalledBefore(reload);
    expect(versions).toHaveBeenCalledOnce();
    expect(app.playlistStatus()).toBe('');
    expect(dialog.open).toBe(false);
    expect(app.tracks()).toBe(actual);
    expect(app.browserPlaying()).toBe(false);
    app.applyPlayback('spotify:playlist:one', 'spotify:track:A');
    expect(app.selectedIndex()).toBe(1);
    expect(request).not.toHaveBeenCalled();
    await app.togglePlayback();
    expect(toggle).not.toHaveBeenCalled();
    expect(request.mock.calls[0][0]).toContain('/play?device_id=browser');
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
      context_uri: 'spotify:playlist:one',
      offset: { position: 2 },
      position_ms: 0,
    });
    app.applyPlayback('spotify:playlist:one', 'spotify:track:A');
    app.applyPlayback('spotify:playlist:one', 'spotify:track:A');
    expect(app.playingIndex()).toBe(1);
    app.applyPlayback('spotify:playlist:one', 'spotify:track:B');
    expect(app.playingIndex()).toBe(2);
  });

  it('moves forward after the last track and keeps the fresh start through Home and a failed Play', async () => {
    const { app, move, reload, original, request, toggle } = await setup();
    const actual = [
      original[0],
      original[1],
      { ...original[3], position: 3 },
      { ...original[2], position: 4 },
    ];
    reload.mockResolvedValue(actual);
    app.beginMove();
    app.tapTrack(3);
    await app.insertTrack(true);
    expect(move).toHaveBeenCalledExactlyOnceWith('one', 3, 5, 'v1');
    expect(app.selectedIndex()).toBe(3);
    vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([]);
    app.showPlaylists();
    request.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await app.togglePlayback();
    await app.togglePlayback();
    expect(toggle).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
    for (const [, init] of request.mock.calls)
      expect(JSON.parse(String(init?.body))).toEqual({
        context_uri: 'spotify:playlist:one',
        offset: { position: 4 },
        position_ms: 0,
      });
  });

  it('accepts the saved order when the first read still shows the old order', async () => {
    const { app, move, reload, original, playlist } = await setup();
    const actual = [
      original[0],
      original[1],
      { ...original[3], position: 3 },
      { ...original[2], position: 4 },
    ];
    reload.mockResolvedValueOnce(original).mockResolvedValueOnce(actual);
    app.beginMove();
    app.tapTrack(3);
    await app.insertTrack(true);
    expect(move).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledTimes(2);
    expect(app.playlistStatus()).toBe('');
    expect(app.tracks()).toBe(actual);
    expect(app.selectedIndex()).toBe(3);
    expect(playlist.snapshot_id).toBe('v2');
  });

  it('reconciles a lost save response without sending another move', async () => {
    const { app, move, reload, original } = await setup();
    const actual = [
      { ...original[2], position: 0 },
      { ...original[0], position: 1 },
      { ...original[1], position: 3 },
      original[3],
    ];
    move.mockRejectedValue(new Error('Lost response'));
    reload.mockResolvedValue(actual);
    app.beginMove();
    app.tapTrack(0);
    await app.insertTrack(false);
    expect(move).toHaveBeenCalledTimes(1);
    expect(app.tracks()).toBe(actual);
    expect(app.selectedIndex()).toBe(0);
    expect(app.playlistStatus()).toContain('Lost response');
  });

  it('cancels from the dialog or by tapping the source without changing playback', async () => {
    const { app, fixture, dialog, tap, pause, move, request } = await setup();
    app.beginMove();
    tap(2);
    expect(app.moveSource()).toBeNull();
    app.beginMove();
    tap(0);
    fixture.detectChanges();
    dialog.querySelectorAll('button')[2].click();
    expect(app.moveSource()).toBeNull();
    expect(dialog.open).toBe(false);
    expect(app.browserPlaying()).toBe(true);
    expect(pause).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('checks ownership against the Spotify user ID and offers consent for old sessions', async () => {
    const { app, fixture, playlist, root } = await setup();
    const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.spyOn(app.api, 'getProfile').mockResolvedValue({
      account: 'stable-id',
      userId: 'owner',
      username: 'Test',
    });
    await app.openHistory();
    app.selectedPlaylist.set({ ...playlist, collaborative: false, owner: { id: 'owner' } });
    app.auth.scopes.set([]);
    fixture.detectChanges();
    expect(app.canMove()).toBe(false);
    expect(root.querySelector('.track-row button')?.textContent).toContain('Edit');
    app.openEdit();
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.edit-dialog button:nth-last-of-type(2)')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.edit-dialog')?.textContent).toContain('Enable editing');
    app.closeEdit();
    app.auth.scopes.set(['playlist-modify-private']);
    expect(app.canMove()).toBe(true);
    app.showHistory();
    expect(app.canMove()).toBe(false);
  });

  it('requires edit rights and the matching scope', async () => {
    const { app, playlist } = await setup();
    expect(app.canMove()).toBe(true);
    app.selectedPlaylist.set({ ...playlist, collaborative: false, owner: { id: 'other' } });
    expect(app.canMove()).toBe(false);
    app.selectedPlaylist.set({ ...playlist, public: true });
    expect(app.canMove()).toBe(false);
    app.auth.scopes.set(['playlist-modify-public']);
    expect(app.canMove()).toBe(true);
  });

  it.each(['pause', 'write', 'verify', 'refresh', 'changed'])(
    'handles a %s failure without repeating the write',
    async (mode) => {
      const { app, move, reload, pause, versions, original } = await setup();
      if (mode === 'pause') pause.mockRejectedValue(new Error('pause'));
      if (mode === 'write') move.mockRejectedValue(new Error('write'));
      if (mode === 'refresh') reload.mockRejectedValue(new Error('offline'));
      if (mode === 'changed') {
        versions.mockReset().mockResolvedValue('other');
        reload.mockResolvedValue(original.slice(1));
      }
      app.beginMove();
      app.tapTrack(3);
      await app.insertTrack(true);
      expect(app.playlistStatus()).toBeTruthy();
      expect(app.savingMove()).toBe(false);
      expect(move).toHaveBeenCalledTimes(['pause', 'changed'].includes(mode) ? 0 : 1);
      expect(app.tracks()).toEqual(
        mode === 'refresh' ? [] : mode === 'changed' ? original.slice(1) : original,
      );
      if (mode === 'verify') expect(reload).toHaveBeenCalledTimes(2);
    },
  );
});

it('keeps attributed playlist and track links outside playback and move controls', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  const root: HTMLElement = fixture.nativeElement;
  app.auth.connected.set(true);
  app.browserDeviceId.set('browser');
  app.selectedPlaylist.set({
    id: 'abc',
    name: 'Vocals',
    uri: 'spotify:playlist:abc',
    external_urls: { spotify: 'https://open.spotify.com/playlist/abc?si=provided' },
  });
  app.tracks.set([
    { name: 'Earlier', uri: 'spotify:track:A' },
    {
      name: 'Selected',
      artist: 'Artist',
      uri: 'spotify:track:B',
      external_urls: { spotify: 'https://open.spotify.com/track/B?si=provided' },
    },
  ]);
  app.playingIndex.set(0);
  app.selectedIndex.set(1);
  fixture.detectChanges();
  const links = () =>
    Array.from(root.querySelectorAll<HTMLAnchorElement>('app-spotify-attribution a'));
  const bar = root.querySelector('app-spotify-attribution')!;
  expect(bar.querySelector('span')?.textContent).toBe('Open');
  expect(links().map((a) => a.textContent.trim())).toEqual(['Playlist', 'Track']);
  expect(links().map((a) => a.href)).toEqual([
    'https://open.spotify.com/playlist/abc?si=provided',
    'https://open.spotify.com/track/B?si=provided',
  ]);
  expect(links()[1].ariaLabel).toContain('Selected — Artist');
  expect(root.querySelector('img[alt="Spotify"]')?.getAttribute('width')).toBe('80');
  const tap = vi.spyOn(app, 'tapTrack');
  const play = vi.spyOn(app, 'playTrack');
  const edit = vi.spyOn(app, 'insertTrack');
  app.moveSource.set(1);
  fixture.detectChanges();
  for (const link of links()) {
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    expect(link.closest('button, .track-grid')).toBeNull();
    link.addEventListener('click', (e) => e.preventDefault());
    link.click();
  }
  expect(tap).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled();
  expect(app.destination()).toBeNull();
  app.cancelMove();
  app.selectedIndex.set(null);
  fixture.detectChanges();
  expect(links()[1].href).toBe('https://open.spotify.com/track/A');
  app.tracks.set([
    {
      name: 'Local',
      uri: 'spotify:local:artist:album:title:9',
      external_urls: { spotify: 'https://open.spotify.com.example.org/track/A' },
    },
  ]);
  fixture.detectChanges();
  expect(links()).toHaveLength(1);
});
