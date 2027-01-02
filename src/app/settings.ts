import { Component, ElementRef, input, output, signal, viewChild } from '@angular/core';
import { version } from '../../package.json';

@Component({
  selector: 'app-settings',
  template: `
    <dialog #panel aria-labelledby="settings-heading" (cancel)="cancel($event)">
      @if (deleting()) {
        <h2 id="settings-heading">Deleting local data…</h2>
        <p role="status">{{ message() }}</p>
      } @else if (confirming() && connected()) {
        <h2 id="settings-heading">Disconnect and delete local data?</h2>
        <p>
          This permanently deletes listening history and saved account data for
          {{ username() || 'this Spotify account' }} in this browser. It also clears the shared
          connection log and disconnects this browser player.
        </p>
        <p>
          Spotify playlists and other accounts’ histories stay unchanged. This does not revoke
          Spotify authorization.
        </p>
        <p role="alert">{{ message() }}</p>
        <div class="actions">
          <button (click)="confirming.set(false)">Cancel</button>
          <button class="danger" (click)="remove.emit()">Delete</button>
        </div>
      } @else {
        <button class="back" [disabled]="refreshing()" (click)="close()">Back</button>
        <h2 id="settings-heading">Settings</h2>
        @if (connected()) {
          <button [disabled]="!canRefresh()" (click)="refresh.emit()">Refresh playlists</button>
          <div role="status">
            @if (refreshing()) {
              <p>Refreshing playlists…</p>
            } @else if (refreshMessage()) {
              <p>{{ refreshMessage() }}</p>
            }
          </div>
        }
        <button (click)="showLog.emit()">Log</button>
        <a href="/privacy.html" (click)="openPrivacy($event)">Privacy policy</a>
        @if (connected()) {
          <button class="logout" (click)="signOut.emit()">Log out</button>
          <p>Log out keeps listening history on this device.</p>
          <button class="danger" (click)="confirming.set(true)">
            Disconnect and delete local data…
          </button>
        }
        <p>
          To revoke authorization, sign in to
          <a href="https://www.spotify.com/account/apps/" target="_blank" rel="noopener noreferrer"
            >Spotify’s Apps page</a
          >
          and choose <strong>Remove Access</strong> for SpotiSqz.
        </p>
        <h3>About</h3>
        <p>SpotiSqz · Version {{ version }}</p>
      }
    </dialog>
    <dialog #privacy class="policy" aria-label="Privacy policy">
      <button (click)="privacy.close()">Close</button>
      <iframe src="/privacy.html#embedded" title="SpotiSqz privacy policy" loading="lazy"></iframe>
    </dialog>
  `,
  styles: `
    dialog {
      box-sizing: border-box;
      width: min(94vw, 400px);
      max-height: 90dvh;
      padding: 16px;
      border: 1px solid #8ba8bf;
      border-radius: 10px;
      color: #17212b;
    }
    .policy {
      width: min(96vw, 680px);
      padding: 0;
    }
    .policy button {
      width: auto;
      margin: 6px 12px 6px auto;
      padding-inline: 16px;
    }
    iframe {
      display: block;
      width: 100%;
      height: calc(88dvh - 56px);
      border: 0;
    }
    dialog::backdrop {
      background: #17212b66;
    }
    h2 {
      margin: 6px 0 16px;
      font-size: 20px;
    }
    h3 {
      font-size: 16px;
      margin-bottom: 4px;
    }
    p {
      font-size: 14px;
      line-height: 1.45;
      margin: 6px 0 12px;
      overflow-wrap: anywhere;
    }
    button,
    dialog > a {
      display: flex;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      width: 100%;
      min-height: 44px;
      margin: 6px 0;
      padding: 8px;
      font: inherit;
    }
    a {
      color: #174e77;
    }
    .back {
      float: right;
      width: auto;
      margin: -6px 0 0;
    }
    .actions {
      display: flex;
      gap: 8px;
    }
    .danger {
      color: #92221a;
    }
  `,
})
export class Settings {
  readonly version = version;
  connected = input.required<boolean>();
  username = input.required<string>();
  deleting = input.required<boolean>();
  message = input.required<string>();
  refreshing = input(false);
  canRefresh = input(false);
  refreshMessage = input('');
  refresh = output<void>();
  signOut = output<void>();
  remove = output<void>();
  showLog = output<void>();
  confirming = signal(false);
  private panel = viewChild.required<ElementRef<HTMLDialogElement>>('panel');

  private privacy = viewChild.required<ElementRef<HTMLDialogElement>>('privacy');

  openPrivacy(event: MouseEvent) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    this.privacy().nativeElement.showModal();
  }

  open() {
    this.confirming.set(false);
    this.panel().nativeElement.showModal();
  }

  close() {
    this.confirming.set(false);
    const panel = this.panel().nativeElement;
    if (panel.open) panel.close();
  }

  cancel(event: Event) {
    if (this.deleting() || this.confirming() || this.refreshing()) {
      event.preventDefault();
      this.confirming.set(false);
    }
  }
}
