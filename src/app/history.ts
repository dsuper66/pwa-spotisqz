import { signal } from '@angular/core';
import type { SpotifyTrack } from './spotify-api.service';

export interface Play extends SpotifyTrack {
  uri: string;
  id: string;
  album?: string;
  artwork?: string;
  albumUri?: string;
  sourceUri?: string;
  sourceName?: string;
  playedAt: number;
  day: string;
}

export interface Observation {
  track: Play;
  position: number | null;
  duration?: number;
  uid?: string;
  original?: string;
  playing: boolean;
}

interface Checkpoint {
  uri: string;
  hasSpotifyUrl?: boolean;
  position: number;
  duration?: number;
  uid?: string;
  sourceUri?: string;
  // Key of the recorded play so a later poll can fill missing SDK metadata.
  key?: IDBValidKey;
  context?: string;
}

export interface Day {
  day: string;
  count: number;
}

export function localDay(time: number) {
  const date = new Date(time);
  const pad = (n: number) => String(n).padStart(2, '0');
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
}

function request<T>(result: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    result.onsuccess = () => resolve(result.result);
    result.onerror = () => reject(result.error);
  });
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('History write aborted'));
  });
}

// Playback timestamps also change on pause and seek. Use the last observed
// position and a wrap to the beginning instead of treating timestamps as IDs.
function newPlay(last: Checkpoint | undefined, event: Observation) {
  if (!last || (last.uri !== event.track.uri && last.uri !== event.original)) return true;
  if (event.track.sourceUri && last.context && event.track.sourceUri !== last.context) return true;
  const position = event.position;
  if (position === null || position > 5000 || position >= last.position) return false;
  const nearEnd = !!last.duration && last.position >= last.duration - 5000;
  const differentEntry = event.uid && last.uid && event.uid !== last.uid;
  return (
    nearEnd || (differentEntry && last.position - position > 500) || last.position - position > 3000
  );
}

// A fixed copy of the selected day prevents replays of today from feeding
// back into the queue. Keep the original entries, including duplicate URIs.
interface DailyQueue {
  entries: Play[];
  index: number;
  first: number;
  pending: boolean;
}

export class ListeningHistory {
  readonly days = signal<Day[]>([]);
  readonly cursor = signal<{ day: string; index: number; entry: Play } | null>(null);
  private queue?: DailyQueue;

  private constructor(private db: IDBDatabase) {}

  static async deleteAccount(account: string, blocked: () => void) {
    if (!account) throw new Error('Missing Spotify account');
    // Deletion waits for active transactions and all open connections to close.
    const deletion = indexedDB.deleteDatabase('spotisqz-history-' + account);
    deletion.onblocked = blocked;
    await request(deletion);
  }

  static async open(account: string) {
    if (!account) throw new Error('Missing Spotify account');
    const opening = indexedDB.open('spotisqz-history-' + account, 1);
    opening.onupgradeneeded = () => {
      const db = opening.result;
      const plays = db.createObjectStore('plays', { autoIncrement: true });
      plays.createIndex('byDay', ['day', 'playedAt']);
      db.createObjectStore('days', { keyPath: 'day' });
      db.createObjectStore('state');
    };
    const db = await request(opening);
    db.onversionchange = () => db.close();
    const history = new ListeningHistory(db);
    const tx = db.transaction(['days', 'state']);
    const [days, queue, index] = await Promise.all([
      request<Day[]>(tx.objectStore('days').getAll()),
      request<DailyQueue | undefined>(tx.objectStore('state').get('queue')),
      request<number | undefined>(tx.objectStore('state').get('index')),
    ]);
    history.days.set(days.reverse());
    if (queue && index !== undefined) queue.index = index;
    history.queue = queue;
    return history;
  }

  close() {
    this.db.close();
  }

  read(day: string): Promise<Play[]> {
    const index = this.db.transaction('plays').objectStore('plays').index('byDay');
    return request(index.getAll(IDBKeyRange.bound([day, 0], [day, Number.MAX_SAFE_INTEGER])));
  }

  // Resume the original snapshot, not today's growing history.
  remainingQueue(uri: string) {
    const queue = this.queue;
    if (!queue || queue.pending || queue.entries[queue.index]?.uri !== uri) return;
    return queue.entries.slice(queue.index).map((entry) => entry.uri);
  }

  startQueue(entries: Play[], index: number) {
    const previous = this.queue;
    const queue = { entries, index, first: index, pending: true };
    this.queue = queue;
    return () => {
      if (this.queue === queue && queue.pending) this.queue = previous;
    };
  }

