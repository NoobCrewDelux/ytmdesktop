import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { shell } from "electron";
import { SpotifyLibrary, SpotifyPlaylist, SpotifyTrack } from "~shared/spotifyimport/types";

// Public client of the open source spotify2ytmusic project, which has this loopback redirect registered.
// Set YTMD_SPOTIFY_CLIENT_ID to use your own app from developer.spotify.com instead.
const CLIENT_ID = process.env.YTMD_SPOTIFY_CLIENT_ID || "5c098bcc800e45d49e476265bc9b6934";
const SCOPE = "playlist-read-private playlist-read-collaborative user-library-read";
const PORT = 43019;
const REDIRECT_URI = `http://127.0.0.1:${PORT}/redirect`;
const API = "https://api.spotify.com/v1/";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export class CancelledError extends Error {
  constructor() {
    super("Cancelled");
  }
}

function base64Url(buffer: Buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function page(message: string) {
  return `<!DOCTYPE html><html><body style="background:#000;color:#eee;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><h2>${message}</h2></body></html>`;
}

/**
 * Sign in to Spotify in the user's browser (authorization code + PKCE) and return an access token.
 */
export async function login(signal: AbortSignal): Promise<string> {
  const verifier = base64Url(randomBytes(64));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const state = base64Url(randomBytes(16));

  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", REDIRECT_URI);
      if (url.pathname !== "/redirect" || url.searchParams.get("state") !== state) {
        response.writeHead(404).end();
        return;
      }
      const receivedCode = url.searchParams.get("code");
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(page(receivedCode ? "Connected to Spotify. You can close this tab and go back to YTMDesktop." : "Spotify login was cancelled."));
      finish(receivedCode ? null : new Error(`Spotify login failed: ${url.searchParams.get("error") ?? "unknown error"}`), receivedCode);
    });

    const timeout = setTimeout(() => finish(new Error("Spotify login timed out")), LOGIN_TIMEOUT_MS);
    const onAbort = () => finish(new CancelledError());
    signal.addEventListener("abort", onAbort);

    let finished = false;
    function finish(error: Error | null, value?: string | null) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      server.close();
      server.closeAllConnections();
      if (error) reject(error);
      else resolve(value!);
    }

    server.on("error", error => {
      const inUse = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      finish(new Error(inUse ? `Port ${PORT} is in use by another program. Close it and try again.` : String(error)));
    });
    server.listen(PORT, "127.0.0.1", () => {
      const url = new URL("https://accounts.spotify.com/authorize");
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: CLIENT_ID,
        scope: SCOPE,
        redirect_uri: REDIRECT_URI,
        code_challenge_method: "S256",
        code_challenge: challenge,
        state
      }).toString();
      shell.openExternal(url.toString());
    });
  });

  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: verifier
    }),
    signal
  });
  if (!response.ok) throw new Error(`Spotify login failed (${response.status})`);
  return (await response.json()).access_token;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

class SpotifyClient {
  constructor(
    private token: string,
    private signal: AbortSignal
  ) {}

  async get(pathOrUrl: string, params?: Record<string, string | number>): Promise<any> {
    const url = new URL(pathOrUrl.startsWith("https://") ? pathOrUrl : API + pathOrUrl);
    for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, String(value));

    for (let attempt = 0; attempt < 6; attempt++) {
      if (this.signal.aborted) throw new CancelledError();
      let response: Response;
      try {
        response = await fetch(url, { headers: { Authorization: `Bearer ${this.token}` }, signal: this.signal });
      } catch {
        // Network error: retry with back-off unless the user cancelled
        if (this.signal.aborted) throw new CancelledError();
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (response.ok) return response.json();
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get("Retry-After"));
        await sleep(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      const error = new Error(`Spotify request failed (${response.status})`) as Error & { status: number };
      error.status = response.status;
      throw error;
    }
    throw new Error("Spotify kept failing, try again later");
  }

  async paged(pathOrUrl: string, params?: Record<string, string | number>): Promise<any[]> {
    let pageData = await this.get(pathOrUrl, params);
    const items = [...pageData.items];
    while (pageData.next) {
      pageData = await this.get(pageData.next);
      items.push(...pageData.items);
    }
    return items;
  }
}

function toTrack(entry: any): SpotifyTrack | null {
  // Newer playlist endpoints use `item`, older ones (and liked songs) use `track`
  const track = entry?.item ?? entry?.track;
  if (!track || (track.type ?? "track") !== "track" || !track.name) return null; // removed tracks and podcast episodes
  const artists: string[] = (track.artists ?? []).map((a: any) => a?.name).filter(Boolean);
  return {
    id: track.id ?? `local:${artists.join("/")}:${track.name}`,
    name: track.name,
    artists,
    album: track.album?.name ?? "",
    durationMs: track.duration_ms ?? 0,
    isrc: track.external_ids?.isrc ?? null
  };
}

function toPlaylist(id: string, name: string, owner: string, entries: any[]): SpotifyPlaylist {
  return {
    id,
    name: name || "Untitled",
    owner,
    tracks: entries.map(toTrack).filter((t): t is SpotifyTrack => t !== null)
  };
}

export async function fetchLibrary(token: string, signal: AbortSignal, progress: (message: string) => void): Promise<SpotifyLibrary> {
  const spotify = new SpotifyClient(token, signal);
  const me = await spotify.get("me");

  progress("Loading liked songs…");
  const liked = await spotify.paged("me/tracks", { limit: 50 });
  const playlists: SpotifyPlaylist[] = [toPlaylist("liked", "Liked Songs", me.display_name ?? "You", liked)];

  progress("Loading playlists…");
  const summaries = await spotify.paged("me/playlists", { limit: 50 });
  for (let i = 0; i < summaries.length; i++) {
    const summary = summaries[i];
    if (!summary) continue;
    progress(`Loading playlist ${i + 1} of ${summaries.length}: ${summary.name}`);
    const reference = [summary.items, summary.tracks].find(v => v && typeof v === "object" && !Array.isArray(v));
    let entries: any[] = [];
    if (reference?.href) {
      try {
        entries = await spotify.paged(reference.href, { limit: 100 });
      } catch (error) {
        // Spotify refuses to share the songs of some playlists (e.g. ones made by Spotify)
        const status = (error as { status?: number }).status;
        if (status !== 403 && status !== 404) throw error;
      }
    }
    playlists.push(toPlaylist(summary.id, summary.name, summary.owner?.display_name ?? "", entries));
  }

  return { fetchedAt: new Date().toISOString(), user: me.display_name ?? null, playlists };
}

/**
 * Convert a playlists.json backup from spotify2ytmusic (or this importer's older format) into a library.
 */
export function libraryFromBackup(raw: any): SpotifyLibrary {
  const playlists: SpotifyPlaylist[] = (raw?.playlists ?? []).map((p: any) => {
    const id = p.id ?? (p.name === "Liked Songs" ? "liked" : p.name);
    return toPlaylist(id, p.name, p.owner?.display_name ?? (id === "liked" ? "You" : ""), Array.isArray(p.tracks) ? p.tracks : []);
  });
  return { fetchedAt: new Date().toISOString(), user: null, playlists };
}
