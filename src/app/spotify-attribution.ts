import { Component, computed, input } from '@angular/core';
import type { SpotifyPlaylist, SpotifyTrack } from './spotify-api.service';

// SDK observations and older local history may only have the Spotify URI.
function spotifyUrl(item: SpotifyTrack) {
  const supplied = item.external_urls?.spotify;
  if (supplied && /^https:\/\/open\.spotify\.com\//i.test(supplied)) return supplied;
  const match = item.uri?.match(/^spotify:(track|episode|playlist):([a-zA-Z0-9]+)$/);
  return match ? `https://open.spotify.com/${match[1]}/${match[2]}` : null;
}

@Component({
  selector: 'app-spotify-attribution',
  template: `
    <img src="spotify-full-green.svg" width="80" alt="Spotify" />
    @if (links().length) {
      <span>Open</span>
    }
    @for (link of links(); track link.kind) {
      <a
        [href]="link.url"
        target="_blank"
        rel="noopener noreferrer"
        [attr.aria-label]="
          'Open in Spotify — ' + link.kind + ': ' + link.title + ' (external link)'
        "
        [title]="link.title"
      >
        <strong
          >{{ link.kind }}
          <svg
            aria-hidden="true"
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
          >
            <path d="M7 3H2v11h11V9 M9 2h5v5 M14 2L7 9" />
          </svg>
        </strong>
      </a>
    } @empty {
      <a
        href="https://open.spotify.com/"
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Open Spotify (external link)"
        >Open</a
      >
    }
  `,
  styles: `
    :host {
      display: flex;
      flex: none;
      align-items: center;
      justify-content: center;
      flex-wrap: wrap;
      background: white;
      color: #17212b;
      font:
        12px/1.35 system-ui,
        sans-serif;
      white-space: nowrap;
    }
    /* Unmodified Full_Logo_Green_RGB.svg from Spotify's design asset pack.
       At 80px wide it is 22px tall. Reserve half its height on every side. */
    img {
      flex: none;
      padding: 11px;
    }
    a {
      display: grid;
      place-content: center;
      text-align: center;
      min-height: 44px;
      padding-inline: 5px;
      color: #174e77;
      text-underline-offset: 2px;
    }
    strong {
      display: flex;
      align-items: center;
      gap: 3px;
    }
    @media (max-width: 355px) {
      img {
        width: 72px;
        padding: 10px;
      }
      a {
        padding-inline: 3px;
      }
    }
  `,
})
export class SpotifyAttribution {
  playlist = input<SpotifyPlaylist | null>(null);
  track = input<SpotifyTrack | null>(null);

  links = computed(() => {
    const playlist = this.playlist();
    const track = this.track();
    const links = [];
    if (playlist) {
      const url = spotifyUrl(playlist);
      if (url) links.push({ kind: 'Playlist', title: playlist.name, url });
    }
    if (track) {
      const url = spotifyUrl(track);
      if (url)
        links.push({
          kind: track.uri?.startsWith('spotify:episode:') ? 'Episode' : 'Track',
          title: [track.name, track.artist].filter(Boolean).join(' — '),
          url,
        });
    }
    return links;
  });
}
