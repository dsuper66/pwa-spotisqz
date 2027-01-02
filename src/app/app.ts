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

import { refreshedIndex } from './playlist-refresh';
import { planMove, sameOrder } from './playlist-move';
import { Settings } from './settings';
import { SpotifyAttribution } from './spotify-attribution';
import { DatePipe } from '@angular/common';
import { SpotifyAuthService } from './spotify-auth.service';

import {
  IncompletePlaylists,
  PlaylistReadError,
  SpotifyApiService,
  SpotifyPlaylist,
  SpotifyTrack,
  SpotifyItem,
} from './spotify-api.service';

import { ListeningHistory, localDay, Play } from './history';

import { ConnectionLog } from './connection-log';

type PlaylistContents = Awaited<ReturnType<SpotifyApiService['playlistContents']>>;

interface ResumePoint {
  uri: string;
  context?: string;
  position: number;
}

type FreshStart = { context: string; uri: string; position: number } | 'choose';

interface Recovery {
  freshStart?: FreshStart | null;
  resume?: ResumePoint;
  playlist?: string;
  day?: string;
  playedAt?: number;
  historyView?: boolean;
  uri?: string | null;
  index?: number;
  expires: number;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [DatePipe, SpotifyAttribution, Settings],
  templateUrl: './app.html',
  styleUrls: ['./app.css', './playlist-tiles.css'],
})
export class App {
  // Obtain the shared authentication and Spotify API services.
  log = inject(ConnectionLog);
  copyStatus = signal('');

  async copyLog(field: HTMLPreElement) {
    try {
      await navigator.clipboard.writeText(this.log.display());
      this.copyStatus.set('Copied');
    } catch {
      field.focus();
      window.getSelection()?.selectAllChildren(field);
      this.copyStatus.set('Select Copy from the text menu.');
    }
  }

  auth = inject(SpotifyAuthService);
  api = inject(SpotifyApiService);

  username = signal('');
  history = signal<ListeningHistory | null>(null);
  historyError = signal('');
  historyView = signal(false);
  daily = signal<Play[] | null>(null);
  inTracks = computed(() => !!this.selectedPlaylist() || !!this.daily());
  private historyReady?: Promise<void>;

  retryHistory() {
    if (this.history()) this.historyError.set('');
    else this.historyReady = this.openHistory();
  }

  async openHistory() {
    this.historyError.set('');
    try {
      const { account, username, userId } = await this.api.getProfile();
      if (this.destroyed || !this.auth.connected()) return;
      if (!account) throw new Error('Missing Spotify account');
      sessionStorage.setItem('spotify-account', account);
      this.userId.set(userId);
      this.username.set(username);
      const history = await ListeningHistory.open(account);
      if (this.destroyed || !this.auth.connected()) history.close();
      else this.history.set(history);
    } catch {
      if (this.auth.connected()) this.historyError.set('Local history unavailable.');
    }
  }

  showHistory() {
    this.playlistRevision++;
    this.playlistFailed.set(false);
    this.clearSelection();
    this.historyView.set(true);
  }

  async selectDay(day: string) {
    const history = this.history();
    if (!history) return;
    const revision = ++this.playlistRevision;
    this.playlistStatus.set('');
    this.loadingTracks.set(day);
    try {
      const entries = await history.read(day);
      if (revision !== this.playlistRevision || history !== this.history() || !entries.length)
        return;
      this.daily.set(entries);
      this.tracks.set(entries);
      this.playlistStatus.set('');
      const cursor = history.cursor();
      this.playingIndex.set(cursor?.day === day ? cursor.index : null);
      void this.refreshPlayback();
    } catch {
      if (revision === this.playlistRevision) this.playlistStatus.set('Unable to open this day.');
    } finally {
      if (revision === this.playlistRevision) this.loadingTracks.set(null);
    }
  }

  // Keep the intermediate playlist grid hidden during restoration.
  restoringDisplay = signal(true);

  // Playlist data and progress messages displayed by the template.
  playlists = signal<SpotifyPlaylist[]>([]);
  playlistStatus = signal('');
  playlistFailed = signal(false);
  loadingTracks = signal<string | null>(null);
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
  private pollSequence = 0;

  // Navigation clears the grid selection, but playback belongs to the player.
  browserPlaying = signal(false);
  toggling = signal(false);
  private current = signal<{ item: SpotifyItem; context?: string | null } | null>(null);
  private currentSource = computed(() => {
    const now = this.current();
    if (!now) return;
    const entry = this.history()?.cursor()?.entry;
    const replay =
      !now.context?.startsWith('spotify:album:') &&
      entry &&
      (entry.uri === now.item.uri || entry.uri === now.item.linked_from?.uri)
        ? entry
        : undefined;
    const uri = now.context?.startsWith('spotify:playlist:') ? now.context : replay?.sourceUri;
    if (!uri?.startsWith('spotify:playlist:')) return;
    return (
      this.playlists().find((p) => p.uri === uri) ?? {
        uri,
        id: uri.split(':')[2],
        name: replay?.sourceName || 'Playlist',
      }
    );
  });

  nowPlaying = computed(() => {
    const now = this.current();
    if (!now) return '';
    const { item } = now;
    const track = this.trackLabel({ ...item, artist: item.artists?.map((a) => a.name).join(', ') });
    const name = this.currentSource()?.name ?? item.album?.name;
    return name ? name + ' : ' + track : track;
  });

  canJump = computed(() => {
    const source = this.currentSource();
    return (
      !!source &&
      source.uri !== this.selectedPlaylist()?.uri &&
      !this.loadingTracks() &&
      !this.restoringDisplay() &&
      this.selectedIndex() === null
    );
  });

  async jumpToPlaying() {
    const source = this.currentSource();
    if (!source || !this.canJump()) return;
    this.historyView.set(false);
    this.clearSelection();
    await this.selectPlaylist(source);
    if (this.selectedPlaylist()?.uri !== source.uri) return;
    const item = this.current()?.item;
    if (item && this.currentSource()?.uri === source.uri) {
      const index = this.tracks().findIndex(
        (t) => t.uri === item.uri || t.uri === item.linked_from?.uri,
      );
      this.playingIndex.set(index >= 0 ? index : null);
      if (index >= 0)
        requestAnimationFrame(() => {
          if (this.selectedPlaylist()?.uri === source.uri)
            this.trackGrid()?.nativeElement.children[index]?.scrollIntoView?.({ block: 'nearest' });
        });
    }
  }

  trackLabel(track: SpotifyTrack): string {
    return track.artist ? track.name + ' : ' + track.artist : track.name;
  }

  // Keep outbound links separate from the in-app playlist jump. A selected
  // square takes precedence over a track playing in another collection.
  attributedTrack = computed(() => {
    const index = this.moveIndex();
    const selected = index === null ? undefined : this.tracks()[index];
    const current = this.current()?.item;
    if (selected) {
      if (
        !selected.external_urls?.spotify &&
        selected.uri === current?.uri &&
        current?.external_urls
      )
        return { ...selected, external_urls: current.external_urls };
      return selected;
    }
    return current ? { ...current, artist: current.artists?.map((a) => a.name).join(', ') } : null;
  });

  trackSummary = computed(() => {
    const name = this.daily()?.[0].day ?? this.selectedPlaylist()?.name;
    if (!name) return '';
    const tracks = this.tracks();
    // Show the tapped track immediately, then follow confirmed playback.
    const index = this.moveIndex();
    if (index === null || !tracks[index]) {
      return name + ' · ' + tracks.length + (tracks.length === 1 ? ' track' : ' tracks');
    }
    return name + ' ' + (index + 1) + '/' + tracks.length + ' : ' + this.trackLabel(tracks[index]);
  });

  // Find the grid element marked #trackGrid in the HTML.
  trackGrid = viewChild<ElementRef<HTMLDivElement>>('trackGrid');

  // Actual space available to the grid, in pixels.
  gridSize = signal({ width: 0, height: 0 });

  // Fit all tracks when possible, but stop tiles becoming too small.
  gridColumns = computed(() => {
    // The same grid displays either playlists or their tracks.
    const count = this.inTracks()
      ? this.tracks().length
      : this.historyView()
        ? (this.history()?.days().length ?? 0)
        : this.playlists().length;

    return this.columnsFor(count);
  });

  columnsFor(count: number) {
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
  }

  // Portrait tiles: height is 1.25 times their width.
  gridTileHeight = computed(() => {
    const gap = 2;
    const columns = this.gridColumns();
    const tileWidth = (this.gridSize().width - gap * (columns - 1)) / columns;

    return Math.max(0, tileWidth) * 1.25;
  });

  // Only an existing player that has been backgrounded is eligible for
  // automatic reload. A new SDK instance starts with a clean slate.
  private backgrounded = false;
  private readonly recoveryKey = 'spotify-recovery-view';

  // The SDK queue belongs to one player instance. Keep its position separate
  // from the displayed grid, which may be Home or a different collection.
  private lastBrowserTrack?: ResumePoint;
  private resumeAfterReload?: ResumePoint;

