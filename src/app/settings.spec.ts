import { TestBed } from '@angular/core/testing';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { vi } from 'vitest';
import { App } from './app';
import { ListeningHistory } from './history';
import { version } from '../../package.json';

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.removeItem('spotisqz-connection-log');
});

const play = { id: 'A', uri: 'spotify:track:A', name: 'A', day: '2027-01-01', playedAt: 1 };
const event = { track: play, playing: true, position: 0 };

async function setup(connected = true) {
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  const root: HTMLElement = fixture.nativeElement;
  const disconnect = vi.fn();
  const pause = vi.fn();
  const listeners = new Map<string, Function>();
  vi.stubGlobal('Spotify', {
    Player: class {
      addListener(type: string, cb: Function) {
        listeners.set(type, cb);
      }
      connect() {
        listeners.get('ready')!({ device_id: 'browser' });
        return Promise.resolve(true);
      }
      disconnect = disconnect;
      pause = pause;
    },
  });
  if (connected) {
    app.auth.connected.set(true);
    vi.spyOn(app.api, 'getProfile').mockResolvedValue({
      account: 'one',
      username: 'Sam',
      userId: 'user',
    });
    await app.openHistory();
    await app.enableBrowserPlayer();
    await app.history()!.observe(event);
    sessionStorage.setItem('spotify-access-token', 'access');
    sessionStorage.setItem('spotify-refresh', 'refresh');
    sessionStorage.setItem('spotify-selected-playlist', 'list');
    sessionStorage.setItem('spotify-recovery-view', 'saved');
  }
  fixture.detectChanges();
  // jsdom does not implement dialog focus or the native modal methods.
  for (const dialog of root.querySelectorAll('dialog')) {
    dialog.showModal = () => {
      dialog.open = true;
    };
    dialog.close = () => {
      dialog.open = false;
    };
  }
  const panel = root.querySelector<HTMLDialogElement>('app-settings dialog')!;
  const click = (text: string) => {
    const button = Array.from(panel.querySelectorAll('button')).find(
      (b) => b.textContent.trim() === text,
    )!;
    button.click();
    fixture.detectChanges();
  };
  const open = () => {
    root.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!.click();
    fixture.detectChanges();
  };
  return { app, fixture, root, panel, click, open, disconnect, pause, listeners };
}

it('offers privacy and About before login and opens the existing log from Settings', async () => {
  const { root, panel, click, open } = await setup(false);
  expect(root.querySelector('header a[href="/privacy.html"]')).toBeTruthy();
  expect(root.querySelector('header')!.textContent).not.toContain('Log');
  open();
  expect(panel.querySelector('a[href="/privacy.html"]')).toBeTruthy();
  expect(panel.textContent).toContain('SpotiSqz · Version ' + version);
  expect(panel.textContent).not.toContain('Log out');
  click('Log');
  expect(root.querySelector<HTMLDialogElement>('.diagnostics')!.open).toBe(true);
});

it('keeps the same scrolled grid, selection, layout and player through Settings and Back', async () => {
  const { app, fixture, root, panel, click, open, disconnect, pause } = await setup();
  app.selectedPlaylist.set({ id: 'list', name: 'Playlist', uri: 'spotify:playlist:list' });
  app.tracks.set(Array(200).fill(play));
  app.gridSize.set({ width: 375, height: 500 });
  app.selectedIndex.set(120);
  app.browserPlaying.set(true);
  fixture.detectChanges();
  const grid = root.querySelector<HTMLElement>('.track-grid')!;
  grid.scrollTop = 350;
  const layout = grid.style.cssText;
  open();
  expect(panel.open).toBe(true);
  expect(panel.querySelector('a[href="/privacy.html"]')).toBeTruthy();
  expect(panel.querySelector('a[href="https://www.spotify.com/account/apps/"]')).toBeTruthy();
  click('Back');
  expect(panel.open).toBe(false);
  expect(root.querySelector('.track-grid')).toBe(grid);
  expect(grid.scrollTop).toBe(350);
  expect(grid.style.cssText).toBe(layout);
  expect(app.selectedIndex()).toBe(120);
  expect(app.browserPlaying()).toBe(true);
  expect(pause).not.toHaveBeenCalled();
  expect(disconnect).not.toHaveBeenCalled();
});

