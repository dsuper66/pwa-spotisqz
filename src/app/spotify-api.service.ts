import { Injectable, inject } from '@angular/core';
import { SpotifyAuthService } from './spotify-auth.service';

// The playlist properties our interface currently needs.
// Spotify returns more properties, but we don't need to declare them all.
export interface SpotifyPlaylist {
  external_urls?: { spotify?: string };
  owner?: { id: string };
  collaborative?: boolean;
  public?: boolean | null;
  snapshot_id?: string;
  items?: { total: number };
  tracks?: { total: number };
  id: string;
  name: string;
  uri: string;
}

// Spotify returns playlists one page at a time.
// "next" is the URL of the following page, or null for the last page.
interface PlaylistPage {
  items: (SpotifyPlaylist | null)[];
  next: string | null;
}

// The information Spotify returns about a track or episode.
// We only declare the fields we currently need.
export interface SpotifyItem {
  external_urls?: { spotify?: string };
  id?: string | null;
  album?: { name: string; uri?: string; images?: { url: string }[] };
  duration_ms?: number;
  linked_from?: { uri: string | null };
  uid?: string;
  artists?: { name: string }[];
  name: string;
  uri: string;

  // Optional because Spotify may omit this field.
  is_playable?: boolean;
}

// Each playlist entry wraps its track or episode in an object.
interface PlaylistEntry {
  item?: SpotifyItem | null;

  // Older API responses use "track" instead of "item".
  track?: SpotifyItem | null;
}

// One page of playlist entries.
interface PlaylistItemsPage {
  items: (PlaylistEntry | null)[];
  next: string | null;
}

// One square in our track grid.
export interface SpotifyTrack {
  external_urls?: { spotify?: string };
  // Absolute Spotify index, including unavailable items on earlier pages.
  position?: number;
  originalUri?: string;
  artist?: string;
  name: string;
  uri: string | null;
}

// Only the playback fields we currently need.
// Context and item can be absent, for example during an advert.
export interface SpotifyPlaybackState {
  device?: { id: string | null };
  is_playing: boolean;
  context: { uri: string } | null;
  progress_ms?: number | null;
  item: SpotifyItem | null;
}

@Injectable({ providedIn: 'root' })
export class SpotifyApiService {
  // Obtain the authentication service so we can use its access token.
  private auth = inject(SpotifyAuthService);

  async getProfile(): Promise<{ account: string; username: string; userId?: string }> {
    const response = await this.auth.request('https://api.spotify.com/v1/me');
    if (!response.ok) throw new Error('Spotify account unavailable');
    const user = await response.json();
    return {
      userId: user.id,
      account: user.account_id || user.id,
      username: user.display_name?.trim() || user.id || user.account_id,
    };
  }

  // Return a Promise because retrieving playlists takes time.
  // The Promise eventually supplies the complete playlist array.
  async getPlaylists(): Promise<SpotifyPlaylist[]> {
    const playlists: SpotifyPlaylist[] = [];

    // Start by requesting up to 50 playlists from the current account.
    let url: string | null = 'https://api.spotify.com/v1/me/playlists?limit=50';

    // Continue until Spotify returns no next-page URL.
    while (url) {
      // Make a background HTTP request directly from the browser.
      // The Bearer token proves that the user authorised our app.
      const response = await this.auth.request(url);

      // HTTP errors don't automatically cause fetch() to throw.
      // Check the status ourselves and report failures to the caller.
      if (!response.ok) {
        throw new Error(`Playlist request failed (${response.status})`);
      }

      // Convert the JSON response into a JavaScript object.
      const page: PlaylistPage = await response.json();

      // Ignore any null entries returned by Spotify.
      const validPlaylists = page.items.filter((item): item is SpotifyPlaylist => item !== null);

      // Append this page's playlists to the accumulated array.
      // "..." passes each array element individually to push().
      playlists.push(...validPlaylists);

      // Follow Spotify's next-page URL on the next iteration.
      // If it is null, the loop ends.
      url = page.next;
    }

    return playlists;
  }

