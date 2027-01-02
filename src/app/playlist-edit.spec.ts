import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { App } from './app';

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.removeItem('spotisqz-connection-log');
});

async function setup() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const fixture = TestBed.createComponent(App);
  await fixture.whenStable();
  const app = fixture.componentInstance;
  const root: HTMLElement = fixture.nativeElement;
  const calls: string[] = [];
  const pause = vi.fn(async () => {
    calls.push('pause');
  });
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
      getCurrentState = async () => ({ paused: false });
      activateElement = vi.fn();
      pause = pause;
      togglePlay = toggle;
      disconnect() {}
    },
  });
  app.auth.connected.set(true);
  app.auth.scopes.set(['playlist-modify-public', 'playlist-modify-private']);
  await app.enableBrowserPlayer();
  const make = (id: string, visible: boolean) => ({
    id,
    uri: 'spotify:playlist:' + id,
    name: id,
    collaborative: true,
    public: visible,
    snapshot_id: 'v1',
    items: { total: 1 },
  });
  const source = make('source', false);
  source.items.total = 5;
  const pub = make('public', true);
  const priv = make('private', false);
  const readOnly = { ...make('other', true), collaborative: false };
  app.playlists.set([source, pub, priv, readOnly]);
  const lists: Record<string, string[]> = {
    source: ['A', 'hidden', 'B', 'A', 'C'],
    public: ['X'],
    private: ['Y'],
  };
  const versions: Record<string, string> = { source: 'v1', public: 'v1', private: 'v1' };
  const fault = { create: false, post: '', remove: false, concurrent: false };
  const request = vi.spyOn(app.auth, 'request').mockImplementation(async (url, init) => {
    if (url.endsWith('/me/playlists') && init?.method === 'POST') {
      calls.push('create');
      if (fault.create) return new Response(null, { status: 403 });
      const body = JSON.parse(String(init.body));
      lists['created'] = [];
      versions['created'] = 'v1';
      return Response.json(
        { ...make('created', body.public), name: body.name, items: { total: 0 } },
        { status: 201 },
      );
    }
    if (url.includes('/me/player/play')) return new Response(null, { status: 204 });
    const id = url.split('/playlists/')[1].split(/[/?]/)[0];
    const entries = lists[id];
    if (init?.method === 'POST') {
      calls.push('add ' + id);
      if (fault.post === 'reject') return new Response(null, { status: 403 });
      const { uris } = JSON.parse(String(init.body));
      if (fault.post !== 'missing') entries.push(uris[0].split(':')[2]);
      versions[id] = 'v2';
      if (fault.concurrent) versions['source'] = 'concurrent';
      if (fault.post === 'lost') throw new Error('response lost');
      return Response.json({ snapshot_id: versions[id] });
    }
    if (init?.method === 'DELETE') {
      calls.push('remove ' + id);
      if (fault.remove) return new Response(null, { status: 403 });
      const { positions } = JSON.parse(String(init.body));
      entries.splice(positions[0], 1);
      versions[id] = 'v2';
      return Response.json({ snapshot_id: versions[id] });
    }
    if (url.includes('/items')) {
      calls.push('read ' + id);
      return Response.json({
        items: entries.map((name) => ({
          item: { name, uri: 'spotify:track:' + name, is_playable: name !== 'hidden' },
        })),
        next: null,
      });
    }
    return Response.json({ snapshot_id: versions[id] });
  });
  app.selectedPlaylist.set(source);
  app.tracks.set(await app.api.getPlaylistTracks('source'));
  app.selectedIndex.set(2);
  app.playingIndex.set(1);
  app.browserPlaying.set(true);
  fixture.detectChanges();
  const dialog = root.querySelector<HTMLDialogElement>('.edit-dialog')!;
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  const nameDialog = root.querySelector<HTMLDialogElement>('[aria-labelledby="new-title"]')!;
  nameDialog.showModal = () => {
    nameDialog.open = true;
  };
  nameDialog.close = () => {
    nameDialog.open = false;
  };
  const click = (text: string) => {
    const button = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent.trim() === text,
    )!;
    button.click();
    fixture.detectChanges();
  };
  const open = () => {
    app.openEdit();
    fixture.detectChanges();
  };
  open();
  calls.length = 0;
  return {
    app,
    root,
    dialog,
    nameDialog,
    fixture,
    pause,
    toggle,
    request,
    lists,
    versions,
    calls,
    click,
    open,
    source,
    pub,
    priv,
    readOnly,
    fault,
  };
}

