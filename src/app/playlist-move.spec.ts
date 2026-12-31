import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { planMove, sameOrder } from './playlist-move';
import { SpotifyApiService } from './spotify-api.service';
import { SpotifyAuthService } from './spotify-auth.service';

it('matches removing and inserting each occurrence before and after every other occurrence', () => {
  const raw = ['A', null, 'B', 'A', null, 'C'].map((name, id) => ({ name, id }));
  const visible = raw.filter((t) => t.name);
  const grid = (items: typeof raw) =>
    items.flatMap(({ name }, position) => (name ? [{ name, uri: name, position }] : []));
  for (const [i, source] of visible.entries())
    for (const [j, target] of visible.entries()) {
      for (const after of [false, true]) {
        const plan = planMove(grid(raw), i, j, after);
        if (i === j) {
          expect(plan).toBeNull();
          continue;
        }
        const reordered = raw.filter((t) => t !== source);
        reordered.splice(reordered.indexOf(target) + Number(after), 0, source);
        if (reordered.indexOf(source) === source.id) {
          expect(plan).toBeNull();
          continue;
        }
        expect(plan?.from).toBe(source.id);
        expect(plan?.before).toBe(target.id + Number(after));
        expect(plan?.position).toBe(reordered.indexOf(source));
        expect(plan?.expected).toEqual(grid(reordered));
        expect(sameOrder(grid(reordered), plan!.expected)).toBe(true);
      }
    }
});

it('counts null and unavailable entries across pages and sends a single snapshot-based reorder', async () => {
  const api = TestBed.inject(SpotifyApiService);
  const request = vi
    .spyOn(TestBed.inject(SpotifyAuthService), 'request')
    .mockResolvedValueOnce(
      Response.json({
        items: [{ item: { name: 'A', uri: 'A' } }, null, { item: { is_playable: false } }],
        next: 'next',
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ items: [{ track: { name: 'B', uri: 'B' } }], next: null }),
    )
    .mockResolvedValueOnce(Response.json({ snapshot_id: 'new' }));
  const tracks = await api.getPlaylistTracks('one');
  expect(tracks.map((t) => t.position)).toEqual([0, 3]);
  const plan = planMove(tracks, 0, 1, true)!;
  expect(await api.moveTrack('one', plan.from, plan.before, 'old')).toBe('new');
  const [url, init] = request.mock.calls[2];
  expect(url).toBe('https://api.spotify.com/v1/playlists/one/items');
  expect(init?.method).toBe('PUT');
  expect(JSON.parse(String(init?.body))).toEqual({
    range_start: 0,
    range_length: 1,
    insert_before: 4,
    snapshot_id: 'old',
  });
});