it('cancels deletion without changing data, then logs out while retaining history', async () => {
  const { app, open, panel, click, disconnect } = await setup();
  open();
  click('Disconnect and delete local data…');
  expect(panel.textContent).toContain('Spotify playlists');
  click('Cancel');
  expect(disconnect).not.toHaveBeenCalled();
  expect(sessionStorage.getItem('spotify-refresh')).toBe('refresh');
  expect(app.history()!.days()[0].count).toBe(1);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  click('Log out');
  expect(panel.open).toBe(false);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(sessionStorage.length).toBe(0);
  const reopened = await ListeningHistory.open('one');
  expect(await reopened.read(play.day)).toHaveLength(1);
  reopened.close();
});

it('deletes only this account and ignores outstanding writes, polls and SDK events', async () => {
  const { app, fixture, root, panel, click, open, disconnect, pause, listeners } = await setup();
  const other = await ListeningHistory.open('two');
  await other.observe(event);
  const request = vi.spyOn(app.auth, 'request');
  let finish!: () => void;
  vi.spyOn(app.api, 'getPlaybackState').mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({ device: { id: 'browser' }, item: play, context: null, is_playing: true });
      }),
  );
  const pendingPoll = app.refreshPlayback();
  const pendingWrite = app
    .history()!
    .observe({ ...event, track: { ...play, uri: 'spotify:track:B' } });
  open();
  click('Disconnect and delete local data…');
  click('Delete');
  expect(app.auth.connected()).toBe(false);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(pause).not.toHaveBeenCalled();
  finish();
  await Promise.all([pendingPoll, pendingWrite]);
  await vi.waitFor(() => expect(app.deleting()).toBe(false));
  listeners.get('player_state_changed')!({ paused: false, track_window: { current_track: play } });
  window.dispatchEvent(new Event('online'));
  await fixture.whenStable();
  fixture.detectChanges();
  expect(panel.open).toBe(false);
  expect(root.querySelector('.connect')).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
  expect(app.history()).toBeNull();
  expect(app.username()).toBe('');
  expect(app.browserDeviceId()).toBeNull();
  expect(sessionStorage.length).toBe(0);
  expect(localStorage.getItem('spotisqz-connection-log')).toBeNull();
  expect((await indexedDB.databases()).map((db) => db.name)).toEqual(['spotisqz-history-two']);
  expect(await other.read(play.day)).toHaveLength(1);
  other.close();
});

it('ignores late profile and playlist reads after deletion', async () => {
  const { app } = await setup();
  let finishProfile!: () => void;
  let finishPlaylist!: () => void;
  vi.mocked(app.api.getProfile).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishProfile = () => resolve({ account: 'one', username: 'Former user' });
      }),
  );
  vi.spyOn(app.api, 'getPlaylistTracks').mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishPlaylist = () => resolve([play]);
      }),
  );
  const profile = app.openHistory();
  const playlist = app.selectPlaylist({ id: 'late', uri: 'spotify:playlist:late', name: 'Late' });
  await app.deleteLocalData();
  finishProfile();
  finishPlaylist();
  await Promise.all([profile, playlist]);
  expect(app.username()).toBe('');
  expect(app.selectedPlaylist()).toBeNull();
  expect(app.tracks()).toEqual([]);
  expect(sessionStorage.length).toBe(0);
  expect(await indexedDB.databases()).toEqual([]);
});