it('shows the ordered menu and restores the original grid and playback on cancel', async () => {
  const { app, dialog, root, click, calls, open } = await setup();
  expect(Array.from(dialog.querySelectorAll('button'), (b) => b.textContent.trim())).toEqual([
    'Remove from here…',
    'Reorder here…',
    'Move to playlist…',
    'Copy to playlist…',
    'Edit playlist…',
    'Cancel',
  ]);
  const grid = root.querySelector<HTMLElement>('.track-grid')!;
  grid.scrollTop = 222;
  click('Move to playlist…');
  expect(Array.from(dialog.querySelectorAll('.track-square'), (b) => b.textContent.trim())).toEqual(
    ['public', 'private'],
  );
  click('Cancel');
  expect(root.querySelector('.track-grid')).toBe(grid);
  expect(grid.scrollTop).toBe(222);
  expect(app.selectedIndex()).toBe(2);
  expect(app.playingIndex()).toBe(1);
  open();
  click('Remove from here…');
  expect(dialog.textContent).toContain('Remove A from source?');
  click('Cancel');
  expect(calls).toEqual([]);
});

it('deletes only the selected duplicate after a hidden entry and starts a fresh context for the surviving playing track', async () => {
  const { app, click, request, calls, lists, toggle, source } = await setup();
  click('Remove from here…');
  await Promise.all([app.commitEdit(), app.commitEdit()]);
  expect(lists['source']).toEqual(['A', 'hidden', 'B', 'C']);
  expect(app.tracks().map((t) => t.position)).toEqual([0, 2, 3]);
  expect(source.items.total).toBe(4);
  expect(calls).toEqual(['read source', 'pause', 'remove source', 'read source']);
  const deletion = request.mock.calls.find(([, init]) => init?.method === 'DELETE')!;
  expect(JSON.parse(String(deletion[1]?.body))).toEqual({ positions: [3], snapshot_id: 'v1' });
  expect(app.selectedIndex()).toBeNull();
  expect(app.browserPlaying()).toBe(false);
  await app.togglePlayback();
  expect(toggle).not.toHaveBeenCalled();
  expect(JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body))).toEqual({
    context_uri: 'spotify:playlist:source',
    offset: { position: 2 },
    position_ms: 0,
  });
});

it.each(['public', 'private'])(
  'appends to a %s playlist without touching playback or source',
  async (id) => {
    const { app, click, pub, priv, lists, pause } = await setup();
    const target = id === 'public' ? pub : priv;
    const original = app.tracks();
    click('Copy to playlist…');
    await app.commitEdit(target);
    expect(lists[id].at(-1)).toBe('A');
    expect(target.items.total).toBe(2);
    expect(app.tracks()).toBe(original);
    expect(app.selectedIndex()).toBe(2);
    expect(app.playingIndex()).toBe(1);
    expect(pause).not.toHaveBeenCalled();
  },
);

it.each(['public', 'private'])(
  'verifies an append to a %s playlist before pausing and removing',
  async (id) => {
    const { app, click, pub, priv, lists, calls } = await setup();
    click('Move to playlist…');
    await app.commitEdit(id === 'public' ? pub : priv);
    expect(calls).toEqual([
      'read ' + id,
      'read source',
      'add ' + id,
      'read ' + id,
      'pause',
      'remove source',
      'read source',
    ]);
    expect(lists[id].at(-1)).toBe('A');
    expect(lists['source']).toEqual(['A', 'hidden', 'B', 'C']);
  },
);

