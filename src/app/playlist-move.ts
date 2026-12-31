import type { SpotifyTrack } from './spotify-api.service';

// Spotify measures insert_before before removal. Verify every visible occurrence
// against its new absolute position, including shifts across hidden items.
export function planMove(
  tracks: SpotifyTrack[],
  source: number,
  destination: number,
  after: boolean,
) {
  const from = tracks[source]?.position;
  const target = tracks[destination]?.position;
  if (from === undefined || target === undefined || source === destination) return null;
  const before = target + Number(after);
  const position = before - Number(from < before);
  if (position === from) return null;

  const expected = tracks
    .map((track) => {
      const old = track.position!;
      if (old === from) return { ...track, position };
      const removed = old - Number(old > from);
      return { ...track, position: removed + Number(removed >= position) };
    })
    .sort((a, b) => a.position - b.position);
  return { from, before, position, expected };
}

export function sameOrder(actual: SpotifyTrack[], expected: SpotifyTrack[]) {
  return (
    actual.length === expected.length &&
    actual.every(
      (track, i) => track.position === expected[i].position && track.uri === expected[i].uri,
    )
  );
}