it('does not delete another history when the account cannot be identified', async () => {
  const { app } = await setup(false);
  const other = await ListeningHistory.open('other');
  await other.observe(event);
  app.auth.connected.set(true);
  await app.deleteLocalData();
  expect(app.deletionMessage()).toContain('Cannot identify');
  expect(await other.read(play.day)).toHaveLength(1);
  other.close();
});

it.each([false, true])(
  'closes Privacy back to the original screen (connected: %s)',
  async (connected) => {
    const { root, open, panel, disconnect } = await setup(connected);
    if (connected) open();
    const origin = connected ? panel : root.querySelector('header')!;
    origin.querySelector<HTMLAnchorElement>('a[href="/privacy.html"]')!.click();
    const policy = root.querySelector<HTMLDialogElement>('dialog.policy')!;
    expect(policy.open).toBe(true);
    policy.querySelector('button')!.click();
    expect(policy.open).toBe(false);
    expect(panel.open).toBe(connected);
    expect(disconnect).not.toHaveBeenCalled();
  },
);

const list = {
  id: 'list',
  name: 'Old',
  uri: 'spotify:playlist:list',
  snapshot_id: 'old',
  collaborative: true,
};
const renamed = {
  ...list,
  name: 'Mix 10',
  collaborative: false,
  snapshot_id: 'new',
  items: { total: 4 },
};
const other = { id: 'other', name: 'Mix 2', uri: 'spotify:playlist:other' };
const page = (items: unknown[], next: string | null = null) => Response.json({ items, next });

it('refreshes every list page and only the open tracks, preserving the grid and player', async () => {
  const { app, fixture, root, panel, open, click, pause, disconnect } = await setup();
  app.playlists.set([list, { ...other, id: 'deleted' }]);
  app.selectedPlaylist.set(list);
  const b = { name: 'B', uri: 'spotify:track:B' };
  app.tracks.set([
    { ...play, position: 0, addedAt: 'first' },
    b,
    { ...play, position: 2, addedAt: 'second' },
  ]);
  app.selectedIndex.set(2);
  app.playingIndex.set(1);
  app.browserPlaying.set(true);
  app.gridSize.set({ width: 375, height: 500 });
  fixture.detectChanges();
  const grid = root.querySelector<HTMLElement>('.track-grid')!;
  const layout = grid.style.cssText;
  grid.scrollTop = 175;
  const request = vi
    .spyOn(app.auth, 'request')
    .mockResolvedValueOnce(page([renamed], 'more-lists'))
    .mockResolvedValueOnce(page([other]))
    .mockResolvedValueOnce(
      page([{ item: play, added_at: 'second' }, { item: null }], 'more-tracks'),
    )
    .mockResolvedValueOnce(
      page([{ item: { name: 'New', uri: 'spotify:track:new' } }, { item: b }]),
    );
  open();
  click('Refresh playlists');
  expect(panel.textContent).toContain('Refreshing playlists…');
  click('Refresh playlists');
  await vi.waitFor(() => expect(app.refreshingPlaylists()).toBe(false));
  fixture.detectChanges();
  expect(panel.open).toBe(true);
  expect(panel.textContent).toContain('Playlists refreshed.');
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    expect.stringContaining('/me/playlists?'),
    'more-lists',
    expect.stringContaining('/playlists/list/items?'),
    'more-tracks',
  ]);
  click('Back');
  expect(app.playlists()).toEqual([other, renamed]);
  expect(app.selectedPlaylist()).toEqual(renamed);
  expect(app.editable()).toBe(false);
  expect(app.tracks().map((t) => t.name)).toEqual(['A', 'New', 'B']);
  expect(app.tracks()[2].position).toBe(3);
  expect(app.selectedIndex()).toBe(0);
  expect(app.playingIndex()).toBe(2);
  expect(root.querySelector('.track-grid')).toBe(grid);
  expect(grid.scrollTop).toBe(175);
  expect(grid.style.cssText).toBe(layout);
  expect(app.browserPlaying()).toBe(true);
  expect(pause).not.toHaveBeenCalled();
  expect(disconnect).not.toHaveBeenCalled();
});