  async createPrivatePlaylist(name: string): Promise<SpotifyPlaylist> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Enter a playlist name.');
    const response = await this.auth.request('https://api.spotify.com/v1/me/playlists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: trimmed, public: false }),
    });
    if (!response.ok) throw new Error(`Could not create playlist (${response.status}).`);
    const list: SpotifyPlaylist = await response.json();
    if (!list?.id || list.public !== false)
      throw new Error('Spotify did not confirm a private playlist. Check your playlists before retrying.');
    return list;
  }

  // The grid omits unavailable items. Edits also need every original slot.
  async playlistContents(id: string) {
    const slots: (string | null)[] = [];
    const tracks = await this.getPlaylistTracks(id, slots);
    return { tracks, slots };
  }

  async readForEdit(id: string) {
    const snapshot = await this.playlistSnapshot(id);
    const contents = await this.playlistContents(id);
    if (snapshot !== (await this.playlistSnapshot(id)))
      throw new Error('Playlist changed while loading. Please try again.');
    return { ...contents, snapshot };
  }

  async requireSnapshot(id: string, expected: string) {
    if ((await this.playlistSnapshot(id)) !== expected)
      throw new Error('Playlist changed. Select the track again.');
  }

  private async editItems(id: string, method: 'DELETE' | 'POST', body: object): Promise<string> {
    const response = await this.auth.request(
      `https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}/items`,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) throw new Error(`Spotify rejected the edit (${response.status}).`);
    const { snapshot_id } = await response.json();
    if (!snapshot_id) throw new Error('Spotify did not confirm the edit.');
    return snapshot_id;
  }

  appendTrack(id: string, uri: string) {
    return this.editItems(id, 'POST', { uris: [uri] });
  }

  async removeOccurrence(id: string, position: number, snapshot: string) {
    // Positions refer to the latest playlist. Check immediately before DELETE.
    // Never fall back to URI removal: that could delete all copies.
    await this.requireSnapshot(id, snapshot);
    return this.editItems(id, 'DELETE', { positions: [position], snapshot_id: snapshot });
  }

  // Retrieve all playlist entries, preserving their original order.
  async getPlaylistTracks(playlistId: string, slots?: (string | null)[]): Promise<SpotifyTrack[]> {
    const tracks: SpotifyTrack[] = [];

    let position = 0;
    let url: string | null =
      `https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}/items?limit=50&market=from_token`;

    // Keep fetching until Spotify returns no next-page URL.
    while (url) {
      const response = await this.auth.request(url, { cache: 'no-store' });

      if (!response.ok) {
        throw new Error(`Track request failed (${response.status})`);
      }

      const page: PlaylistItemsPage = await response.json();

      for (const entry of page.items) {
        const index = position++;
        const item = entry?.item ?? entry?.track;

        slots?.push(item?.linked_from?.uri ?? item?.uri ?? null);
        // Omit missing entries and tracks explicitly marked unplayable.
        // An omitted is_playable field does not mean false.
        if (!item || item.is_playable === false) {
          continue;
        }

        tracks.push({
          position: index,
          originalUri: item.linked_from?.uri ?? undefined,
          external_urls: item.external_urls,
          name: item.name,
          artist: item.artists
            ?.map((artist) => artist.name)
            .filter(Boolean)
            .join(', '),
          uri: item.uri,
        });
      }

      url = page.next;
    }

    return tracks;
  }

  async playlistSnapshot(id: string): Promise<string> {
    const response = await this.auth.request(
      `https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}?fields=snapshot_id`,
      { cache: 'no-store' },
    );
    if (!response.ok) throw new Error(`Cannot check playlist (${response.status}).`);
    const { snapshot_id } = await response.json();
    if (!snapshot_id) throw new Error('Missing playlist version.');
    return snapshot_id;
  }

  async moveTrack(id: string, from: number, before: number, snapshot: string): Promise<string> {
    const response = await this.auth.request(
      `https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}/items`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          range_start: from,
          range_length: 1,
          insert_before: before,
          snapshot_id: snapshot,
        }),
      },
    );
    if (!response.ok) throw new Error(`Spotify rejected the move (${response.status}).`);
    const { snapshot_id } = await response.json();
    if (!snapshot_id) throw new Error('Spotify did not confirm the move.');
    return snapshot_id;
  }

  async getPlaybackState(signal?: AbortSignal): Promise<SpotifyPlaybackState | null> {
    const response = await this.auth.request(
      'https://api.spotify.com/v1/me/player',
      signal ? { signal } : undefined,
    );

    // Spotify can return an empty response when no playback is available.
    if (response.status === 204) {
      return null;
    }

    if (!response.ok) {
      const detail = await response.text();

      throw new Error(`Playback state request failed (${response.status}): ${detail}`);
    }

    return await response.json();
  }
}