  // Match by occurrence, not just by URI. An explicit playlist/album context
  // belongs to normal playback, never to our context-free URI queue.
  private matchQueue(event: Observation, fresh: boolean) {
    const queue = this.queue;
    if (!queue) return;
    const matches = (entry: Play) => entry.uri === event.track.uri || entry.uri === event.original;
    if (event.track.sourceUri) {
      if (!queue.pending) this.queue = undefined;
      return;
    }
    let i = queue.index;
    if (queue.pending) {
      if (!matches(queue.entries[i])) return;
      if (event.playing) queue.pending = false;
    } else if (!event.playing) {
      if (!matches(queue.entries[i])) return;
    } else if (fresh || !matches(queue.entries[i])) {
      const next = queue.entries.findIndex((entry, j) => j > i && matches(entry));
      if (next >= 0) i = next;
      else if (i > queue.first && matches(queue.entries[i - 1])) i--;
      else if (!matches(queue.entries[i])) {
        this.queue = undefined;
        return;
      }
    }
    queue.index = i;
    return queue.entries[i];
  }

  // Read and update the checkpoint in the same transaction as the append.
  // Concurrent polls and SDK events are serialized even across browser tabs.
  async observe(event: Observation) {
    const tx = this.db.transaction(['plays', 'days', 'state'], 'readwrite');
    const state = tx.objectStore('state');
    const days = tx.objectStore('days');
    const done = committed(tx);
    const track = event.track;
    const lookup = state.get('last');
    let day: Day | undefined;
    let cursor: ReturnType<typeof this.cursor> = null;
    lookup.onsuccess = () => {
      const last: Checkpoint | undefined = lookup.result;
      let fresh = newPlay(last, event);
      const queue = this.queue;
      const before = queue?.index;
      const pending = queue?.pending;
      const source = this.matchQueue(event, fresh && event.playing);
      if (source && queue) {
        cursor = { day: source.day, index: queue.index, entry: source };
        if (pending && !queue.pending) {
          state.put(queue, 'queue');
          state.put(queue.index, 'index');
          // Switching from a Spotify context to the same URI in a daily queue.
          if (last?.context) fresh = true;
        } else if (before !== queue.index) state.put(queue.index, 'index');
      } else if (queue && !this.queue) state.delete('queue');

      if (!event.playing) return;
      const checkpoint: Checkpoint = {
        uri: track.uri,
        hasSpotifyUrl: !!track.external_urls?.spotify || (!fresh && !!last?.hasSpotifyUrl),
        position: event.position ?? (fresh ? 0 : (last?.position ?? 0)),
        duration: event.duration ?? (fresh ? undefined : last?.duration),
        uid: event.uid || (fresh ? undefined : last?.uid),
        context: track.sourceUri ?? (fresh ? undefined : last?.context),
        sourceUri: source?.sourceUri ?? track.sourceUri ?? (fresh ? undefined : last?.sourceUri),
        key: fresh ? undefined : last?.key,
      };
      const plays = tx.objectStore('plays');
      if (!fresh && last) {
        // The Web API can fill in context and links missing from an SDK event.
        const addSource = !last.sourceUri && track.sourceUri;
        const addLink = !last.hasSpotifyUrl && track.external_urls?.spotify;
        if (last.key !== undefined && (addSource || addLink)) {
          const saved = plays.get(last.key);
          saved.onsuccess = () => {
            const play: Play | undefined = saved.result;
            if (!play) return;
            if (addSource) {
              play.sourceUri = track.sourceUri;
              play.sourceName = track.sourceName;
            }
            if (addLink) play.external_urls = track.external_urls;
            plays.put(play, last.key);
          };
        }
        if (
          addLink ||
          last.position !== checkpoint.position ||
          last.uid !== checkpoint.uid ||
          last.sourceUri !== checkpoint.sourceUri ||
          last.context !== checkpoint.context
        ) {
          state.put(checkpoint, 'last');
        }
        return;
      }
      const play = source ? { ...source, playedAt: track.playedAt, day: track.day } : track;
      if (source && track.external_urls?.spotify) play.external_urls = track.external_urls;
      const added = plays.add(play);
      added.onsuccess = () => state.put({ ...checkpoint, key: added.result }, 'last');
      const count = days.get(track.day);
      count.onsuccess = () => {
        day = { day: track.day, count: (count.result?.count ?? 0) + 1 };
        days.put(day);
      };
    };
    await done;
    this.cursor.set(cursor);
    if (day) {
      const updated = day;
      this.days.update((list) =>
        [updated, ...list.filter((d) => d.day !== updated.day)].sort((a, b) =>
          b.day.localeCompare(a.day),
        ),
      );
    }
  }
}
