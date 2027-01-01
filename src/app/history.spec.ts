import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { vi } from 'vitest';
import { ListeningHistory, localDay, Observation } from './history';

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
});
afterEach(() => vi.unstubAllGlobals());

const midnight = new Date(2026, 11, 29, 0, 0).getTime();
function event(id: string, time = midnight, position = 0): Observation {
  return {
    track: {
      id,
      uri: 'spotify:track:' + id,
      name: id,
      artist: 'artist',
      album: 'album',
      artwork: 'cover',
      playedAt: time,
      day: localDay(time),
      sourceUri: 'spotify:playlist:original',
    },
    playing: true,
    position,
    duration: 120000,
  };
}

it('persists separate accounts, local midnight boundaries, ordering and repeated plays', async () => {
  const first = await ListeningHistory.open('a');
  await first.observe(event('X', midnight - 1));
  await first.observe(event('A'));
  await first.observe(event('B', midnight + 2000));
  await first.observe(event('A', midnight + 4000));
  first.close();
  const second = await ListeningHistory.open('b');
  expect(second.days()).toEqual([]);
  expect(await second.read('2026-12-29')).toEqual([]);
  await second.observe(event('A'));
  expect(second.days()[0].count).toBe(1);
  second.close();
  const restored = await ListeningHistory.open('a');
  expect(restored.days()).toEqual([
    { day: '2026-12-29', count: 3 },
    { day: '2026-12-28', count: 1 },
  ]);
  expect((await restored.read('2026-12-29')).map((p) => p.id)).toEqual(['A', 'B', 'A']);
  expect((await restored.read('2026-12-28'))[0]).toEqual(event('X', midnight - 1).track);
  restored.close();
});

it('merges overlapping observations, pauses, resumes and reloads, counting a restart once', async () => {
  const first = await ListeningHistory.open('one');
  await first.observe({ ...event('A'), playing: false });
  expect(first.days()).toEqual([]);
  await Promise.all([first.observe(event('A')), first.observe(event('A'))]);
  await first.observe(event('A', midnight + 5000, 5000));
  await first.observe({ ...event('A', midnight + 6000, 6000), playing: false });
  first.close();
  const history = await ListeningHistory.open('one');
  await history.observe(event('A', midnight + 10000, 6000));
  await history.observe(event('A', midnight + 122000, 118000));
  expect(history.days()[0].count).toBe(1);
  await history.observe(event('A', midnight + 124000, 0));
  await history.observe(event('A', midnight + 124100, 100));
  expect(history.days()[0].count).toBe(2);
  history.close();
});

it('follows consecutive duplicates and keeps their individual sources after reopening', async () => {
  const first = await ListeningHistory.open('one');
  const entries = [
    event('A').track,
    { ...event('A').track, sourceUri: 'spotify:album:second' },
    event('B').track,
  ];
  const playing = (id: string, position: number) => {
    const playback = event(id, midnight + position, position);
    playback.track.sourceUri = undefined;
    return playback;
  };
  first.startQueue(entries, 0);
  await first.observe(playing('A', 0));
  await first.observe(playing('A', 119000));
  first.close();
  const restored = await ListeningHistory.open('one');
  await restored.observe(playing('A', 0));
  expect(restored.cursor()?.index).toBe(1);
  await restored.observe(playing('B', 100));
  expect(restored.cursor()?.index).toBe(2);
  expect((await restored.read('2026-12-29')).map((p) => p.sourceUri)).toEqual(
    entries.map((p) => p.sourceUri),
  );
  restored.close();
});

it('fills in a late playlist context without splitting a play across midnight', async () => {
  const history = await ListeningHistory.open('one');
  const start = event('A', midnight - 500, 2000);
  start.track.sourceUri = undefined;
  await history.observe(start);
  await history.observe(event('A', midnight + 500, 3000));
  expect(history.days()).toEqual([{ day: '2026-12-28', count: 1 }]);
  const [play] = await history.read('2026-12-28');
  expect(play.sourceUri).toBe('spotify:playlist:original');
  expect(play.playedAt).toBe(midnight - 500);
  history.close();
});

it('keeps a Spotify link supplied after an SDK event across restarts', async () => {
  const history = await ListeningHistory.open('late-link');
  await history.observe(event('A'));
  const poll = event('A', midnight + 1000, 1000);
  poll.track.external_urls = { spotify: 'https://open.spotify.com/track/A?source=api' };
  await history.observe(poll);
  history.close();
  const reopened = await ListeningHistory.open('late-link');
  const plays = await reopened.read(poll.track.day);
  expect(plays).toHaveLength(1);
  expect(plays[0].external_urls).toEqual(poll.track.external_urls);
  expect(plays[0].sourceUri).toBe('spotify:playlist:original');
  reopened.close();
});
