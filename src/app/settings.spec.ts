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
