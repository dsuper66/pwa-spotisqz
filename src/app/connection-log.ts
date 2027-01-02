import { Injectable, computed, signal } from '@angular/core';

const storageKey = 'spotisqz-connection-log';
const limit = 1000;

@Injectable({ providedIn: 'root' })
export class ConnectionLog {
  readonly limit = limit;
  readonly lines = signal(this.restore());
  readonly display = computed(() => [...this.lines()].reverse().join('\n'));
  private lastPoll = '';
  private stopped = false;

  // A new sign-in loads a new app instance. Ignore late callbacks in this one.
  stopAndClear() {
    this.stopped = true;
    this.clear();
    if (localStorage.getItem(storageKey) !== null) throw new Error('Log was not cleared');
  }

  private restore(): string[] {
    try {
      const data = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
      if (Array.isArray(data)) return data.filter((line) => typeof line === 'string').slice(-limit);
    } catch {
      // Storage may be unavailable. Keep the current session readable.
    }
    return [];
  }

  // Only pass diagnostic labels and status codes. Never log URLs, SDK payloads,
  // exception messages, account details or credentials.
  record(event: string) {
    if (this.stopped) return;
    const now = new Date();
    const stamp = now.toLocaleString(undefined, { hour12: false });
    this.lines.update((lines) => [...lines, stamp + '  ' + event].slice(-limit));
    try {
      localStorage.setItem(storageKey, JSON.stringify(this.lines()));
    } catch {
      // Diagnostics should never interrupt playback.
    }
  }

  // The first poll after waking is useful even if the device hasn't changed.
  expectPoll() {
    this.lastPoll = '';
  }

  // Avoid filling the log with the same two-second poll.
  poll(status: string) {
    if (status === this.lastPoll) return;
    this.lastPoll = status;
    this.record('Playback poll: ' + status);
  }

  clear() {
    this.lastPoll = '';
    this.lines.set([]);
    try {
      localStorage.removeItem(storageKey);
    } catch {
      /* Memory only. */
    }
  }
}