it.each(['missing', 'ambiguous', 'replaced'])(
  'clears a %s occurrence instead of selecting another track',
  async (reason) => {
    const { app } = await setup();
    app.selectedPlaylist.set(list);
    app.tracks.set(reason === 'ambiguous' ? [play, play] : [{ ...play, addedAt: 'first' }]);
    app.selectedIndex.set(0);
    vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([renamed]);
    vi.spyOn(app.api, 'getPlaylistTracks').mockResolvedValue(
      reason === 'missing' ? [] : [{ ...play, addedAt: 'second' }],
    );
    await app.refreshPlaylists();
    expect(app.selectedIndex()).toBeNull();
  },
);

it.each([0, 403, 404])(
  'returns to the overview when the playlist disappears (%s)',
  async (status) => {
    const { app, open, click, root } = await setup();
    app.selectedPlaylist.set(list);
    app.tracks.set([play]);
    vi.spyOn(app.api, 'getPlaylists').mockResolvedValue(status ? [other, renamed] : [other]);
    const read = vi
      .spyOn(app.auth, 'request')
      .mockResolvedValue(new Response(null, { status: status || 500 }));
    open();
    await app.refreshPlaylists();
    click('Back');
    expect(read).toHaveBeenCalledTimes(status ? 1 : 0);
    expect(app.selectedPlaylist()).toBeNull();
    expect(app.tracks()).toEqual([]);
    expect(sessionStorage.getItem('spotify-selected-playlist')).toBeNull();
    expect(root.textContent).toContain('no longer available');
    expect(app.playlists()[0]).toEqual(other);
  },
);

it.each([false, true])('keeps History unchanged (daily %s)', async (daily) => {
  const { app } = await setup();
  app.showHistory();
  const entries = await app.history()!.read(play.day);
  if (daily) {
    app.daily.set(entries);
    app.tracks.set(entries);
    app.selectedIndex.set(0);
  }
  vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([other]);
  const tracks = vi.spyOn(app.api, 'getPlaylistTracks');
  await app.refreshPlaylists();
  expect(app.historyView()).toBe(true);
  expect(app.daily()).toBe(daily ? entries : null);
  expect(app.selectedIndex()).toBe(daily ? 0 : null);
  expect(await app.history()!.read(play.day)).toEqual(entries);
  expect(tracks).not.toHaveBeenCalled();
});

it.each([false, true])(
  'retains complete data on later-page failure (tracks %s)',
  async (trackFailure) => {
    const { app } = await setup();
    app.playlists.set([list]);
    app.selectedPlaylist.set(list);
    app.tracks.set([play]);
    const request = vi.spyOn(app.auth, 'request');
    if (trackFailure) request.mockResolvedValueOnce(page([renamed]));
    request
      .mockResolvedValueOnce(page(trackFailure ? [{ item: play }] : [other], 'next'))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    await app.refreshPlaylists();
    expect(app.playlists()).toEqual(trackFailure ? [renamed] : [list]);
    expect(app.selectedPlaylist()?.snapshot_id).toBe('old');
    expect(app.tracks()).toEqual([play]);
    expect(app.refreshMessage()).toContain(
      trackFailure ? 'Keeping previous tracks' : 'Could not refresh playlists',
    );
  },
);

it('respects Retry-After without automatic retries', async () => {
  const { app } = await setup();
  const request = vi
    .spyOn(app.auth, 'request')
    .mockResolvedValue(new Response(null, { status: 429, headers: { 'Retry-After': '20' } }));
  await app.refreshPlaylists();
  await app.refreshPlaylists();
  expect(request).toHaveBeenCalledTimes(1);
  expect(app.refreshMessage()).toContain('20 seconds');
  expect(app.canRefreshPlaylists()).toBe(false);
});