  private rememberPosition(
    item: SpotifyItem | null,
    context?: string | null,
    position?: number | null,
  ) {
    if (!item?.uri?.startsWith('spotify:track:')) return;
    const prior = this.lastBrowserTrack?.uri === item.uri ? this.lastBrowserTrack : undefined;
    this.lastBrowserTrack = {
      uri: item.uri,
      context: context?.match(/^spotify:(playlist|album):/) ? context : prior?.context,
      position: Math.max(0, Math.floor(position ?? prior?.position ?? 0)),
    };
  }

  private hiddenSince?: number;

  private noteBackground() {
    this.backgrounded = true;
    // pagehide and visibilitychange can both report the same absence.
    this.hiddenSince ??= Date.now();
  }

  private rememberView(index: number | null, expires = 0): Recovery {
    const entries = this.daily();
    return {
      freshStart: this.freshStart(),
      historyView: this.historyView(),
      playlist: this.selectedPlaylist()?.id,
      day: entries?.[0]?.day,
      playedAt: index === null ? undefined : entries?.[index]?.playedAt,
      index: index ?? undefined,
      uri: index === null ? undefined : this.tracks()[index]?.uri,
      expires,
    };
  }

  constructor() {
    this.log.record(
      'App opened · ' +
        (navigator.onLine ? 'online' : 'offline') +
        (this.auth.connected() ? ' · saved session' : ' · no saved session'),
    );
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

    // Do not interrupt a healthy player (including locked-screen playback).
    const wake = (event: Event) => {
      if (
        (this.browserDeviceId() || this.browserPlayerLoading()) &&
        (event.type === 'pagehide' || document.visibilityState === 'hidden')
      ) {
        this.noteBackground();
      }
      const status = this.browserDeviceId()
        ? 'device ready'
        : this.browserPlayerLoading()
          ? 'connecting'
          : 'no device';
      this.log.record(
        event.type +
          ' · ' +
          document.visibilityState +
          ' · ' +
          status +
          (this.retryTimer !== undefined ? ' · retry pending' : '') +
          (this.refreshingPlayback() ? ' · poll pending' : ''),
      );
      if (
        event.type === 'offline' ||
        event.type === 'pagehide' ||
        document.visibilityState !== 'visible' ||
        !this.auth.connected()
      )
        return;
      if (!navigator.onLine) return; // Keep the timestamp for the online event.
      this.log.expectPoll();
      const since = this.hiddenSince;
      this.hiddenSince = undefined;
      if (since !== undefined && Date.now() - since > 30000) {
        this.log.record('Checking Spotify after long absence');
        void this.refreshPlayback(since);
      } else if (this.browserDeviceId()) {
        void this.refreshPlayback();
      } else if (
        this.retryTimer !== undefined ||
        (this.readyDeadline && Date.now() >= this.readyDeadline)
      ) {
        this.retryConnection();
      }
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('pageshow', wake);
    window.addEventListener('online', wake);
    window.addEventListener('offline', wake);
    window.addEventListener('pagehide', wake);

    // Stop the timer when Angular destroys this component.
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      window.clearTimeout(this.feedbackTimer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('pageshow', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('offline', wake);
      window.removeEventListener('pagehide', wake);
      this.history()?.close();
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

  recoveredIndex = signal<number | null>(null);
  private autoplayUntil = 0;
  // Spotify can report playback before the browser rejects audio output.
  private autoplayAttempt?: { index: number; blocked: boolean };

  private readRecovery(): Recovery | null {
    const raw = sessionStorage.getItem(this.recoveryKey);
    sessionStorage.removeItem(this.recoveryKey);
    if (!raw) return null;
    try {
      const saved = JSON.parse(raw);
      if (!saved || typeof saved.expires !== 'number') return null;
      if (
        saved.index !== undefined &&
        (!Number.isInteger(saved.index) || typeof saved.uri !== 'string')
      )
        return null;
      return saved;
    } catch {
      return null;
    }
  }

  // The SDK and playlist requests can finish in either order. Consume the
  // automatic attempt before sending it so repeated ready events are harmless.
  private async resumeRecoveredTrack() {
    const index = this.recoveredIndex();
    if (index === null || !this.autoplayUntil || !this.browserDeviceId()) return;
    const expires = this.autoplayUntil;
    this.autoplayUntil = 0;
    if (
      !this.auth.connected() ||
      this.destroyed ||
      Date.now() >= expires ||
      document.visibilityState !== 'visible'
    )
      return;
    this.autoplayAttempt = { index, blocked: false };
    this.log.record('Attempting recovered track after reload');
    await this.playTrack(index, undefined, true);
  }

  // Rebuild the display after a page reload.
  async restoreDisplay(): Promise<void> {
    try {
      this.restoringDisplay.set(true);
      await this.auth.handleCallback();

      if (!this.auth.connected()) {
        return;
      }

      if (!this.history()) this.historyReady = this.openHistory();
      // Prepare the browser player while the playlists are loading.
      // Tapping a track will still provide the interaction needed for audio.
      void this.enableBrowserPlayer();

      const recovery = this.readRecovery();
      if (recovery) this.freshStart.set(recovery.freshStart ?? null);
      if (recovery && !recovery.expires) {
        this.resumeAfterReload = recovery.resume;
        this.lastBrowserTrack = recovery.resume;
      }
      const loading = this.loadPlaylists();
      const navigation = this.playlistRevision;
      await loading;
      if (navigation !== this.playlistRevision || !this.auth.connected()) return;

      if (recovery?.historyView || recovery?.day) {
        await this.historyReady;
        if (navigation !== this.playlistRevision || !this.auth.connected()) return;
        this.showHistory();
        if (recovery.day) await this.selectDay(recovery.day);
      }
      const playlistId = sessionStorage.getItem('spotify-selected-playlist');

      const playlist = this.playlists().find((playlist) => playlist.id === playlistId);

      if (playlist) {
        await this.selectPlaylist(playlist);
      }
      if (recovery?.index !== undefined && this.inTracks()) {
        const daily = this.daily();
        if (
          daily ? daily[0].day !== recovery.day : this.selectedPlaylist()?.id !== recovery.playlist
        )
          return;
        // A changed playlist must never cause the wrong track to play.
        const matches = (track: SpotifyTrack, i: number) =>
          track.uri === recovery.uri && (!daily || daily[i].playedAt === recovery.playedAt);
        const tracks = this.tracks();
        const index =
          tracks[recovery.index] && matches(tracks[recovery.index], recovery.index)
            ? recovery.index
            : tracks.findIndex(matches);
        if (index < 0) {
          this.playlistStatus.set('The requested track is no longer available.');
          return;
        }
        this.selectedIndex.set(index);
        if (!recovery.expires) {
          // Older sessions may have saved only the selected grid entry.
          this.resumeAfterReload ??= {
            uri: recovery.uri!,
            context: this.selectedPlaylist()?.uri,
            position: 0,
          };
          return;
        }
        this.recoveredIndex.set(index);
        this.autoplayUntil = recovery.expires;
        this.restoringDisplay.set(false);
        await this.resumeRecoveredTrack();
      }
    } finally {
      // Reveal the correct grid, even if restoration fails.
      this.restoringDisplay.set(false);
    }
  }

  // LOAD PLAYLISTS
  private playlistRevision = 0;

  private setPlaylists(playlists: SpotifyPlaylist[]) {
    // Sort alphabetically, ignoring differences in case.
    this.playlists.set(
      [...playlists].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, {
          sensitivity: 'base',
          numeric: true,
        }),
      ),
    );
  }

  refreshingPlaylists = signal(false);
  refreshMessage = signal('');
  private rateLimited = signal(false);
  private feedbackTimer?: number;
  canRefreshPlaylists = computed(
    () =>
      this.auth.connected() &&
      !this.deleting() &&
      !this.refreshingPlaylists() &&
      !this.rateLimited() &&
      !this.restoringDisplay() &&
      this.loadingTracks() === null &&
      !this.editBusy() &&
      !this.savingMove() &&
      this.editIndex() === null &&
      !this.playlistPanel() &&
      this.moveSource() === null &&
      !this.startingPlayback() &&
      !this.toggling(),
  );

  private pauseRefresh(seconds: number) {
    this.rateLimited.set(true);
    this.feedbackTimer = window.setTimeout(() => this.clearRefreshFeedback(), seconds * 1000);
  }

  private clearRefreshFeedback() {
    window.clearTimeout(this.feedbackTimer);
    this.rateLimited.set(false);
    this.refreshMessage.set('');
  }

  private refreshTracks(list: SpotifyPlaylist, tracks: SpotifyTrack[]) {
    const previous = this.tracks();
    const snapshot = this.selectedPlaylist()?.snapshot_id;
    const locate = (index: number | null) =>
      refreshedIndex(previous, tracks, index, !!snapshot && snapshot === list.snapshot_id);
    this.selectedIndex.set(locate(this.selectedIndex()));
    this.playingIndex.set(locate(this.playingIndex()));
    this.recoveredIndex.set(locate(this.recoveredIndex()));
    if (this.pendingPlay) {
      const index = locate(this.pendingPlay.index);
      this.pendingPlay = index === null ? undefined : { ...this.pendingPlay, index };
    }
    if (this.autoplayAttempt) {
      const index = locate(this.autoplayAttempt.index);
      this.autoplayAttempt = index === null ? undefined : { ...this.autoplayAttempt, index };
    }

    // An earlier edit may have armed Play with a specific absolute position.
    const fresh = this.freshStart();
    if (fresh && fresh !== 'choose' && fresh.context === list.uri) {
      const index = locate(
        previous.findIndex((t) => t.position === fresh.position && t.uri === fresh.uri),
      );
      const target = tracks[index ?? -1];
      this.freshStart.set(
        target?.uri && target.position !== undefined
          ? { context: list.uri, uri: target.uri, position: target.position }
          : 'choose',
      );
    }
    this.selectedPlaylist.set(list);
    this.tracks.set(tracks);
    this.playlistStatus.set(
      tracks.length
        ? ''
        : this.isEmptyPlaylist(list)
          ? 'This playlist is empty.'
          : 'No playable tracks.',
    );
    // Use the latest SDK observation immediately. Normal polling continues.
    const now = this.current();
    if (now)
      this.applyPlayback(
        this.currentSource()?.uri ?? now.context,
        now.item.uri,
        now.item.linked_from?.uri ?? undefined,
      );
  }

  // Never replace a complete overview with a suspect result. At startup
  // there may be no previous overview, so keep the usable rows accessible.
  private showIncompletePlaylists(error: IncompletePlaylists) {
    if (this.playlists().length) return error.message + ' Keeping the previous list.';
    this.setPlaylists(error.available);
    return error.message + ' Showing ' + error.available.length + ' available playlists.';
  }

  async refreshPlaylists() {
    if (!this.canRefreshPlaylists()) return;
    const revision = ++this.playlistRevision;
    const account = sessionStorage.getItem('spotify-account');
    const active = () =>
      revision === this.playlistRevision &&
      !this.destroyed &&
      !this.deleting() &&
      this.auth.connected() &&
      account === sessionStorage.getItem('spotify-account');
    const open = this.selectedPlaylist();
    this.clearRefreshFeedback();
    this.refreshingPlaylists.set(true);
    let lists: SpotifyPlaylist[] | undefined;
    try {
      // Each reader returns only complete pages. Stage both reads before
      // publishing changes, since the account can change during either one.
      lists = await this.api.getPlaylists();
      if (!active()) return;
      const updated = open && lists.find((list) => list.id === open.id);
      const tracks = updated ? await this.api.getPlaylistTracks(updated.id) : null;
      if (!active()) return;
      this.setPlaylists(lists);
      this.playlistFailed.set(false);
      if (open && !updated) {
        this.unavailablePlaylist(open);
        return;
      }
      // Other playlists have no track cache. Opening one always reads it.
      if (updated && tracks) this.refreshTracks(updated, tracks);
      else if (!this.historyView())
        this.playlistStatus.set(lists.length ? '' : 'No playlists found.');
      this.refreshMessage.set('Playlists refreshed.');
      this.feedbackTimer = window.setTimeout(() => this.clearRefreshFeedback(), 3500);
    } catch (error) {
      if (!active()) return;
      if (error instanceof PlaylistReadError && error.retrySeconds) {
        this.pauseRefresh(error.retrySeconds);
      }
      if (error instanceof IncompletePlaylists) {
        const message = this.showIncompletePlaylists(error);
        this.refreshMessage.set(message);
        if (!open && !this.historyView()) this.playlistStatus.set(message);
        return;
      }
      if (lists && open) {
        this.setPlaylists(lists);
        this.playlistFailed.set(false);
        if (error instanceof PlaylistReadError && [403, 404].includes(error.status)) {
          this.unavailablePlaylist(open);
          return;
        }
        // Keep the old snapshot with the old grid so edits must verify its order.
        const updated = this.playlists().find((list) => list.id === open.id);
        if (updated) this.selectedPlaylist.set({ ...updated, snapshot_id: open.snapshot_id });
      }
      const detail = error instanceof Error ? error.message : String(error);
      this.refreshMessage.set(
        (lists
          ? 'Playlists refreshed. Couldn’t update tracks in “' +
            open?.name +
            '”. Keeping previous tracks. '
          : 'Could not refresh playlists. ') + detail,
      );
    } finally {
      this.refreshingPlaylists.set(false);
    }
  }

  private unavailablePlaylist(open: SpotifyPlaylist) {
    this.clearSelection();
    const fresh = this.freshStart();
    if (fresh && fresh !== 'choose' && fresh.context === open.uri) this.freshStart.set('choose');
    const message = '“' + open.name + '” is no longer available. Showing all playlists.';
    this.playlistStatus.set(message);
    this.refreshMessage.set(message);
  }

  async loadPlaylists(): Promise<void> {
    const revision = ++this.playlistRevision;
    this.playlistFailed.set(false);
    if (!this.playlists().length) this.playlistStatus.set('Loading playlists…');

    try {
      // Retrieve all pages, then update the displayed list.
      const playlists = await this.api.getPlaylists();
      if (revision !== this.playlistRevision || !this.auth.connected()) return;

      this.setPlaylists(playlists);
      this.playlistStatus.set(playlists.length ? '' : 'No playlists found.');
    } catch (error) {
      if (revision !== this.playlistRevision || !this.auth.connected()) return;
      if (error instanceof IncompletePlaylists) {
        this.playlistStatus.set(this.showIncompletePlaylists(error));
        this.playlistFailed.set(!this.playlists().length);
        return;
      }
      this.playlistFailed.set(true);
      this.playlistStatus.set(String(error));
    }
  }

  // LOAD TRACKS FOR PLAYLIST
  async selectPlaylist(playlist: SpotifyPlaylist): Promise<void> {
    // Ignore a late Home refresh if the user has already opened another playlist.
    const revision = ++this.playlistRevision;
    this.playlistFailed.set(false);
    this.playlistStatus.set('');

    // Clear the previous playback context while loading.
    this.selectedPlaylist.set(null);
    this.loadingTracks.set(playlist.name);

    // Clear the old grid and its selected square.
    this.tracks.set([]);
    this.selectedIndex.set(null);
    this.playingIndex.set(null);

    try {
      const tracks = await this.api.getPlaylistTracks(playlist.id);
      if (revision !== this.playlistRevision || !this.auth.connected()) return;

      // Updating the signal causes Angular to redraw the grid.
      this.tracks.set(tracks);
      const fresh = this.freshStart();
      if (fresh && fresh !== 'choose' && fresh.context === playlist.uri) {
        const index = tracks.findIndex((t) => t.position === fresh.position && t.uri === fresh.uri);
        if (index >= 0) this.selectedIndex.set(index);
        else this.freshStart.set('choose');
      }

      // Associate the loaded grid with its playlist.
      this.selectedPlaylist.set(playlist);
      // Remember which playlist to reopen after a reload.
      sessionStorage.setItem('spotify-selected-playlist', playlist.id);

      this.playlistStatus.set(
        tracks.length
          ? ''
          : this.isEmptyPlaylist(playlist)
            ? 'This playlist is empty.'
            : 'No playable tracks.',
      );
      void this.refreshPlayback();
    } catch (error) {
      if (revision !== this.playlistRevision) return;
      this.playlistStatus.set(String(error));
    } finally {
      if (revision === this.playlistRevision) this.loadingTracks.set(null);
    }
  }

  private userId = signal<string | undefined>(undefined);
  // Spotify can omit counts. Hidden or unplayable tracks still count.
  isEmptyPlaylist(list: SpotifyPlaylist) {
    return (list.items?.total ?? list.tracks?.total) === 0;
  }

  otherOwner(list: SpotifyPlaylist) {
    const me = this.userId();
    return !!me && !!list.owner?.id && list.owner.id !== me;
  }

  playlistLabel(list: SpotifyPlaylist) {
    return (
      list.name +
      (this.isEmptyPlaylist(list) ? ', empty playlist' : '') +
      (this.otherOwner(list) ? ', owned by someone else' : '')
    );
  }

  private ownsOrCollaborates(list: SpotifyPlaylist) {
    return list.collaborative === true || (!!this.userId() && this.userId() === list.owner?.id);
  }

  private hasScope(list: SpotifyPlaylist) {
    const scopes = this.auth.scopes();
    return (
      (list.public === false || scopes.includes('playlist-modify-public')) &&
      (list.public === true || scopes.includes('playlist-modify-private'))
    );
  }

  editable = computed(() => {
    const list = this.selectedPlaylist();
    return !!list && !this.daily() && this.ownsOrCollaborates(list);
  });
  hasEditScope = computed(
    () => !!this.selectedPlaylist() && this.hasScope(this.selectedPlaylist()!),
  );
  writable = computed(() =>
    this.playlists().filter((p) => this.ownsOrCollaborates(p) && this.hasScope(p)),
  );
  canCreatePlaylist = computed(() => this.auth.scopes().includes('playlist-modify-private'));
  playlistName = signal('');
  needsConsent = computed(
    () =>
      !this.canCreatePlaylist() &&
      !this.writable().length &&
      ((this.editable() && !this.hasEditScope()) ||
        this.playlists().some((p) => this.ownsOrCollaborates(p))),
  );
  editDialog = viewChild<ElementRef<HTMLDialogElement>>('editDialog');
  editStep = signal<'menu' | 'remove' | 'move' | 'add' | 'duplicate'>('menu');
  editIndex = signal<number | null>(null);
  editTrack = computed(() => this.tracks()[this.moveIndex() ?? -1]);
  editBusy = signal('');
  private duplicateTarget?: { list: SpotifyPlaylist; moving: boolean };
  destinations = computed(() =>
    this.writable().filter(
      (p) => this.editStep() !== 'move' || p.id !== this.selectedPlaylist()?.id,
    ),
  );
  canRemove = computed(
    () =>
      this.editable() &&
      this.hasEditScope() &&
      this.editTrack()?.position !== undefined &&
      !!this.browserDeviceId(),
  );
  canAdd = computed(
    () =>
      !!this.editTrack()?.uri?.startsWith('spotify:track:') &&
      (this.canCreatePlaylist() || !!this.writable().length),
  );
  canTransfer = computed(
    () =>
      this.canRemove() &&
      this.canAdd() &&
      (this.canCreatePlaylist() ||
        this.writable().some((list) => list.id !== this.selectedPlaylist()?.id)),
  );

  playlistPanel = signal<'info' | 'rename' | 'unfollow' | null>(null);
  playlistError = signal('');
  ownsPlaylist = computed(
    () => !!this.userId() && this.selectedPlaylist()?.owner?.id === this.userId(),
  );
  canUnfollow = computed(
    () =>
      !!this.userId() &&
      !!this.selectedPlaylist()?.owner?.id &&
      this.auth.scopes().includes('playlist-modify-public') &&
      this.playlists().some((list) => list.id === this.selectedPlaylist()?.id),
  );

  backFromPlaylist() {
    if (this.editBusy()) return;
    this.playlistError.set('');
    if (this.playlistPanel() !== 'info') this.playlistPanel.set('info');
    else if (this.editIndex() !== null) this.playlistPanel.set(null);
    else this.closeEdit();
  }

  async savePlaylistChange() {
    const list = this.selectedPlaylist();
    const action = this.playlistPanel();
    const name = this.playlistName().trim();
    if (
      !list ||
      this.daily() ||
      this.editBusy() ||
      this.savingMove() ||
      this.refreshingPlaylists() ||
      !this.auth.connected() ||
      this.deleting()
    )
      return;
    if (action === 'rename') {
      if (!this.ownsPlaylist() || !this.hasEditScope() || !name || name === list.name) return;
    } else if (action !== 'unfollow' || !this.canUnfollow()) return;

    const revision = this.playlistRevision;
    const current = () =>
      !this.destroyed &&
      this.auth.connected() &&
      !this.deleting() &&
      revision === this.playlistRevision &&
      this.selectedPlaylist() === list;
    this.playlistError.set('');
    this.editBusy.set(action === 'rename' ? 'Renaming playlist…' : 'Removing from library…');
    try {
      if (action === 'rename') await this.api.renamePlaylist(list.id, name);
      else await this.api.removePlaylistFromLibrary(list.id);
      if (!current()) return;
      if (action === 'rename') {
        const renamed = { ...list, name };
        this.selectedPlaylist.set(renamed);
        this.setPlaylists(this.playlists().map((p) => (p.id === list.id ? renamed : p)));
        this.playlistPanel.set('info');
      } else {
        this.playlists.update((lists) => lists.filter((p) => p.id !== list.id));
        this.clearSelection();
        this.playlistStatus.set('Removed “' + list.name + '” from your library.');
      }
    } catch (error) {
      if (current())
        this.playlistError.set(
          error instanceof Error ? error.message : 'Refresh playlists to check the result.',
        );
    } finally {
      this.editBusy.set('');
      if (this.selectedPlaylist()?.id !== list.id || !this.auth.connected()) this.closeEdit();
    }
  }

  openEdit() {
    if (
      this.refreshingPlaylists() ||
      this.editBusy() ||
      this.savingMove() ||
      this.editIndex() !== null ||
      this.playlistPanel() ||
      (!this.editTrack() && !this.selectedPlaylist())
    )
      return;
    // Playback can advance while the menu is open. Pin the chosen occurrence.
    this.editIndex.set(this.moveIndex());
    if (!this.editTrack()) this.playlistPanel.set('info');
    this.editStep.set('menu');
    this.playlistStatus.set('');
    this.editDialog()?.nativeElement.showModal();
  }

  closeEdit() {
    if (this.editBusy()) return;
    this.playlistPanel.set(null);
    this.playlistError.set('');
    this.playlistName.set('');
    this.editIndex.set(null);
    this.duplicateTarget = undefined;
    this.editStep.set('menu');
    const dialog = this.editDialog()?.nativeElement;
    if (dialog?.open) dialog.close();
  }

  reorderHere() {
    if (this.editIndex() === null || !this.canMove()) return;
    this.beginMove();
    this.closeEdit();
  }

  private rememberContents(list: SpotifyPlaylist, data: PlaylistContents, snapshot: string) {
    list.snapshot_id = snapshot;
    if (list.items) list.items.total = data.slots.length;
    if (list.tracks) list.tracks.total = data.slots.length;
    this.playlists.update((lists) => [...lists]);
  }

  private async checkSource(list: SpotifyPlaylist) {
    const source = await this.api.readForEdit(list.id);
    if (
      (list.snapshot_id && source.snapshot !== list.snapshot_id) ||
      !sameOrder(source.tracks, this.tracks())
    ) {
      this.rememberContents(list, source, source.snapshot);
      this.tracks.set(source.tracks);
      this.selectedIndex.set(null);
      this.playingIndex.set(null);
      if (this.freshStart()) this.freshStart.set('choose');
      throw new Error('Playlist changed. Select the track again.');
    }
    return source;
  }

  private matchesSlots(actual: PlaylistContents, expected: (string | null)[]) {
    return (
      actual.slots.length === expected.length &&
      expected.every((slot, i) => slot === actual.slots[i])
    );
  }

  // Spotify may briefly serve the previous order. Retry the read, never the write.
  private async confirmOrder(list: SpotifyPlaylist, expected: (string | null)[]) {
    for (const delay of [0, 500]) {
      if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay));
      const actual = await this.api.playlistContents(list.id);
      if (this.matchesSlots(actual, expected)) return actual;
    }
    throw new Error('Could not verify the saved order.');
  }

