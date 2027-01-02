import type { SpotifyTrack } from './spotify-api.service';

// Spotify positions include hidden items and change after inserts or moves.
// added_at can disambiguate duplicate tracks, but a batch may share a timestamp.
export function refreshedIndex(
  previous: SpotifyTrack[],
  next: SpotifyTrack[],
  index: number | null,
  sameSnapshot: boolean,
): number | null {
  if (index === null) return null;
  const track = previous[index];
  if (!track?.uri) return null;
  const matches = (entry: SpotifyTrack) =>
    (entry.originalUri ?? entry.uri) === (track.originalUri ?? track.uri) &&
    (!track.addedAt || !entry.addedAt || track.addedAt === entry.addedAt);

  if (sameSnapshot && track.position !== undefined) {
    const position = next.findIndex((entry) => entry.position === track.position && matches(entry));
    if (position >= 0) return position;
  }
  if (previous.filter(matches).length !== 1) return null;
  const found = next.findIndex(matches);
  return found >= 0 && !next.slice(found + 1).some(matches) ? found : null;
}