it.each(['logout', 'delete', 'switch'])(
  'discards a late track refresh after %s',
  async (action) => {
    const { app } = await setup();
    app.selectedPlaylist.set(list);
    vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([renamed]);
    let finish!: () => void;
    vi.spyOn(app.api, 'getPlaylistTracks').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([play]);
        }),
    );
    const refresh = app.refreshPlaylists();
    await vi.waitFor(() => expect(finish).toBeDefined());
    if (action === 'logout') {
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      app.logout();
    }
    if (action === 'delete') await app.deleteLocalData();
    if (action === 'switch') sessionStorage.setItem('spotify-account', 'two');
    finish();
    await refresh;
    expect(app.tracks()).toEqual([]);
    expect(app.refreshMessage()).toBe('');
    expect(app.playlists()).toEqual([]);
  },
);

it('blocks refresh while disconnected or editing', async () => {
  const { app } = await setup(false);
  const get = vi.spyOn(app.api, 'getPlaylists');
  await app.refreshPlaylists();
  app.auth.connected.set(true);
  app.moveSource.set(0);
  await app.refreshPlaylists();
  app.moveSource.set(null);
  app.editBusy.set('Saving');
  await app.refreshPlaylists();
  expect(get).not.toHaveBeenCalled();
});

it('rejects truncated list and track responses even when Spotify returns HTTP 200', async () => {
  const { app } = await setup();
  app.playlists.set([list]);
  app.selectedPlaylist.set(list);
  app.tracks.set([play]);
  vi.spyOn(app.auth, 'request')
    .mockResolvedValueOnce(Response.json({ items: [other], total: 3, next: null }))
    .mockResolvedValueOnce(page([renamed]))
    .mockResolvedValueOnce(Response.json({ items: [], total: 4, next: null }));
  await app.refreshPlaylists();
  expect(app.playlists()).toEqual([list]);
  await app.refreshPlaylists();
  expect(app.playlists()).toEqual([renamed]);
  expect(app.tracks()).toEqual([play]);
  expect(app.refreshMessage()).toContain('incomplete track list');
});

it('remaps a pending post-edit Play without starting it', async () => {
  const { app, pause, disconnect } = await setup();
  app.selectedPlaylist.set(list);
  app.tracks.set([{ ...play, position: 0 }]);
  app.selectedIndex.set(0);
  app.freshStart.set({ context: list.uri, uri: play.uri, position: 0 });
  vi.spyOn(app.api, 'getPlaylists').mockResolvedValue([renamed]);
  vi.spyOn(app.api, 'getPlaylistTracks').mockResolvedValue([{ ...play, position: 2 }]);
  await app.refreshPlaylists();
  expect(app.freshStart()).toEqual({ context: list.uri, uri: play.uri, position: 2 });
  expect(app.selectedIndex()).toBe(0);
  expect(pause).not.toHaveBeenCalled();
  expect(disconnect).not.toHaveBeenCalled();
});

it('shows usable playlists on startup and logs page counts without names or IDs', async () => {
  const { app } = await setup();
  const entry = { ...list, id: 'secret-id', name: 'secret-name' };
  vi.spyOn(app.auth, 'request')
    .mockResolvedValueOnce(
      Response.json({ offset: 0, total: 4, items: [entry, other], next: 'secret-url' }),
    )
    .mockResolvedValueOnce(
      Response.json({ offset: 2, total: 4, items: [entry, null], next: null }),
    );
  await app.loadPlaylists();
  expect(app.playlists()).toEqual([other, entry]);
  expect(app.playlistFailed()).toBe(false);
  expect(app.playlistStatus()).toContain('Repeated IDs: 1');
  expect(app.log.display()).toContain('offset 2');
  expect(app.log.display()).toContain('Missing entries: 1');
  expect(app.log.display()).not.toContain('secret-');
});