  private afterRemoval(list: SpotifyPlaylist, actual: PlaylistContents, removed: number) {
    // Keep the surviving playing occurrence, or start at the next available
    // square when the playing occurrence itself was removed. Nothing is selected.
    const playing = this.playingIndex();
    const nextIndex =
      playing === null || playing === removed
        ? Math.min(removed, actual.tracks.length - 1)
        : playing - Number(playing > removed);
    this.useSavedOrder(list, actual.tracks, actual.tracks[nextIndex]?.position);
    this.selectedIndex.set(null);
  }

  async continueDuplicate() {
    const target = this.duplicateTarget;
    if (!target || this.editStep() !== 'duplicate' || this.editBusy()) return;
    await this.commitEdit(target.list, true);
  }

  async commitEdit(destinationChoice?: SpotifyPlaylist | string, allowDuplicate = false) {
    const newName = typeof destinationChoice === 'string' ? destinationChoice : undefined;
    let target = typeof destinationChoice === 'object' ? destinationChoice : undefined;
    const step = this.editStep();
    const moving = step === 'move' || (step === 'duplicate' && this.duplicateTarget?.moving);
    const removing = moving || step === 'remove';
    const list = this.selectedPlaylist();
    const index = this.editIndex();
    const track = this.editTrack();
    if (
      this.refreshingPlaylists() ||
      this.editBusy() ||
      this.savingMove() ||
      index === null ||
      !track?.uri ||
      !this.auth.connected()
    )
      return;
    if (removing && (!this.canRemove() || !list)) return;
    if (target) {
      if (!this.canAdd() || !this.writable().includes(target) || (moving && target.id === list?.id))
        return;
      if (
        allowDuplicate ? this.duplicateTarget?.list !== target : step !== 'move' && step !== 'add'
      )
        return;
    } else if (newName !== undefined) {
      if (
        !newName.trim() ||
        !this.canCreatePlaylist() ||
        !this.canAdd() ||
        (step !== 'add' && step !== 'move')
      )
        return;
    } else if (step !== 'remove') return;

    this.editBusy.set('Checking playlist…');
    let append: 'none' | 'sent' | 'verified' = 'none';
    let removalOrder: (string | null)[] | undefined;
    let paused = false;
    let keepOpen = false;
    try {
      if (newName !== undefined) {
        this.editBusy.set('Creating private playlist…');
        const created = await this.api.createPrivatePlaylist(newName);
        if (this.destroyed || !this.auth.connected()) return;
        // Use the returned ID, never a name lookup. The overview endpoint can
        // lag behind creation, and multiple playlists may have the same name.
        target = created;
        this.setPlaylists([...this.playlists().filter((p) => p.id !== created.id), created]);
        this.editBusy.set('Checking playlist…');
      }
      const destination = target ? await this.api.readForEdit(target.id) : null;
      const uri = track.originalUri ?? track.uri;
      if (
        target &&
        destination &&
        !allowDuplicate &&
        (destination.slots.includes(uri) ||
          destination.slots.includes(track.uri) ||
          destination.tracks.some((t) => t.uri === track.uri))
      ) {
        this.duplicateTarget = { list: target, moving: !!moving };
        this.editStep.set('duplicate');
        keepOpen = true;
        return;
      }
      const source = removing && list ? await this.checkSource(list) : null;
      if (target && destination) {
        await this.api.requireSnapshot(target.id, destination.snapshot);
        this.editBusy.set('Adding track…');
        append = 'sent';
        const saved = await this.api.appendTrack(target.id, uri);
        // The write is never repeated. Only a verified append permits removal.
        const actual = await this.confirmOrder(target, [...destination.slots, uri]);
        append = 'verified';
        this.rememberContents(target, actual, saved);
        if (target.id === list?.id) {
          list.snapshot_id = saved;
          this.tracks.set(actual.tracks);
        }
      }
      if (list && source) {
        if (this.destroyed || !this.auth.connected() || this.selectedPlaylist() !== list)
          throw new Error('Source unavailable.');
        this.editBusy.set('Removing track…');
        const player = this.browserPlayer;
        if (!player) throw new Error('Player disconnected.');
        this.savingMove.set(true);
        this.playbackRevision++;
        await this.pauseForEdit(player);
        paused = true;
        this.browserPlaying.set(false);
        this.resumeAfterReload = this.lastBrowserTrack = undefined;
        this.autoplayAttempt = undefined;
        this.autoplayUntil = 0;
        this.recoveredIndex.set(null);
        const position = track.position!;
        removalOrder = source.slots.filter((_, i) => i !== position);
        const saved = await this.api.removeOccurrence(list.id, position, source.snapshot);
        const actual = await this.confirmOrder(list, removalOrder);
        this.rememberContents(list, actual, saved);
        this.afterRemoval(list, actual, index);
      }
      this.playlistStatus.set(target ? (moving ? 'Moved to ' : 'Added to ') + target.name : '');
    } catch (error) {
      let message =
        append === 'verified'
          ? 'Added to destination, but couldn’t remove from source.'
          : append === 'sent'
            ? 'Could not confirm the addition. Check the destination before trying again.'
            : String(error);
      const affected = paused ? list : append === 'sent' ? target : null;
      if (affected) {
        try {
          const actual = await this.api.readForEdit(affected.id);
          this.rememberContents(affected, actual, actual.snapshot);
          if (affected.id === list?.id) {
            // A lost DELETE response may still have changed the playlist.
            if (removalOrder && this.matchesSlots(actual, removalOrder)) {
              this.afterRemoval(list, actual, index);
              message = target ? 'Moved to ' + target.name : '';
            } else if (paused)
              this.useSavedOrder(
                list,
                actual.tracks,
                sameOrder(actual.tracks, this.tracks()) ? track.position : undefined,
              );
            else this.tracks.set(actual.tracks);
          }
        } catch {
          if (affected.id === list?.id) {
            this.tracks.set([]);
            this.selectedIndex.set(null);
            this.playingIndex.set(null);
            if (paused) this.freshStart.set('choose');
          }
          message += ' Could not refresh the playlist. Reopen it to check.';
        }
      }
      if (newName !== undefined && target && append !== 'verified')
        message = `Created “${target.name}”. ${message}`;
      this.playlistStatus.set(message);
    } finally {
      this.savingMove.set(false);
      this.editBusy.set('');
      if (!keepOpen) this.closeEdit();
    }
  }

