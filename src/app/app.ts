/// <reference types="spotify-web-playback-sdk" />
import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';

import { SpotifyAuthService } from './spotify-auth.service';

import { SpotifyApiService, SpotifyPlaylist, SpotifyTrack } from './spotify-api.service';

@Component({
  selector: 'app-root',
  standalone: true,
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  // Obtain the shared authentication and Spotify API services.
  auth = inject(SpotifyAuthService);
  api = inject(SpotifyApiService);

  // Keep the intermediate playlist grid hidden during restoration.
  restoringDisplay = signal(true);

  // Playlist data and progress messages displayed by the template.
  playlists = signal<SpotifyPlaylist[]>([]);
  playlistStatus = signal('');
  playlistFailed = signal(false);
  loadingTracks = signal(false);
  private playbackRevision = 0;
  private retryTimer?: number;
  private destroyed = false;

  // Initially empty; populated when we select a playlist.
  tracks = signal<SpotifyTrack[]>([]);

  // null means no track has been selected.
  selectedIndex = signal<number | null>(null);

  // The playlist whose tracks are currently displayed.
  selectedPlaylist = signal<SpotifyPlaylist | null>(null);

  // Playback messages and whether a command is in progress.
  startingPlayback = signal(false);

  // Separate the current playback position from the clicked selection.
  playingIndex = signal<number | null>(null);
  refreshingPlayback = signal(false);

  trackLabel(track: SpotifyTrack): string {
    return track.artist ? track.name + ' : ' + track.artist : track.name;
  }

  trackSummary = computed(() => {
    const playlist = this.selectedPlaylist();
    if (!playlist) return '';
    const tracks = this.tracks();
    // Show the tapped track immediately, then follow confirmed playback.
    const index = this.selectedIndex() ?? this.playingIndex();
    if (index === null || !tracks[index]) {
      return playlist.name + ' · ' + tracks.length + (tracks.length === 1 ? ' track' : ' tracks');
    }
    return (
      playlist.name +
      ' ' +
      (index + 1) +
      '/' +
      tracks.length +
      ' : ' +
      this.trackLabel(tracks[index])
    );
  });

  // Find the grid element marked #trackGrid in the HTML.
  trackGrid = viewChild<ElementRef<HTMLDivElement>>('trackGrid');

  // Actual space available to the grid, in pixels.
  gridSize = signal({ width: 0, height: 0 });

  // Fit all tracks when possible, but stop tiles becoming too small.
  gridColumns = computed(() => {
    // The same grid displays either playlists or their tracks.
    const count = this.selectedPlaylist() === null ? this.playlists().length : this.tracks().length;

    const { width, height } = this.gridSize();
    const gap = 2; // Must match the CSS gap.
    const minimumTileSize = 40;

    if (count === 0 || width <= 0 || height <= 0) {
      return 4;
    }

    // Maximum columns we can use while keeping tiles at least 40px wide.
    const maximumColumns = Math.max(
      1,
      Math.min(count, Math.floor((width + gap) / (minimumTileSize + gap))),
    );

    // Try to fit the whole playlist into the available height.
    for (let columns = 1; columns <= maximumColumns; columns++) {
      const squareSize = (width - gap * (columns - 1)) / columns;
      const rows = Math.ceil(count / columns);

      // Include the portrait proportions when checking whether all rows fit.
      const tileHeight = squareSize * 1.25;
      const requiredHeight = rows * tileHeight + gap * (rows - 1);

      if (requiredHeight <= height) {
        return columns;
      }
    }

    // It cannot all fit: keep readable tiles and allow vertical scrolling.
    return maximumColumns;
  });

  // Portrait tiles: height is 1.25 times their width.
  gridTileHeight = computed(() => {
    const gap = 2;
    const columns = this.gridColumns();
    const tileWidth = (this.gridSize().width - gap * (columns - 1)) / columns;

    return Math.max(0, tileWidth) * 1.25;
  });

  constructor() {
    // Finish login, then restore the previously displayed playlist.
    void this.restoreDisplay();

    // Check playback every 2 seconds while the app is visible.
    const timer = window.setInterval(() => {
      if (
        this.auth.connected() &&
        document.visibilityState === 'visible' &&
        !this.startingPlayback()
      ) {
        // refreshPlayback already prevents overlapping refresh requests.
        void this.refreshPlayback();
      }
    }, 2000);

    // Stop the timer when Angular destroys this component.
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      window.clearTimeout(this.retryTimer);
      window.clearInterval(timer);

      // Close the browser player when this component is destroyed.
      this.releasePlayer();
    });

    // Observe the grid whenever it appears.
    // ResizeObserver also reports changes when the browser is resized.
    effect((onCleanup) => {
      const grid = this.trackGrid()?.nativeElement;

      if (!grid) {
        return;
      }

      const observer = new ResizeObserver(([entry]) => {
        this.gridSize.set({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
      });

      observer.observe(grid);

      // Disconnect when the grid disappears or the component is destroyed.
      onCleanup(() => observer.disconnect());
    });
  }

  // Rebuild the display after a page reload.
  async restoreDisplay(): Promise<void> {
    try {
      this.restoringDisplay.set(true);
      await this.auth.handleCallback();

      if (!this.auth.connected()) {
        return;
      }

      // Prepare the browser player while the playlists are loading.
      // Tapping a track will still provide the interaction needed for audio.
      void this.enableBrowserPlayer();

      await this.loadPlaylists();

      const playlistId = sessionStorage.getItem('spotify-selected-playlist');

      const playlist = this.playlists().find((playlist) => playlist.id === playlistId);

      if (playlist) {
        await this.selectPlaylist(playlist);
      }
    } finally {
      // Reveal the correct grid, even if restoration fails.
      this.restoringDisplay.set(false);
    }
  }

  // LOAD PLAYLISTS
  private playlistRevision = 0;

  async loadPlaylists(): Promise<void> {
    const revision = ++this.playlistRevision;
    this.playlistFailed.set(false);
    if (!this.playlists().length) this.playlistStatus.set('Loading playlists…');

    try {
      // Retrieve all pages, then update the displayed list.
      const playlists = await this.api.getPlaylists();
      if (revision !== this.playlistRevision || !this.auth.connected()) return;

      // Sort alphabetically, ignoring differences in case.
      this.playlists.set(
        [...playlists].sort((a, b) =>
          a.name.localeCompare(b.name, undefined, {
            sensitivity: 'base',
            numeric: true,
          }),
        ),
      );

      this.playlistStatus.set(playlists.length ? '' : 'No playlists found.');
    } catch (error) {
      if (revision !== this.playlistRevision || !this.auth.connected()) return;
      this.playlistFailed.set(true);
      this.playlistStatus.set(String(error));
    }
  }

  // LOAD TRACKS FOR PLAYLIST
  async selectPlaylist(playlist: SpotifyPlaylist): Promise<void> {
    // Ignore a late Home refresh if the user has already opened another playlist.
    this.playlistRevision++;
    this.playlistFailed.set(false);
    this.playlistStatus.set(`Loading tracks from ${playlist.name}…`);

    // Clear the previous playback context while loading.
    this.selectedPlaylist.set(null);
    this.loadingTracks.set(true);

    // Clear the old grid and its selected square.
    this.tracks.set([]);
    this.selectedIndex.set(null);
    this.playingIndex.set(null);

    try {
      const tracks = await this.api.getPlaylistTracks(playlist.id);
      if (!this.auth.connected()) return;

      // Updating the signal causes Angular to redraw the grid.
      this.tracks.set(tracks);

      // Associate the loaded grid with its playlist.
      this.selectedPlaylist.set(playlist);
      // Remember which playlist to reopen after a reload.
      sessionStorage.setItem('spotify-selected-playlist', playlist.id);

      this.playlistStatus.set(tracks.length ? '' : 'No playable tracks.');
      void this.refreshPlayback();
    } catch (error) {
      this.playlistStatus.set(String(error));
    } finally {
      this.loadingTracks.set(false);
    }
  }

  // Select the tapped track, then play it through our browser player.
  async playTrack(index: number): Promise<void> {
    const track = this.tracks()[index];

    if (!track || this.startingPlayback()) return;

    this.playbackRevision++;
    this.selectedIndex.set(index);

    if (!track.uri) {
      this.browserPlayerStatus.set('This track is unavailable.');
      return;
    }

    if (!this.browserDeviceId()) {
      this.browserPlayerStatus.set('Waiting for browser player.');
      return;
    }

    // Prevent overlapping commands from rapid taps.
    this.startingPlayback.set(true);

    try {
      await this.startTrack(track);
    } finally {
      this.startingPlayback.set(false);
    }
  }

  // Both SDK events and fallback polls confirm requests through the same path.
  applyPlayback(context?: string | null, uri?: string, original?: string) {
    this.playbackRevision++;
    if (!uri || context !== this.selectedPlaylist()?.uri) {
      this.playingIndex.set(null);
      return;
    }
    const matches = (track: SpotifyTrack) => track.uri === uri || track.uri === original;
    const requested = this.selectedIndex();
    if (requested !== null && matches(this.tracks()[requested])) {
      this.playingIndex.set(requested);
      this.selectedIndex.set(null);
      return;
    }
    // An older track can still be playing while Spotify processes the tap.
    const index = this.tracks().findIndex(matches);
    this.playingIndex.set(index < 0 ? null : index);
  }

  async refreshPlayback() {
    if (this.refreshingPlayback() || !this.selectedPlaylist() || !this.auth.connected()) return;
    this.refreshingPlayback.set(true);
    const revision = this.playbackRevision;
    try {
      const state = await this.api.getPlaybackState();
      // A delayed response must never overwrite a newer SDK event or tap.
      if (revision === this.playbackRevision) {
        this.applyPlayback(state?.context?.uri, state?.item?.uri, state?.item?.linked_from?.uri);
      }
    } catch {
      // Keep the last highlight during transient polling failures.
    } finally {
      this.refreshingPlayback.set(false);
    }
  }

  // Return to the playlist list without stopping Spotify playback.
  showPlaylists(): void {
    this.clearSelection();
    void this.loadPlaylists();
  }

  private clearSelection() {
    sessionStorage.removeItem('spotify-selected-playlist');
    this.playlistStatus.set('');
    this.playbackRevision++;

    this.selectedPlaylist.set(null);
    this.selectedIndex.set(null);
    this.playingIndex.set(null);
    this.tracks.set([]);
  }

  private readyTimer?: number;

  private finishStartup() {
    window.clearTimeout(this.readyTimer);
    this.browserPlayerLoading.set(false);
  }

  private releasePlayer() {
    this.finishStartup();
    window.clearTimeout(this.retryTimer);
    const old = this.browserPlayer;
    this.browserPlayer = null;
    this.browserDeviceId.set(null);
    old?.disconnect();
  }

  logout() {
    this.auth.logout();
    this.releasePlayer();
    this.clearSelection();
    this.playlists.set([]);
    this.playlistFailed.set(false);
    this.browserPlayerStatus.set('');
  }

  reconnect() {
    this.releasePlayer();
    void this.enableBrowserPlayer();
  }

  private retryLater() {
    window.clearTimeout(this.retryTimer);
    if (this.destroyed || !this.auth.connected()) return;
    this.retryTimer = window.setTimeout(() => this.reconnect(), 5000);
  }

  browserPlayerStatus = signal('');
  browserPlayerLoading = signal(false);
  browserDeviceId = signal<string | null>(null);

  private browserPlayer: Spotify.Player | null = null;

  // Load Spotify's SDK and create a player inside this browser.
  async enableBrowserPlayer(): Promise<void> {
    if (this.browserPlayer || this.browserPlayerLoading()) return;

    if (!this.auth.connected()) {
      this.browserPlayerStatus.set('Connect Spotify first.');
      return;
    }

    this.browserPlayerLoading.set(true);
    this.browserPlayerStatus.set('Loading Spotify SDK…');

    try {
      // Load the SDK once. Spotify calls this function when it is ready.
      if (!window.Spotify?.Player) {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement('script');
          const timeout = window.setTimeout(() => fail('Spotify SDK download timed out.'), 15000);
          const cleanup = () => {
            window.clearTimeout(timeout);
            script.onload = script.onerror = null;
            window.onSpotifyWebPlaybackSDKReady = () => {};
          };
          const fail = (message: string) => {
            cleanup();
            script.remove();
            reject(new Error(message));
          };
          const ready = () => {
            if (!window.Spotify?.Player) return;
            cleanup();
            resolve();
          };
          window.onSpotifyWebPlaybackSDKReady = ready;
          script.onload = ready;
          script.src = 'https://sdk.scdn.co/spotify-player.js';
          script.onerror = () => fail('Could not download Spotify SDK.');

          document.head.appendChild(script);
        });
      }

      if (this.destroyed || !this.auth.connected()) return;
      this.browserPlayerStatus.set('Connecting to Spotify…');
      let sdkToken: string | undefined;
      const player = new Spotify.Player({
        name: 'SpotiSqz browser',
        getOAuthToken: (callback) => {
          void this.auth
            .token()
            .then((token) => {
              sdkToken = token;
              callback(token);
            })
            .catch((error) => {
              if (player !== this.browserPlayer) return;
              this.browserPlayerStatus.set(String(error));
              this.browserDeviceId.set(null);
              this.finishStartup();
              this.retryLater();
            });
        },
        enableMediaSession: true,
      });

      this.browserPlayer = player;

      player.addListener('ready', ({ device_id }) => {
        if (player !== this.browserPlayer) return;
        this.finishStartup();
        window.clearTimeout(this.retryTimer);
        this.browserDeviceId.set(device_id);
        this.browserPlayerStatus.set('');
      });

      player.addListener('player_state_changed', (state) => {
        if (player !== this.browserPlayer || !state || state.loading) return;
        const current = state.track_window.current_track;
        this.applyPlayback(
          state.context?.uri,
          current?.uri,
          current?.linked_from?.uri ?? undefined,
        );
      });

      // Allow the SDK a few seconds to recover before replacing the player.
      player.addListener('not_ready', () => {
        if (player !== this.browserPlayer) return;
        this.finishStartup();
        this.browserDeviceId.set(null);
        this.browserPlayerStatus.set('Reconnecting player…');
        this.retryLater();
      });

      const failed = ({ message }: Spotify.Error) => {
        if (player !== this.browserPlayer) return;
        this.finishStartup();
        this.browserDeviceId.set(null);
        this.browserPlayerStatus.set(message);
      };
      player.addListener('initialization_error', failed);
      player.addListener('account_error', failed);
      player.addListener('authentication_error', (error) => {
        if (player !== this.browserPlayer) return;
        failed(error);
        // Avoid reconnecting with the same rejected credentials.
        void this.auth.token(sdkToken).catch((err) => {
          if (player === this.browserPlayer) this.browserPlayerStatus.set(String(err));
        });
        this.retryLater();
      });
      player.addListener('playback_error', ({ message }) => {
        if (player === this.browserPlayer) this.browserPlayerStatus.set(message);
      });
      player.addListener('autoplay_failed', () => {
        if (player === this.browserPlayer) this.browserPlayerStatus.set('Audio blocked. Tap Play.');
      });

      // connect() can resolve before Spotify assigns a device ID.
      // Only the ready event completes startup, even if connect() never settles.
      const connectionFailed = (message: string) => {
        if (player !== this.browserPlayer || !this.browserPlayerLoading()) return;
        this.releasePlayer();
        this.browserPlayerStatus.set(message);
        this.retryLater();
      };
      this.readyTimer = window.setTimeout(() => {
        connectionFailed('Spotify did not provide a browser device ID. Retrying…');
      }, 15000);
      void player
        .connect()
        .then((connected) => {
          if (!connected) connectionFailed('Spotify connection failed. Retrying…');
        })
        .catch((error) => connectionFailed(String(error)));
    } catch (error) {
      this.releasePlayer();
      this.browserPlayerStatus.set(String(error));
      this.retryLater();
    }
  }

  private async startTrack(track: SpotifyTrack) {
    const player = this.browserPlayer;
    const deviceId = this.browserDeviceId();
    const playlist = this.selectedPlaylist();
    if (!player || !deviceId || !playlist) return;
    this.browserPlayerStatus.set('');
    try {
      // Invoke this directly from the button click, before any network wait.
      // This supplies the user interaction iOS requires for audio.
      await player.activateElement();

      const response = await this.auth.request(
        `https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(deviceId)}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
          },

          body: JSON.stringify({
            // Keep this playlist as the queue for subsequent playback.
            context_uri: playlist.uri,

            // Identify the chosen track by URI.
            // Filtering unavailable tracks can change our grid's numeric positions.
            offset: { uri: track.uri },

            // Start the chosen track at the beginning.
            position_ms: 0,
          }),
        },
      );

      if (!response.ok) {
        if (response.status === 404) {
          this.browserDeviceId.set(null);
          this.retryLater();
          throw new Error('Player unavailable. Reconnecting…');
        }
        throw new Error(`Playback failed (${response.status}). Tap the track to retry.`);
      }
    } catch (error) {
      this.browserPlayerStatus.set(String(error));
    }
  }

  // Explicit resume also gives iOS a direct user interaction.
  async resumeBrowserAudio(): Promise<void> {
    const player = this.browserPlayer;
    if (!player) return;

    try {
      await player.activateElement();
      await player.resume();
      this.browserPlayerStatus.set('');
    } catch (error) {
      this.browserPlayerStatus.set(String(error));
    }
  }

  async pauseBrowserAudio(): Promise<void> {
    if (!this.browserPlayer) return;

    try {
      await this.browserPlayer.pause();
      this.browserPlayerStatus.set('');
    } catch (error) {
      this.browserPlayerStatus.set(String(error));
    }
  }

  // Move within the browser player's existing playlist queue.
  async previousBrowserTrack(): Promise<void> {
    const player = this.browserPlayer;
    if (!player) return;

    try {
      await player.activateElement();
      await player.previousTrack();
    } catch (error) {
      this.browserPlayerStatus.set(String(error));
    }
  }

  async nextBrowserTrack(): Promise<void> {
    const player = this.browserPlayer;
    if (!player) return;

    try {
      await player.activateElement();
      await player.nextTrack();
    } catch (error) {
      this.browserPlayerStatus.set(String(error));
    }
  }
}