it('explains a total mismatch without blocking startup or replacing existing playlists', async () => {
  const { app } = await setup();
  vi.spyOn(app.auth, 'request')
    .mockResolvedValueOnce(Response.json({ items: [list], total: 2, next: null }))
    .mockResolvedValueOnce(Response.json({ items: [other], total: 2, next: null }));
  await app.loadPlaylists();
  expect(app.playlists()).toEqual([list]);
  expect(app.playlistStatus()).toContain('reported 2, returned 1');
  await app.refreshPlaylists();
  expect(app.playlists()).toEqual([list]);
  expect(app.refreshMessage()).toContain('Keeping the previous list');
});

it('accepts 50 + 18 entries with one repeated playlist ID on startup and refresh', async () => {
  const { app } = await setup();
  const rows = Array.from({ length: 67 }, (_, i) => ({
    id: String(i),
    name: 'Mix ' + i,
    uri: 'spotify:playlist:' + i,
  }));
  const request = vi
    .spyOn(app.auth, 'request')
    .mockImplementation(async (url) =>
      Response.json(
        url === 'next'
          ? { items: rows.slice(49), offset: 50, total: 68, next: null }
          : { items: rows.slice(0, 50), offset: 0, total: 68, next: 'next' },
      ),
    );
  await app.loadPlaylists();
  expect(app.playlistStatus()).toBe('');
  expect(app.playlists()).toHaveLength(67);
  expect(request).toHaveBeenCalledTimes(2);
  request.mockClear();
  rows[0].name = 'Changed';
  await app.refreshPlaylists();
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    expect.stringContaining('limit=50'),
    'next',
  ]);
  expect(app.playlists()).toEqual(rows);
  expect(app.refreshMessage()).toBe('Playlists refreshed.');
  expect(app.log.display()).toContain('Repeated IDs: 1');
});

it('marks empty and other-owned playlists independently and keeps empty tiles usable', async () => {
  const { app, root, fixture } = await setup();
  const mine = { ...list, items: { total: 0 }, owner: { id: 'user' } };
  const shared = { ...other, tracks: { total: 0 }, collaborative: true, owner: { id: 'another' } };
  app.playlists.set([
    mine,
    shared,
    { ...renamed, id: 'third', owner: { id: 'another' } },
    { ...other, id: 'unknown' },
  ]);
  fixture.detectChanges();
  const tiles = root.querySelectorAll<HTMLButtonElement>('.track-grid .track-square');
  expect(tiles).toHaveLength(4);
  expect(tiles[0].matches('.empty-playlist:not(.other-owner)')).toBe(true);
  expect(tiles[1].matches('.empty-playlist.other-owner')).toBe(true);
  expect(tiles[1].ariaLabel).toContain('empty playlist, owned by someone else');
  expect(tiles[2].matches('.other-owner:not(.empty-playlist)')).toBe(true);
  expect(tiles[3].matches('.empty-playlist,.other-owner')).toBe(false);
  app.auth.scopes.set(['playlist-modify-private', 'playlist-modify-public']);
  expect(app.destinations()).toContain(shared);
  vi.spyOn(app.api, 'getPlaylistTracks').mockResolvedValue([]);
  vi.spyOn(app, 'refreshPlayback').mockResolvedValue();
  tiles[0].click();
  await fixture.whenStable();
  expect(app.selectedPlaylist()).toEqual(mine);
  expect(app.playlistStatus()).toBe('This playlist is empty.');
  await app.selectPlaylist(renamed);
  expect(app.playlistStatus()).toBe('No playable tracks.');
});