it.each(['Move', 'Copy'])(
  'checks duplicates on %s and handles Cancel and repeated Continue',
  async (action) => {
    const { app, fixture, dialog, click, open, pub, lists, calls } = await setup();
    lists['public'] = ['A'];
    click(action + ' to playlist…');
    await app.commitEdit(pub);
    fixture.detectChanges();
    expect(dialog.textContent).toContain('Track already exists, continue?');
    click('Cancel');
    expect(calls).toEqual(['read public']);
    open();
    click(action + ' to playlist…');
    await app.commitEdit(pub);
    await Promise.all([app.continueDuplicate(), app.continueDuplicate()]);
    expect(lists['public']).toEqual(['A', 'A']);
    expect(lists['source'].length).toBe(action === 'Copy' ? 5 : 4);
  },
);

it('allows only Copy from History and filters the grid by permissions', async () => {
  const { app, fixture, dialog, click, open, priv, lists, pause } = await setup();
  click('Cancel');
  app.auth.scopes.set(['playlist-modify-private']);
  app.selectedPlaylist.set(null);
  const plays = [{ name: 'A', uri: 'spotify:track:A', id: 'A', playedAt: 1, day: '2027-01-01' }];
  app.daily.set(plays);
  app.tracks.set(plays);
  app.selectedIndex.set(0);
  open();
  expect(Array.from(dialog.querySelectorAll('button'), (b) => b.disabled)).toEqual([
    true,
    true,
    true,
    false,
    false,
  ]);
  click('Copy to playlist…');
  fixture.detectChanges();
  expect(dialog.querySelectorAll('.track-square')).toHaveLength(2);
  await app.commitEdit(priv);
  expect(lists['private']).toEqual(['Y', 'A']);
  expect(pause).not.toHaveBeenCalled();
  expect(app.daily()).toBe(plays);
});

it.each(['reject', 'lost', 'missing'])(
  'never removes or retries an uncertain destination write (%s)',
  async (mode) => {
    const { app, click, pub, calls, fault, pause, lists } = await setup();
    fault.post = mode;
    click('Move to playlist…');
    await app.commitEdit(pub);
    expect(calls.filter((s) => s.startsWith('add'))).toEqual(['add public']);
    expect(lists['source']).toHaveLength(5);
    expect(pause).not.toHaveBeenCalled();
    expect(app.playlistStatus()).toContain('Could not confirm');
  },
);

it.each(['concurrent', 'rejected'])('reports partial move if removal fails (%s)', async (mode) => {
  const { app, click, pub, fault, calls, lists } = await setup();
  fault.concurrent = mode === 'concurrent';
  fault.remove = mode === 'rejected';
  click('Move to playlist…');
  await app.commitEdit(pub);
  expect(app.playlistStatus()).toBe('Added to destination, but couldn’t remove from source.');
  expect(lists['source']).toHaveLength(5);
  expect(lists['public']).toEqual(['X', 'A']);
  if (fault.concurrent) expect(calls).not.toContain('remove source');
});

it('refuses stale source positions before either write and reloads the grid', async () => {
  const { app, click, pub, lists, calls, versions } = await setup();
  lists['source'].unshift('Z');
  versions['source'] = 'v2';
  click('Move to playlist…');
  await app.commitEdit(pub);
  expect(calls).toEqual(['read public', 'read source']);
  expect(app.tracks()[0].name).toBe('Z');
  expect(app.selectedIndex()).toBeNull();
});

it('allows Copy from a read-only playlist without giving source editing rights', async () => {
  const { app, fixture, dialog, readOnly, click, open } = await setup();
  click('Cancel');
  app.selectedPlaylist.set(readOnly);
  open();
  fixture.detectChanges();
  expect(Array.from(dialog.querySelectorAll('button'), (b) => b.disabled)).toEqual([
    true,
    true,
    true,
    false,
    false,
    false,
  ]);
});

it('reconciles an unsuccessful standalone removal without losing the source selection', async () => {
  const { app, click, fault, lists, calls } = await setup();
  fault.remove = true;
  click('Remove from here…');
  await app.commitEdit();
  expect(app.playlistStatus()).toContain('403');
  expect(lists['source']).toHaveLength(5);
  expect(app.selectedIndex()).toBe(2);
  expect(calls.filter((c) => c === 'remove source')).toHaveLength(1);
});