  moveSource = signal<number | null>(null);
  destination = signal<number | null>(null);
  savingMove = signal(false);
  insertDialog = viewChild<ElementRef<HTMLDialogElement>>('insertDialog');
  moveIndex = computed(
    () => this.moveSource() ?? this.editIndex() ?? this.selectedIndex() ?? this.playingIndex(),
  );
  canMove = computed(
    () =>
      this.editable() &&
      this.hasEditScope() &&
      this.moveIndex() !== null &&
      this.editTrack()?.position !== undefined &&
      this.tracks().length > 1 &&
      !!this.browserDeviceId() &&
      !this.startingPlayback() &&
      !this.toggling() &&
      !this.savingMove() &&
      !this.refreshingPlaylists(),
  );

  // A paused SDK queue still refers to the old order, even after navigating Home.
  freshStart = signal<FreshStart | null>(null);

  beginMove() {
    if (!this.canMove()) return;
    this.playlistStatus.set('');
    this.moveSource.set(this.moveIndex());
  }

  cancelMove() {
    if (this.savingMove()) return;
    this.moveSource.set(null);
    this.destination.set(null);
    const dialog = this.insertDialog()?.nativeElement;
    if (dialog?.open) dialog.close();
  }

  private useSavedOrder(list: SpotifyPlaylist, tracks: SpotifyTrack[], position?: number) {
    const index =
      position === undefined ? -1 : tracks.findIndex((track) => track.position === position);
    const track = tracks[index];
    this.tracks.set(tracks);
    this.browserPlaying.set(false);
    this.playingIndex.set(null);
    this.selectedIndex.set(index < 0 ? null : index);
    this.freshStart.set(
      track?.uri && position !== undefined
        ? { context: list.uri, uri: track.uri, position }
        : 'choose',
    );
  }