it('opens Edit directly on an empty owned playlist, renames it and confirms library removal', async () => {
  const { app, root, fixture, pause, disconnect } = await setup();
  const mine = { ...list, items: { total: 0 }, owner: { id: 'user' }, public: false };
  app.auth.scopes.set(['playlist-modify-private', 'playlist-modify-public']);
  app.playlists.set([other, mine]);
  app.selectedPlaylist.set(mine);
  const request = vi
    .spyOn(app.auth, 'request')
    .mockImplementation(async () => new Response(null, { status: 200 }));
  fixture.detectChanges();
  const dialog = root.querySelector<HTMLDialogElement>('.edit-dialog')!;
  const click = (text: string) => {
    Array.from(dialog.querySelectorAll('button'))
      .find((b) => b.textContent.trim() === text)!
      .click();
    fixture.detectChanges();
  };
  root.querySelector<HTMLButtonElement>('.track-row button')!.click();
  fixture.detectChanges();
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain('Owner · You');
  expect(dialog.textContent).toContain('0 tracks · Private');
  click('Rename…');
  const input = dialog.querySelector('input')!;
  input.value = '  ';
  input.dispatchEvent(new Event('input'));
  fixture.detectChanges();
  expect(dialog.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
  input.value = '  A new name ';
  input.dispatchEvent(new Event('input'));
  fixture.detectChanges();
  click('Save');
  await vi.waitFor(() => expect(app.editBusy()).toBe(''));
  fixture.detectChanges();
  expect(request).toHaveBeenCalledWith(
    'https://api.spotify.com/v1/playlists/list',
    expect.objectContaining({ method: 'PUT', body: JSON.stringify({ name: 'A new name' }) }),
  );
  expect(app.playlists()[0].name).toBe('A new name');
  expect(app.selectedPlaylist()?.name).toBe('A new name');
  click('Delete this playlist');
  expect(dialog.textContent).toContain(
    'Delete this playlist. You will no longer have access to this track list.',
  );
  expect(dialog.textContent).toContain('A new name');
  click('Cancel');
  expect(request).toHaveBeenCalledTimes(1);
  click('Delete this playlist');
  click('Delete');
  await vi.waitFor(() => expect(app.editBusy()).toBe(''));
  fixture.detectChanges();
  expect(request).toHaveBeenLastCalledWith(
    'https://api.spotify.com/v1/me/library?uris=spotify%3Aplaylist%3Alist',
    { method: 'DELETE' },
  );
  expect(app.selectedPlaylist()).toBeNull();
  expect(app.playlists()).toEqual([other]);
  expect(dialog.open).toBe(false);
  expect(pause).not.toHaveBeenCalled();
  expect(disconnect).not.toHaveBeenCalled();
});

it('shows the owner, protects collaborative names and keeps selection after an unfollow failure', async () => {
  const { app, root, fixture } = await setup();
  const shared = { ...list, owner: { id: 'someone', display_name: 'Sam Jones' }, public: true };
  app.auth.scopes.set(['playlist-modify-public']);
  app.playlists.set([shared]);
  app.selectedPlaylist.set(shared);
  app.tracks.set([play]);
  app.selectedIndex.set(0);
  const request = vi
    .spyOn(app.auth, 'request')
    .mockResolvedValue(new Response(null, { status: 403 }));
  fixture.detectChanges();
  app.openEdit();
  fixture.detectChanges();
  const dialog = root.querySelector<HTMLDialogElement>('.edit-dialog')!;
  const click = (text: string) => {
    Array.from(dialog.querySelectorAll('button'))
      .find((b) => b.textContent.trim() === text)!
      .click();
    fixture.detectChanges();
  };
  click('Edit playlist…');
  expect(dialog.textContent).toContain('Sam Jones');
  expect(dialog.textContent).not.toContain('Rename');
  click('Unfollow this playlist');
  expect(dialog.textContent).toContain('Unfollow this playlist. You can always follow it again.');
  await Promise.all([app.savePlaylistChange(), app.savePlaylistChange()]);
  fixture.detectChanges();
  expect(request).toHaveBeenCalledTimes(1);
  expect(dialog.textContent).toContain('403');
  click('Cancel');
  click('Back');
  expect(dialog.textContent).toContain('Copy to playlist…');
  click('Cancel');
  expect(app.selectedIndex()).toBe(0);
  expect(app.selectedPlaylist()).toBe(shared);
});