it('appends another occurrence to the same playlist after confirmation and retains the original selection', async () => {
  const { app, source, click, lists, pause } = await setup();
  click('Copy to playlist…');
  await app.commitEdit(source);
  expect(app.editStep()).toBe('duplicate');
  await app.continueDuplicate();
  expect(lists['source']).toEqual(['A', 'hidden', 'B', 'A', 'C', 'A']);
  expect(app.tracks().at(-1)?.position).toBe(5);
  expect(app.selectedIndex()).toBe(2);
  expect(pause).not.toHaveBeenCalled();
});

it.each(['Copy', 'Move'])(
  'creates a private playlist and completes %s using the returned ID',
  async (action) => {
    const { app, fixture, source, click, nameDialog, request, calls, lists } = await setup();
    // Creation must be possible even with no other editable destination.
    app.playlists.set([source]);
    fixture.detectChanges();
    click(action + ' to playlist…');
    click('Create new Playlist...');
    expect(nameDialog.open).toBe(true);
    const input = nameDialog.querySelector('input')!;
    input.value = '   Evening   ';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    const submit = nameDialog.querySelector('button')!;
    expect(submit.disabled).toBe(false);
    submit.click();
    await app.commitEdit('Evening');
    await vi.waitFor(() => expect(app.editBusy()).toBe(''));
    expect(nameDialog.open).toBe(false);
    expect(calls.filter((c) => c === 'create')).toHaveLength(1);
    expect(
      JSON.parse(
        String(request.mock.calls.find(([url]) => url.endsWith('/me/playlists'))![1]?.body),
      ),
    ).toEqual({ name: 'Evening', public: false });
    expect(lists['created']).toEqual(['A']);
    expect(app.playlists().map((p) => p.name)).toEqual(['Evening', 'source']);
    expect(app.playlists()[0].items?.total).toBe(1);
    expect(app.selectedPlaylist()).toBe(source);
    if (action === 'Move') {
      expect(calls.slice(-5)).toEqual([
        'add created',
        'read created',
        'pause',
        'remove source',
        'read source',
      ]);
      expect(lists['source']).toEqual(['A', 'hidden', 'B', 'C']);
    } else {
      expect(calls).toEqual(['create', 'read created', 'add created', 'read created']);
      expect(lists['source']).toHaveLength(5);
      expect(app.selectedIndex()).toBe(2);
    }
  },
);

it('rejects whitespace and cancels back to the same destination grid', async () => {
  const { app, fixture, click, dialog, nameDialog, calls } = await setup();
  click('Move to playlist…');
  const grid = dialog.querySelector('.track-grid');
  click('Create new Playlist...');
  const input = nameDialog.querySelector('input')!;
  input.value = '   ';
  input.dispatchEvent(new Event('input'));
  fixture.detectChanges();
  expect(nameDialog.querySelector('button')!.disabled).toBe(true);
  await app.commitEdit('   ');
  nameDialog.querySelectorAll('button')[1].click();
  expect(nameDialog.open).toBe(false);
  expect(dialog.open).toBe(true);
  expect(dialog.querySelector('.track-grid')).toBe(grid);
  expect(app.editStep()).toBe('move');
  expect(calls).toEqual([]);
});

it.each(['create', 'reject', 'lost', 'missing'])(
  'preserves the source after new playlist failure: %s',
  async (mode) => {
    const { app, click, fault, calls, lists, pause } = await setup();
    fault.create = mode === 'create';
    fault.post = mode;
    click('Move to playlist…');
    await app.commitEdit('New');
    expect(lists['source']).toEqual(['A', 'hidden', 'B', 'A', 'C']);
    expect(calls).not.toContain('remove source');
    expect(pause).not.toHaveBeenCalled();
    expect(app.selectedIndex()).toBe(2);
    expect(app.playlistStatus()).toContain(
      mode === 'create' ? 'Could not create' : 'Could not confirm',
    );
    expect(app.playlists().some((p) => p.id === 'created')).toBe(mode !== 'create');
  },
);
