import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { App } from './app';
import { SpotifyAuthService } from './spotify-auth.service';

beforeEach(() => {
  sessionStorage.clear();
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
  vi.unstubAllGlobals();
});

it('shows only Connect when signed out', async () => {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  expect(fixture.nativeElement.textContent.trim()).toBe('Connect Spotify');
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
    'Pause',
    'Next',
  ]);
  const tiles = fixture.nativeElement.querySelectorAll('.track-square');
  tiles[1].click();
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
  fixture.nativeElement.querySelector('.logout').click();
  await expect(renewal).rejects.toThrow('Signed out');
  fixture.detectChanges();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(app.playlists()).toEqual([]);
  expect(sessionStorage.length).toBe(0);
  expect(fixture.nativeElement.textContent.trim()).toBe('Connect Spotify');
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