  // A suspended phone can leave an SDK promise pending. Never submit a
  // source edit unless the pause completed or the player was already idle.
  private async pauseForEdit(player: Spotify.Player) {
    let timer: number | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error('Pause timed out. Edit cancelled.')), 8000);
    });
    try {
      const state = await Promise.race([player.getCurrentState(), timeout]);
      if (this.browserPlaying() || state?.paused === false)
        await Promise.race([player.pause(), timeout]);
      if (player !== this.browserPlayer) throw new Error('Player disconnected before edit.');
    } finally {
      window.clearTimeout(timer);
    }
  }

  async insertTrack(after: boolean) {
    const list = this.selectedPlaylist();
    const source = this.moveSource();
    const target = this.destination();
    const player = this.browserPlayer;
    if (!this.canMove() || !list || !player || source === null || target === null) return;
    const original = this.tracks();
    const plan = planMove(original, source, target, after);
    if (!plan) return this.cancelMove();

    this.savingMove.set(true);
    this.playbackRevision++;
    this.autoplayAttempt = undefined;
    this.autoplayUntil = 0;
    this.recoveredIndex.set(null);
    let paused = false;
    let saved: string | undefined;
    try {
      await this.pauseForEdit(player);
      paused = true;
      this.browserPlaying.set(false);
      this.resumeAfterReload = this.lastBrowserTrack = undefined;

      // Bind the edit to a snapshot. If Home's version is stale, check the
      // grid still refers to the same occurrences before submitting positions.
      const snapshot = await this.api.playlistSnapshot(list.id);
      if (
        snapshot !== list.snapshot_id &&
        !sameOrder(await this.api.getPlaylistTracks(list.id), original)
      )
        throw new Error('Playlist changed. Select the track again.');
      saved = await this.api.moveTrack(list.id, plan.from, plan.before, snapshot);
      const actual = await this.api.getPlaylistTracks(list.id);
      // Verify the occurrences themselves. A separate metadata read can
      // return a different snapshot even when the grid is already correct.
      if (!sameOrder(actual, plan.expected)) throw new Error('Could not verify the saved order.');
      list.snapshot_id = saved;
      this.useSavedOrder(list, actual, plan.position);
      this.playlistStatus.set('');
    } catch (error) {
      let message = String(error);
      if (paused) {
        // A lost response does not mean Spotify rejected the write. Never replay it.
        try {
          if (saved) await new Promise((resolve) => window.setTimeout(resolve, 500));
          const actual = await this.api.getPlaylistTracks(list.id);
          if (saved && sameOrder(actual, plan.expected)) {
            list.snapshot_id = saved;
            this.useSavedOrder(list, actual, plan.position);
            this.playlistStatus.set('');
            return;
          }
          const position = sameOrder(actual, plan.expected)
            ? plan.position
            : sameOrder(actual, original)
              ? plan.from
              : undefined;
          this.useSavedOrder(list, actual, position);
          message += ' Refreshed from Spotify.';
        } catch {
          this.useSavedOrder(list, []);
          message += ' Unable to refresh. Reopen the playlist.';
        }
      }
      this.playlistStatus.set(message);
    } finally {
      this.savingMove.set(false);
      this.cancelMove();
    }
  }

  tapTrack(index: number) {
    if (this.savingMove()) return;
    const source = this.moveSource();
    if (source !== null) {
      if (index === source) return this.cancelMove();
      this.destination.set(index);
      this.insertDialog()?.nativeElement.showModal();
      return;
    }
    if (this.browserPlaying() && this.playingIndex() === index) {
      return this.togglePlayback();
    }
    return this.playTrack(index);
  }

  private pendingPlay?: { index: number; expires: number };

  async playTrack(index: number, retryUntil?: number, recovered = false): Promise<void> {
    const track = this.tracks()[index];

    if (!track || this.startingPlayback() || this.savingMove()) return;

    if (!recovered) {
      this.autoplayAttempt = undefined;
      this.autoplayUntil = 0;
      this.recoveredIndex.set(null);
    }
    this.resumeAfterReload = undefined;
    this.playbackRevision++;
    this.selectedIndex.set(index);
    this.playlistStatus.set('');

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
      await this.startTrack(track, index, retryUntil, recovered);
    } finally {
      this.startingPlayback.set(false);
    }
    // Release the command lock before reconnecting: ready may fire immediately.
    if (this.pendingPlay) this.restartPlayer();
  }

  // Both SDK events and fallback polls confirm requests through the same path.
  applyPlayback(context?: string | null, uri?: string, original?: string) {
    this.playbackRevision++;
    if (this.savingMove() || this.freshStart()) return;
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
    const current = this.playingIndex();
    if (current !== null && this.tracks()[current] && matches(this.tracks()[current])) return;
    const index = this.tracks().findIndex(matches);
    this.playingIndex.set(index < 0 ? null : index);
  }

  // Observe actual playback on every screen. Clicks only request playback.
  private async observe(
    context: string | null | undefined,
    item: SpotifyItem | null,
    playing: boolean,
    position: number | null,
  ) {
    if (!this.auth.connected() || this.deleting()) return;
    const attempt = this.autoplayAttempt;
    if (attempt && item) {
      const uri = this.tracks()[attempt.index]?.uri;
      if (uri === item.uri || uri === item.linked_from?.uri) {
        if (attempt.blocked) {
          this.browserPlaying.set(false);
          return;
        }
      } else if (playing && this.recoveredIndex() === null) {
        this.autoplayAttempt = undefined;
      }
    }
    const recovered = this.recoveredIndex();
    if (playing && recovered !== null && item) {
      const uri = this.tracks()[recovered]?.uri;
      if (uri && (uri === item.uri || uri === item.linked_from?.uri)) {
        this.log.record('Spotify reports recovered track playing');
        this.autoplayUntil = 0;
        this.recoveredIndex.set(null);
      }
    }
    this.current.set(item ? { context, item } : null);
    const daily = this.daily();
    if (!daily) this.applyPlayback(context, item?.uri, item?.linked_from?.uri ?? undefined);
    else this.playbackRevision++;
    if (!item?.uri?.startsWith('spotify:track:')) {
      if (daily) this.playingIndex.set(null);
      return;
    }
    const playedAt = Date.now();
    const sourceUri = context?.match(/^spotify:(playlist|album):/) ? context : undefined;
    const sourceName =
      this.playlists().find((p) => p.uri === sourceUri)?.name ??
      (sourceUri && sourceUri === item.album?.uri ? item.album?.name : undefined);
    await this.historyReady;
    const history = this.history();
    if (!history || !this.auth.connected() || this.deleting()) return;
    try {
      await history.observe({
        track: {
          uri: item.uri,
          external_urls: item.external_urls,
          id: item.id || item.uri.split(':')[2],
          name: item.name,
          artist: item.artists?.map((a) => a.name).join(', '),
          album: item.album?.name,
          albumUri: item.album?.uri,
          artwork: item.album?.images?.[0]?.url,
          playedAt,
          day: localDay(playedAt),
          sourceUri,
          sourceName,
        },
        position,
        playing,
        duration: item.duration_ms,
        uid: item.uid,
        original: item.linked_from?.uri ?? undefined,
      });
      const current = history.cursor();
      if (!daily) {
        // A URI queue has no Spotify context. Highlight its original playlist
        // when opened, without changing the active daily queue.
        if (
          current &&
          this.selectedPlaylist()?.uri === current.entry.sourceUri &&
          this.selectedPlaylist() &&
          this.current()?.item === item &&
          this.selectedIndex() === null
        ) {
          this.applyPlayback(current.entry.sourceUri, item.uri, item.linked_from?.uri ?? undefined);
        }
        return;
      }
      if (this.daily() !== daily) return;
      const index = current?.day === daily[0].day ? current.index : null;
      this.playingIndex.set(index);
      if (index !== null && this.selectedIndex() === index) this.selectedIndex.set(null);
    } catch {
      if (history === this.history()) this.historyError.set('Could not save local history.');
    }
  }

  async refreshPlayback(awaySince?: number) {
    const afterAbsence = awaySince !== undefined;
    if (!this.auth.connected() || this.deleting()) return;
    // A request suspended with the page predates the wake. Its response
    // must neither displace the wake check nor release the new poll's lock.
    if (this.refreshingPlayback()) {
      if (!afterAbsence) return;
      this.log.record('Wake check superseded pending poll');
    }
    const poll = ++this.pollSequence;
    this.refreshingPlayback.set(true);
    const revision = this.playbackRevision;
    const navigation = this.playlistRevision;
    let receivedState = false;
    const reloadIfStale = () => {
      // Never let an old check interrupt a new command, navigation or SDK update.
      if (
        poll !== this.pollSequence ||
        revision !== this.playbackRevision ||
        navigation !== this.playlistRevision ||
        this.savingMove() ||
        this.editIndex() !== null ||
        !!this.playlistPanel() ||
        this.destroyed ||
        !this.auth.connected() ||
        document.visibilityState !== 'visible' ||
        this.toggling() ||
        this.startingPlayback()
      )
        return;
      if (!navigator.onLine) {
        this.hiddenSince ??= awaySince;
        this.log.record('Offline · waiting to recheck Spotify');
        return;
      }
      const view = this.rememberView(this.selectedIndex() ?? this.playingIndex());
      view.resume = this.lastBrowserTrack;
      sessionStorage.setItem(this.recoveryKey, JSON.stringify(view));
      this.log.record('No confirmed playback after long absence · reloading');
      this.reloadApp();
    };
    try {
      const state = await this.api.getPlaybackState(
        afterAbsence ? AbortSignal.timeout(5000) : undefined,
      );
      receivedState = true;
      if (poll !== this.pollSequence) return;
      this.log.poll(
        !state
          ? 'no active device'
          : !state.device?.id
            ? 'device unknown'
            : state.device.id === this.browserDeviceId()
              ? 'browser device'
              : 'other device',
      );
      // A delayed response must never overwrite a newer SDK event or tap.
      if (revision === this.playbackRevision) {
        if (state && state.device?.id === this.browserDeviceId() && state.device?.id) {
          this.rememberPosition(state.item, state.context?.uri, state.progress_ms);
          if (state.is_playing) this.resumeAfterReload = undefined;
        }
        if (afterAbsence && !state?.is_playing) {
          reloadIfStale();
          return;
        }
        // The account-wide poll can report a different Spotify device.
        if (!state || state.device?.id) {
          this.browserPlaying.set(
            !!state?.is_playing && state.device?.id === this.browserDeviceId(),
          );
        }
        await this.observe(
          state?.context?.uri,
          state?.item ?? null,
          !!state?.is_playing,
          state?.progress_ms ?? null,
        );
      }
    } catch {
      if (afterAbsence && !receivedState) {
        this.log.record('Wake check failed');
        reloadIfStale();
      }
      // Keep the last highlight during transient polling failures.
    } finally {
      if (poll === this.pollSequence) this.refreshingPlayback.set(false);
    }
  }

  // Return to the playlist list without stopping Spotify playback.
  showPlaylists(): void {
    this.historyView.set(false);
    this.clearSelection();
    void this.loadPlaylists();
  }

  private clearSelection() {
    this.closeEdit();
    this.cancelMove();
    this.autoplayAttempt = undefined;
    this.autoplayUntil = 0;
    this.recoveredIndex.set(null);
    this.pendingPlay = undefined;
    this.hiddenSince = undefined;
    this.restoringDisplay.set(false);
    this.loadingTracks.set(null);
    this.daily.set(null);
    sessionStorage.removeItem('spotify-selected-playlist');
    this.playlistStatus.set('');
    this.playbackRevision++;

    this.selectedPlaylist.set(null);
    this.selectedIndex.set(null);
    this.playingIndex.set(null);
    this.tracks.set([]);
  }

  private readyTimer?: number;
  private readyDeadline = 0;
  private retries = 0;
  offerReload = signal(false);

  reloadApp() {
    this.log.record('Reload requested');
    window.location.reload();
  }

  private cancelRetry() {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private finishStartup() {
    this.readyDeadline = 0;
    window.clearTimeout(this.readyTimer);
    this.browserPlayerLoading.set(false);
  }

  private releasePlayer() {
    this.finishStartup();
    this.cancelRetry();
    const old = this.browserPlayer;
    this.browserPlayer = null;
    this.browserPlaying.set(false);
    this.browserDeviceId.set(null);
    try {
      old?.disconnect();
    } catch {
      // A suspended SDK may already have disposed of its audio connection.
    }
  }

  readonly settings = viewChild(Settings);
  readonly deleting = signal(false);
  readonly deletionMessage = signal('');

  async deleteLocalData() {
    if (this.deleting() || !this.auth.connected()) return;
    this.deleting.set(true);
    this.deletionMessage.set('');
    try {
      // Never guess the account from a display name or delete all databases.
      if (!sessionStorage.getItem('spotify-account')) await this.historyReady;
      const account = sessionStorage.getItem('spotify-account');
      if (!account || !this.auth.connected()) {
        this.deletionMessage.set('Cannot identify the Spotify account. Reconnect and try again.');
        return;
      }
      this.endSession();
      let logCleared = true;
      try {
        this.log.stopAndClear();
      } catch {
        logCleared = false;
      }
      await ListeningHistory.deleteAccount(account, () => {
        this.deletionMessage.set('Close other SpotiSqz tabs to finish deleting history.');
      });
      this.deletionMessage.set(
        logCleared
          ? 'Local data deleted. To revoke Spotify access, see Settings.'
          : 'History deleted. The shared log could not be cleared. Clear it under Settings → Log.',
      );
    } catch {
      this.deletionMessage.set('Deletion incomplete. Sign in with the same account and retry.');
    } finally {
      this.deleting.set(false);
      if (!this.auth.connected()) this.settings()?.close();
    }
  }

  logout() {
    if (!window.confirm('Log out of SpotiSqz? This will disconnect the browser player.')) return;
    this.endSession();
    this.settings()?.close();
  }

  private endSession() {
    this.clearRefreshFeedback();
    // Invalidate pending playlist reads and playback polls before clearing state.
    this.playlistRevision++;
    this.pollSequence++;
    this.refreshingPlayback.set(false);
    this.releasePlayer();
    this.auth.logout();
    try {
      if (navigator.mediaSession) navigator.mediaSession.metadata = null;
    } catch {
      // Platform media controls must not prevent local storage cleanup.
    }
    this.userId.set(undefined);
    this.freshStart.set(null);
    this.username.set('');
    this.lastBrowserTrack = this.resumeAfterReload = undefined;
    this.current.set(null);
    this.history()?.close();
    this.history.set(null);
    this.historyReady = undefined;
    this.historyView.set(false);
    this.historyError.set('');
    this.clearSelection();
    this.playlists.set([]);
    this.playlistFailed.set(false);
    this.copyStatus.set('');
    this.browserPlayerStatus.set('');
  }

  reconnect() {
    this.log.record('Manual reconnect');
    this.retries = 0;
    this.offerReload.set(false);
    this.restartPlayer();
  }

  private restartPlayer() {
    this.releasePlayer();
    void this.enableBrowserPlayer();
  }

  private retryConnection() {
    if (this.destroyed || !this.auth.connected() || this.browserDeviceId()) return;
    if (this.retries >= 2) {
      this.releasePlayer();
      this.log.record('Retry limit reached');
      this.pendingPlay = undefined;
      this.offerReload.set(true);
      this.browserPlayerStatus.set('Spotify could not reconnect. Retry or reload the app.');
      return;
    }
    this.retries++;
    this.log.record('Automatic retry ' + this.retries);
    this.restartPlayer();
  }

  private retryLater() {
    if (this.destroyed || !this.auth.connected() || this.retryTimer !== undefined) return;
    if (this.retries >= 2) {
      this.retryConnection();
      return;
    }
    this.log.record('Retry scheduled in 5s');
    this.retryTimer = window.setTimeout(() => {
      // Leave the retry pending until the phone returns to the foreground.
      if (document.visibilityState === 'visible') this.retryConnection();
    }, 5000);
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

    this.log.record('Preparing SDK');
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
            this.log.record('SDK download failed or timed out');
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
      this.log.record('SDK loaded');
      this.browserPlayerStatus.set('Connecting to Spotify…');
      let sdkToken: string | undefined;
      const player = new Spotify.Player({
        name: 'SpotiSqz browser',
        getOAuthToken: (callback) => {
          this.log.record('SDK requested token');
          void this.auth
            .token()
            .then((token) => {
              if (player !== this.browserPlayer) return;
              this.log.record('SDK token supplied');
              sdkToken = token;
              callback(token);
            })
            .catch((error) => {
              if (player !== this.browserPlayer) return;
              this.log.record('SDK token unavailable');
              this.browserPlayerStatus.set(String(error));
              this.browserDeviceId.set(null);
              this.finishStartup();
              this.retryLater();
            });
        },
        enableMediaSession: true,
      });

      this.browserPlayer = player;
      this.backgrounded = false;

      player.addListener('ready', async ({ device_id }) => {
        if (player !== this.browserPlayer) return;
        this.finishStartup();
        this.cancelRetry();
        this.retries = 0;
        this.offerReload.set(false);
        this.log.record('SDK ready');
        this.browserDeviceId.set(device_id);
        // iOS can hide the page before the SDK finishes connecting.
        if (document.visibilityState === 'hidden') this.noteBackground();
        this.browserPlayerStatus.set('');
        if (this.autoplayUntil) await this.resumeRecoveredTrack();
        const pending = this.pendingPlay;
        this.pendingPlay = undefined;
        if (pending && this.auth.connected()) {
          if (Date.now() < pending.expires && document.visibilityState === 'visible') {
            this.log.record('Retrying play on replacement device');
            await this.playTrack(pending.index, pending.expires);
          } else {
            this.log.record('Play retry expired or app hidden');
            this.browserPlayerStatus.set('Player ready. Tap the track again.');
          }
        }
      });

      player.addListener('player_state_changed', (state) => {
        if (player !== this.browserPlayer || state?.loading) return;
        this.browserPlaying.set(state?.paused === false);
        if (!state) {
          this.playbackRevision++;
          this.current.set(null);
          this.playingIndex.set(null);
          return;
        }
        const current = state.track_window.current_track;
        this.rememberPosition(current, state.context?.uri, state.position);
        if (state.paused === false) this.resumeAfterReload = undefined;
        void this.observe(
          state.context?.uri,
          current,
          state.paused === false,
          state.position ?? null,
        );
      });

      // Allow the SDK a few seconds to recover before replacing the player.
      player.addListener('not_ready', () => {
        if (player !== this.browserPlayer) return;
        this.finishStartup();
        this.browserDeviceId.set(null);
        this.log.record('SDK not_ready');
        this.browserPlayerStatus.set('Reconnecting player…');
        this.retryLater();
      });

      const failed = ({ message }: Spotify.Error) => {
        if (player !== this.browserPlayer) return;
        this.finishStartup();
        this.browserDeviceId.set(null);
        this.browserPlayerStatus.set(message);
      };
      player.addListener('initialization_error', (error) => {
        this.log.record('SDK initialization_error');
        failed(error);
      });
      player.addListener('account_error', (error) => {
        this.log.record('SDK account_error');
        failed(error);
      });
      player.addListener('authentication_error', (error) => {
        if (player === this.browserPlayer) this.log.record('SDK authentication_error');
        if (player !== this.browserPlayer) return;
        failed(error);
        // Avoid reconnecting with the same rejected credentials.
        void this.auth.token(sdkToken).catch((err) => {
          if (player === this.browserPlayer) this.browserPlayerStatus.set(String(err));
        });
        this.retryLater();
      });
      player.addListener('playback_error', ({ message }) => {
        if (player === this.browserPlayer) this.log.record('SDK playback_error');
        if (player === this.browserPlayer) this.browserPlayerStatus.set(message);
      });
      player.addListener('autoplay_failed', () => {
        if (player !== this.browserPlayer) return;
        this.log.record('SDK autoplay_failed');
        const attempt = this.autoplayAttempt;
        if (attempt && this.tracks()[attempt.index]) {
          attempt.blocked = true;
          this.browserPlaying.set(false);
          this.playingIndex.set(null);
          this.selectedIndex.set(attempt.index);
          this.recoveredIndex.set(attempt.index);
          this.log.record('Audio blocked · restored one-tap playback');
        } else {
          this.browserPlayerStatus.set('Audio blocked. Tap Play.');
        }
      });

      // connect() can resolve before Spotify assigns a device ID.
      // Only the ready event completes startup, even if connect() never settles.
      const connectionFailed = (message: string) => {
        if (player !== this.browserPlayer || !this.browserPlayerLoading()) return;
        this.releasePlayer();
        this.browserPlayerStatus.set(message);
        this.retryLater();
      };
      this.readyDeadline = Date.now() + 15000;
      this.readyTimer = window.setTimeout(() => {
        this.log.record('SDK ready timeout');
        connectionFailed('Spotify did not provide a browser device ID. Retrying…');
      }, 15000);
      this.log.record('SDK connect called');
      void player
        .connect()
        .then((connected) => {
          if (player === this.browserPlayer) this.log.record('SDK connect returned ' + connected);
          if (!connected) connectionFailed('Spotify connection failed. Retrying…');
        })
        .catch((error) => {
          if (player === this.browserPlayer) this.log.record('SDK connect rejected');
          connectionFailed(String(error));
        });
    } catch (error) {
      this.log.record('SDK setup failed');
      this.releasePlayer();
      this.browserPlayerStatus.set(String(error));
      this.retryLater();
    }
  }

  // SDK readiness and Web API device registration can arrive separately.
  // Only transfer after a user-requested play failed on the old device.
  private async prepareReplacement(deviceId: string, valid: () => boolean) {
    let transferred = false;
    const delays = [0, 500, 1000, 2000, 3000];
    for (const delay of delays) {
      if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay));
      if (!valid()) return false;
      const response = await this.auth.request('https://api.spotify.com/v1/me/player/devices');
      if (!response.ok) {
        this.log.record('Device check HTTP ' + response.status);
        return false;
      }
      const {
        devices,
      }: { devices: { id: string | null; is_active: boolean; is_restricted: boolean }[] } =
        await response.json();
      if (!valid()) return false;
      const device = devices.find((d) => d.id === deviceId);
      if (!device) {
        this.log.record('Replacement missing from Spotify devices');
        continue;
      }
      if (device.is_restricted) {
        this.log.record('Replacement device restricted');
        return false;
      }
      if (device.is_active) {
        this.log.record('Replacement device active');
        return true;
      }
      this.log.record('Replacement device listed but inactive');
      // A paused device may stay inactive after a successful transfer.
      if (transferred) return true;
      const transfer = await this.auth.request('https://api.spotify.com/v1/me/player', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_ids: [deviceId], play: false }),
      });
      this.log.record('Transfer HTTP ' + transfer.status);
      if (!transfer.ok) return false;
      transferred = true;
      if (delay === delays.at(-1)) {
        await new Promise((resolve) => window.setTimeout(resolve, 500));
        return valid();
      }
    }
    return 'missing' as const;
  }

  private reloadForTrack(index: number) {
    this.backgrounded = false;
    sessionStorage.setItem(
      this.recoveryKey,
      JSON.stringify(this.rememberView(index, Date.now() + 30000)),
    );
    this.reloadApp();
  }

  private async sendPlay(
    deviceId: string,
    uri: string,
    context: string | undefined,
    uris: string[] | undefined,
    position_ms: number,
    position?: number,
  ) {
    const response = await this.auth.request(
      `https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(deviceId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          context
            ? {
                context_uri: context,
                offset: position === undefined ? { uri } : { position },
                position_ms,
              }
            : { uris: uris ?? [uri], position_ms },
        ),
      },
    );
    this.log.record('Play request HTTP ' + response.status);
    return response;
  }

  private async startTrack(
    track: SpotifyTrack,
    index: number,
    retryUntil: number | undefined,
    recovered: boolean,
  ) {
    const retry = retryUntil !== undefined;
    const player = this.browserPlayer;
    const deviceId = this.browserDeviceId();
    const playlist = this.selectedPlaylist();
    const entries = this.daily();
    if (!player || !deviceId || (!playlist && !entries)) return;
    let undo: (() => void) | undefined;
    this.browserPlayerStatus.set('');
    try {
      // Only a real tap can unlock audio on iOS. After reload send the
      // request directly and retain a one-tap fallback until playback is observed.
      if (!recovered) {
        this.log.record('Playback requested · activating audio');
        await player.activateElement();
      }
      if (player !== this.browserPlayer || this.tracks()[index] !== track) return;
      if (retryUntil !== undefined) {
        const valid = () =>
          player === this.browserPlayer &&
          this.browserDeviceId() === deviceId &&
          this.tracks()[index] === track &&
          this.auth.connected() &&
          document.visibilityState === 'visible' &&
          Date.now() < retryUntil;
        this.browserPlayerStatus.set('Checking Spotify device…');
        const ready = await this.prepareReplacement(deviceId, valid);
        if (!valid()) {
          this.log.record('Cancelled stale play retry');
          if (this.browserPlayerStatus() === 'Checking Spotify device…')
            this.browserPlayerStatus.set('');
          return;
        }
        // Only a completed series of successful device checks proves absence.
        // A recovered request cannot enter the replacement path again.
        if (ready === 'missing' && navigator.onLine) {
          this.log.record('Replacement still missing · reloading once');
          this.reloadForTrack(index);
          return;
        }
        if (ready !== true) throw new Error('Replacement device unavailable');
        this.browserPlayerStatus.set('');
      }
      this.log.record(
        recovered ? 'Sending recovered play request' : 'Audio activated · sending play request',
      );
      if (entries) undo = this.history()?.startQueue(entries, index);
      const response = await this.sendPlay(
        deviceId,
        track.uri!,
        playlist?.uri,
        entries?.slice(index).map((entry) => entry.uri),
        0,
        track.position,
      );
      if (response.ok && player === this.browserPlayer) {
        this.backgrounded = false;
        this.freshStart.set(null);
      }
      if (!response.ok) {
        if (recovered) {
          undo?.();
          this.log.record('Recovered request rejected · waiting for tap');
          return;
        }
        if (response.status === 404) {
          // Never store Spotify's raw message, which can contain identifiers.
          const body = await response.json().catch(() => null);
          const reason = body?.error?.reason;
          const message = body?.error?.message;
          const deviceError =
            reason === 'NO_ACTIVE_DEVICE' ||
            (typeof message === 'string' && /device/i.test(message));
          this.log.record(
            deviceError ? 'Play 404: device error' : 'Play 404: unspecified resource',
          );
          if (
            deviceError &&
            !retry &&
            this.backgrounded &&
            player === this.browserPlayer &&
            this.tracks()[index] === track &&
            this.auth.connected() &&
            document.visibilityState === 'visible' &&
            navigator.onLine
          ) {
            undo?.();
            this.log.record('Device rejected after wake · reloading once');
            this.reloadForTrack(index);
            return;
          }
        }
        if (response.status === 404 && !retry && player === this.browserPlayer) {
          // The SDK can still report ready after Spotify has dropped the device.
          // Retry only this explicit rejection, never an ambiguous network failure.
          undo?.();
          if (this.tracks()[index] !== track || !this.auth.connected()) return;
          this.log.record('Play 404 · replacing device for one retry');
          this.pendingPlay = { index, expires: Date.now() + 20000 };
          this.browserDeviceId.set(null);
          return;
        }
        throw new Error(`Playback failed (${response.status}). Tap the track to retry.`);
      }
    } catch (error) {
      this.log.record(retry ? 'Play retry failed' : 'Playback request failed');
      undo?.();
      if (player !== this.browserPlayer || this.tracks()[index] !== track) return;
      if (retry) {
        this.browserDeviceId.set(null);
        this.offerReload.set(true);
        this.browserPlayerStatus.set('Playback retry failed. Reconnect or reload the app.');
      } else {
        this.browserPlayerStatus.set(String(error));
      }
    }
  }

  // Ask the SDK to toggle its actual state, even if the icon is one event behind.
  async togglePlayback() {
    if (this.savingMove()) return;
    const fresh = this.freshStart();
    if (fresh === 'choose') {
      this.playlistStatus.set('Select a track to start playback.');
      return;
    }
    if (this.autoplayAttempt?.blocked) {
      await this.playTrack(this.autoplayAttempt.index);
      return;
    }
    const player = this.browserPlayer;
    if (!player || this.toggling() || this.startingPlayback()) return;
    this.log.record('Toggle requested');
    this.toggling.set(true);
    this.playbackRevision++;
    try {
      await player.activateElement();
      if (player !== this.browserPlayer) return;
      // A newly loaded player has nothing to toggle. Only a deliberate Play
      // tap restores the previous queue; tapping a tile still starts at zero.
      const resume = this.resumeAfterReload;
      const device = this.browserDeviceId();
      if (fresh) {
        if (!device) return;
        const response = await this.sendPlay(
          device,
          fresh.uri,
          fresh.context,
          undefined,
          0,
          fresh.position,
        );
        if (!response.ok) throw new Error(`Could not start updated playlist (${response.status}).`);
        if (player !== this.browserPlayer) return;
        if (this.selectedPlaylist()?.uri === fresh.context) {
          const index = this.tracks().findIndex(
            (t) => t.position === fresh.position && t.uri === fresh.uri,
          );
          if (index >= 0) this.selectedIndex.set(index);
        }
        this.freshStart.set(null);
        this.resumeAfterReload = undefined;
        this.browserPlayerStatus.set('');
        return;
      }
      if (resume && device && !this.browserPlaying()) {
        this.log.record('Play restoring paused track on fresh device');
        if (!resume.context) await this.historyReady;
        if (player !== this.browserPlayer || resume !== this.resumeAfterReload) return;
        const uris = resume.context ? undefined : this.history()?.remainingQueue(resume.uri);
        const response = await this.sendPlay(
          device,
          resume.uri,
          resume.context,
          uris,
          resume.position,
        );
        if (player !== this.browserPlayer) return;
        if (!response.ok)
          throw new Error(`Could not resume playback (${response.status}). Tap a track to play.`);
        this.resumeAfterReload = undefined;
        this.browserPlayerStatus.set('');
        return;
      }
      await player.togglePlay();
      this.log.record('SDK toggle resolved');
      if (player !== this.browserPlayer) return;
      this.browserPlayerStatus.set('');
      const revision = this.playbackRevision;
      const state = await player.getCurrentState();
      if (state && player === this.browserPlayer && revision === this.playbackRevision) {
        this.browserPlaying.set(!state.paused);
        this.rememberPosition(
          state.track_window?.current_track,
          state.context?.uri,
          state.position,
        );
      }
    } catch (error) {
      this.log.record('SDK toggle failed');
      if (player === this.browserPlayer) this.browserPlayerStatus.set(String(error));
    } finally {
      this.toggling.set(false);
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
