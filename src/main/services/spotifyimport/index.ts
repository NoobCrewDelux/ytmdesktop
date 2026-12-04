import { app, ipcMain, WebContents } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import log from "electron-log";
import Service from "../service";
import { DependencyConstructor, YTMViewStatus } from "~shared/types";
import ProtectedAPIManager, { ProtectedAPI } from "../protectedapimanager";
import YTMViewManager from "../ytmviewmanager";
import AppWindowManager from "../windowmanager";
import {
  LikedSongsMode,
  PlaylistPrivacy,
  SpotifyImportNotFound,
  SpotifyImportPhase,
  SpotifyImportPlaylistStatus,
  SpotifyImportSnapshot,
  SpotifyPlaylist,
  SpotifyTrack,
  TrackMatch,
  YTMSearchResult
} from "~shared/spotifyimport/types";
import { ACCEPT_SCORE, best, searchPlan } from "~shared/spotifyimport/match";
import { CancelledError, fetchLibrary, libraryFromBackup, login } from "./spotify";
import { ImportStore } from "./store";

const ADD_BATCH = 50;
const LIKE_DELAY_MS = 750; // keep likes at a human-ish pace so YouTube doesn't flag the account
const PLAYLIST_DESCRIPTION = "Imported from Spotify with YTMDesktop";
const BROADCAST_INTERVAL_MS = 150;

type Result<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

class PausedError extends Error {
  constructor() {
    super("Paused");
  }
}

/** YouTube Music refused the request in a way retrying won't fix (signed out, no permission). */
class NeedsUserError extends Error {}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export default class SpotifyImport extends Service {
  public static override readonly dependencies: DependencyConstructor<Service>[] = [ProtectedAPIManager, YTMViewManager, AppWindowManager];

  private store!: ImportStore;
  private api!: ProtectedAPI;

  private phase: SpotifyImportPhase = "idle";
  private message: string | null = null;
  private error: string | null = null;
  private progress = { done: 0, total: 0, current: null as string | null };
  private playlistStatus = new Map<string, SpotifyImportPlaylistStatus>();

  private connectAbort: AbortController | null = null;
  private pauseRequested = false;
  private running: Promise<void> | null = null;

  private subscribers = new Set<WebContents>();
  private broadcastTimer: NodeJS.Timeout | null = null;

  public override onPreInitialized() {}

  public override onInitialized() {
    this.api = this.getDependency(ProtectedAPIManager).createOrGetAPI("SpotifyImport");
    this.store = new ImportStore(path.join(app.getPath("userData"), "spotify-import"));
    try {
      this.store.load();
    } catch (error) {
      log.error("spotifyimport: failed to load saved import", error);
    }

    if (!this.store.library) this.phase = "idle";
    else if (this.store.state.status === "running") {
      // The app closed or crashed while importing
      this.phase = "interrupted";
      this.message = "The last import was interrupted. Resume to continue where it stopped.";
    } else if (this.store.state.status === "paused") this.phase = "paused";
    else if (this.store.state.status === "done") this.phase = "done";
    else this.phase = "ready";
    this.recomputeProgress();

    ipcMain.on("spotifyImport:subscribe", event => {
      const contents = event.sender;
      if (!this.subscribers.has(contents)) {
        this.subscribers.add(contents);
        contents.once("destroyed", () => this.subscribers.delete(contents));
      }
      contents.send("spotifyImport:state", this.snapshot());
    });
    ipcMain.handle("spotifyImport:connectSpotify", () => this.connectSpotify());
    ipcMain.handle("spotifyImport:cancelConnect", () => this.connectAbort?.abort());
    ipcMain.handle("spotifyImport:loadBackup", (_event, filePath: string) => this.loadBackup(filePath));
    ipcMain.handle("spotifyImport:setSelection", (_event, ids: string[]) => this.setSelection(ids));
    ipcMain.handle("spotifyImport:setOptions", (_event, privacy: PlaylistPrivacy, likedSongsMode: LikedSongsMode) =>
      this.setOptions(privacy, likedSongsMode)
    );
    ipcMain.handle("spotifyImport:start", () => this.start());
    ipcMain.handle("spotifyImport:pause", () => this.pause());
    ipcMain.handle("spotifyImport:startOver", () => this.startOver());
    ipcMain.handle("spotifyImport:retryNotFound", () => this.retryNotFound());
    ipcMain.handle("spotifyImport:getNotFound", () => this.notFound());
    ipcMain.handle("spotifyImport:openSearch", (_event, query: string) => this.openSearch(query));

    log.info("SpotifyImport initialized");
  }

  public override onPostInitialized() {}

  public override onTerminated() {
    // Leaving status as "running" on purpose: the next launch offers to resume
    this.pauseRequested = true;
    this.store?.close();
  }

  //#region State reporting
  private snapshot(): SpotifyImportSnapshot {
    const library = this.store.library;
    const selected = this.selectedIds();
    let notFoundTotal = 0;
    const playlists = (library?.playlists ?? []).map(p => {
      let matched = 0;
      let notFound = 0;
      for (const t of p.tracks) {
        const m = this.store.matches.get(t.id);
        if (!m) continue;
        if (m.videoId) matched++;
        else notFound++;
      }
      if (selected.includes(p.id)) notFoundTotal += notFound;
      const written =
        p.id === "liked" && this.store.state.options.likedSongsMode === "like"
          ? p.tracks.filter(t => {
              const id = this.store.matches.get(t.id)?.videoId;
              return id && this.store.liked.has(id);
            }).length
          : (this.store.added.get(p.id)?.size ?? 0);
      const status: SpotifyImportPlaylistStatus = this.store.done.has(p.id) ? "done" : (this.playlistStatus.get(p.id) ?? "pending");
      return { id: p.id, name: p.name, owner: p.owner, trackCount: p.tracks.length, status, matched, notFound, written };
    });
    return {
      phase: this.phase,
      message: this.message,
      error: this.error,
      user: library?.user ?? null,
      fetchedAt: library?.fetchedAt ?? null,
      playlists,
      selected,
      options: this.store.state.options,
      progress: this.progress,
      notFoundTotal
    };
  }

  /** Coalesces updates so a fast import doesn't flood the settings window. */
  private broadcast(immediate = false) {
    const send = () => {
      this.broadcastTimer = null;
      const snapshot = this.snapshot();
      for (const contents of this.subscribers) {
        if (!contents.isDestroyed()) contents.send("spotifyImport:state", snapshot);
      }
    };
    if (immediate) {
      if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
      send();
    } else if (!this.broadcastTimer) {
      this.broadcastTimer = setTimeout(send, BROADCAST_INTERVAL_MS);
    }
  }

  private setPhase(phase: SpotifyImportPhase, message: string | null = null, error: string | null = null) {
    this.phase = phase;
    this.message = message;
    this.error = error;
    this.broadcast(true);
  }
  //#endregion

  //#region Library
  private selectedIds(): string[] {
    const library = this.store.library;
    if (!library) return [];
    const withTracks = library.playlists.filter(p => p.tracks.length > 0).map(p => p.id);
    const saved = this.store.state.selected;
    return saved === null ? withTracks : saved.filter(id => withTracks.includes(id));
  }

  private assertIdle() {
    if (this.running || this.connectAbort) throw new Error("An import is already in progress");
  }

  private async connectSpotify() {
    this.assertIdle();
    this.connectAbort = new AbortController();
    const signal = this.connectAbort.signal;
    try {
      this.setPhase("connecting", "Approve access in the browser window that just opened…");
      const token = await login(signal);
      this.setPhase("fetching", "Downloading your Spotify library…");
      const library = await fetchLibrary(token, signal, message => {
        this.message = message;
        this.broadcast();
      });
      this.store.saveLibrary(library);
      this.afterLibraryChanged("Spotify library loaded");
    } catch (error) {
      if (error instanceof CancelledError) this.setPhase(this.store.library ? "ready" : "idle");
      else {
        log.error("spotifyimport: connect failed", error);
        this.setPhase(this.store.library ? "ready" : "idle", null, String((error as Error).message ?? error));
      }
    } finally {
      this.connectAbort = null;
      this.broadcast(true);
    }
  }

  private async loadBackup(filePath: string) {
    this.assertIdle();
    try {
      const raw = JSON.parse(await fs.readFile(filePath, "utf8"));
      const library = libraryFromBackup(raw);
      if (library.playlists.length === 0) throw new Error("No playlists found in that file");
      this.store.saveLibrary(library);
      this.afterLibraryChanged(`Loaded ${library.playlists.length} playlists from ${path.basename(filePath)}`);
    } catch (error) {
      this.setPhase(this.phase, null, `Couldn't read that file: ${(error as Error).message}`);
    }
  }

  private afterLibraryChanged(message: string) {
    const keepProgress = this.store.state.status === "running" || this.store.state.status === "paused";
    this.recomputeProgress();
    this.setPhase(keepProgress ? "paused" : "ready", message);
  }

  private setSelection(ids: string[]) {
    if (this.running) return;
    this.store.state.selected = ids;
    this.store.saveState();
    this.recomputeProgress();
    this.broadcast(true);
  }

  private setOptions(privacy: PlaylistPrivacy, likedSongsMode: LikedSongsMode) {
    if (this.running) return;
    this.store.state.options = { privacy, likedSongsMode };
    this.store.saveState();
    this.broadcast(true);
  }
  //#endregion

  //#region Running
  private selectedPlaylists(): SpotifyPlaylist[] {
    const ids = new Set(this.selectedIds());
    return (this.store.library?.playlists ?? []).filter(p => ids.has(p.id));
  }

  /** Every track counts twice: once for matching, once for being written (or skipped if not found). */
  private recomputeProgress() {
    const playlists = this.selectedPlaylists();
    let total = 0;
    let done = 0;
    for (const p of playlists) {
      total += p.tracks.length * 2;
      if (this.store.done.has(p.id)) {
        done += p.tracks.length * 2;
        continue;
      }
      for (const t of p.tracks) {
        const m = this.store.matches.get(t.id);
        if (!m) continue;
        done++;
        if (!m.videoId) done++;
        else if (p.id === "liked" && this.store.state.options.likedSongsMode === "like" ? this.store.liked.has(m.videoId) : this.store.added.get(p.id)?.has(m.videoId)) done++;
      }
    }
    this.progress = { done, total, current: this.progress.current };
  }

  private start() {
    this.assertIdle();
    if (!this.store.library) throw new Error("Load your Spotify library first");
    this.pauseRequested = false;
    this.running = this.run().finally(() => {
      this.running = null;
      this.broadcast(true);
    });
  }

  private pause() {
    if (!this.running) return;
    this.pauseRequested = true;
    this.setPhase("pausing", "Pausing after the current song…");
  }

  private startOver() {
    this.assertIdle();
    this.store.resetProgress();
    this.playlistStatus.clear();
    this.recomputeProgress();
    this.setPhase(this.store.library ? "ready" : "idle", "Progress cleared. Songs already matched are remembered.");
  }

  private retryNotFound() {
    this.assertIdle();
    this.store.forgetNotFound();
    if (this.store.state.status === "done") this.store.setStatus("paused");
    this.playlistStatus.clear();
    this.recomputeProgress();
    this.setPhase("paused", "Songs that weren't found will be searched again when you resume.");
  }

  private checkPause() {
    if (this.pauseRequested) throw new PausedError();
  }

  private async run() {
    this.store.setStatus("running");
    this.recomputeProgress();
    this.setPhase("running", "Starting…");

    this.signedInChecked = false;
    try {
      await this.waitForYtm();
      this.setPhase("running");

      const remaining = this.selectedPlaylists().filter(p => !this.store.done.has(p.id));

      // Pass 1: match everything. This is the slow part and only needs searches, which work while signed out.
      for (const playlist of remaining) await this.matchPlaylist(playlist);

      // Pass 2: write to YouTube Music
      for (const playlist of remaining) await this.writePlaylistToYtm(playlist);

      this.store.setStatus("done");
      this.progress.current = null;
      const notFound = this.snapshot().notFoundTotal;
      this.setPhase("done", notFound ? `Import finished. ${notFound} songs weren't found on YouTube Music.` : "Import finished.");
    } catch (error) {
      this.progress.current = null;
      if (error instanceof PausedError) {
        this.store.setStatus("paused");
        this.setPhase("paused", "Paused. Everything so far is saved.");
      } else if (error instanceof NeedsUserError) {
        this.store.setStatus("paused");
        this.setPhase("paused", null, error.message);
      } else {
        log.error("spotifyimport: run failed", error);
        this.store.setStatus("paused");
        this.setPhase("paused", null, `Stopped because of an error: ${(error as Error).message ?? error}. Resume to try again.`);
      }
    }
  }

  /** Cached matches are reused, so a resume only searches what's left. */
  private async matchPlaylist(playlist: SpotifyPlaylist) {
    if (playlist.tracks.every(t => this.store.matches.has(t.id))) return;
    this.playlistStatus.set(playlist.id, "matching");
    for (const track of playlist.tracks) {
      this.checkPause();
      if (this.store.matches.has(track.id)) continue;
      this.progress.current = `${playlist.name} · Matching “${track.name}”`;
      this.broadcast();
      const match = await this.matchTrack(track);
      this.store.addMatch(track.id, match);
      this.progress.done++;
      if (!match.videoId) this.progress.done++; // nothing to write for it
      this.broadcast();
    }
    this.playlistStatus.set(playlist.id, "pending");
    this.broadcast(true);
  }

  private async writePlaylistToYtm(playlist: SpotifyPlaylist) {
    const videoIds = [...new Set(playlist.tracks.map(t => this.store.matches.get(t.id)?.videoId).filter((id): id is string => !!id))];

    await this.ensureSignedIn();
    this.playlistStatus.set(playlist.id, "writing");
    if (playlist.id === "liked" && this.store.state.options.likedSongsMode === "like") await this.likeSongs(playlist, videoIds);
    else await this.writePlaylist(playlist, videoIds);

    this.store.record({ e: "done", pl: playlist.id });
    this.playlistStatus.set(playlist.id, "done");
    this.recomputeProgress();
    this.broadcast(true);
  }

  private async matchTrack(track: SpotifyTrack): Promise<TrackMatch> {
    let top: { score: number; result: YTMSearchResult | null } = { score: 0, result: null };
    for (const step of searchPlan(track)) {
      const results = await this.call<YTMSearchResult[]>("search", step.query, step.kind);
      const candidate = best(track, results, step.byIsrc);
      if (candidate.score > top.score) top = candidate;
      if (top.score >= step.goodEnough) break;
    }
    const found = top.result !== null && top.score >= ACCEPT_SCORE;
    return {
      videoId: found ? top.result!.videoId : null,
      title: top.result?.title ?? null,
      artist: top.result ? top.result.artists.join(", ") : null,
      score: top.score
    };
  }

  private async writePlaylist(playlist: SpotifyPlaylist, videoIds: string[]) {
    let ytId = this.store.created.get(playlist.id);

    // Crash between "create" being sent and its result being saved: find the playlist it made instead of making another
    if (!ytId && this.store.creating.has(playlist.id)) {
      const { title, existing } = this.store.creating.get(playlist.id)!;
      if (existing !== null) {
        const library = await this.call<{ playlistId: string; title: string }[]>("libraryPlaylists").catch(() => []);
        const fresh = library.filter(p => p.title === title && !existing.includes(p.playlistId));
        if (fresh.length === 1) {
          ytId = fresh[0].playlistId;
          this.store.record({ e: "created", pl: playlist.id, yt: ytId });
          log.info(`spotifyimport: recovered interrupted playlist creation for '${title}'`);
        }
      }
    }

    if (!ytId) {
      this.checkPause();
      const title = playlist.name.slice(0, 150);
      // Remember which playlists already have this title so a crash right after creating can be recovered
      const existing = await this.call<{ playlistId: string; title: string }[]>("libraryPlaylists")
        .then(list => list.filter(p => p.title === title).map(p => p.playlistId))
        .catch(() => null);
      this.store.record({ e: "creating", pl: playlist.id, title, existing });
      this.progress.current = `${playlist.name} · Creating playlist`;
      this.broadcast();
      ytId = await this.call<string>("createPlaylist", title, PLAYLIST_DESCRIPTION, this.store.state.options.privacy);
      this.store.record({ e: "created", pl: playlist.id, yt: ytId });
    }

    const alreadyAdded = this.store.added.get(playlist.id) ?? new Set<string>();
    const toAdd = videoIds.filter(id => !alreadyAdded.has(id));
    for (let i = 0; i < toAdd.length; i += ADD_BATCH) {
      this.checkPause();
      const batch = toAdd.slice(i, i + ADD_BATCH);
      this.progress.current = `${playlist.name} · Adding songs ${Math.min(i + ADD_BATCH, toAdd.length)} of ${toAdd.length}`;
      await this.call<boolean>("addToPlaylist", ytId, batch);
      this.store.record({ e: "added", pl: playlist.id, ids: batch });
      this.progress.done += batch.length;
      this.broadcast();
    }
  }

  private async likeSongs(playlist: SpotifyPlaylist, videoIds: string[]) {
    // Spotify lists the newest first. Like the oldest first so the newest end up at the top of Liked Music.
    const toLike = videoIds.filter(id => !this.store.liked.has(id)).reverse();
    for (let i = 0; i < toLike.length; i++) {
      this.checkPause();
      this.progress.current = `${playlist.name} · Liking ${i + 1} of ${toLike.length}`;
      await this.call<boolean>("like", toLike[i]);
      this.store.record({ e: "liked", ids: [toLike[i]] });
      this.progress.done++;
      this.broadcast();
      await sleep(LIKE_DELAY_MS);
    }
  }
  //#endregion

  //#region YTM calls
  private signedInChecked = false;

  private async ensureSignedIn() {
    if (this.signedInChecked) return;
    const status = await this.call<{ signedIn: boolean }>("status");
    if (!status.signedIn) throw new NeedsUserError("All songs are matched. Sign in to YouTube Music in the main window, then resume to copy them.");
    this.signedInChecked = true;
  }

  private async waitForYtm() {
    const ytmViewManager = this.getDependency(YTMViewManager);
    while (ytmViewManager.status !== YTMViewStatus.Ready) {
      this.checkPause();
      this.progress.current = "Waiting for YouTube Music to load…";
      this.broadcast();
      await sleep(1000);
    }
  }

  /**
   * Calls a handler in the YTM page. Temporary problems (offline, rate limits, the page reloading) are retried with
   * back-off for several minutes; problems the user has to fix stop the run so it can be resumed later.
   */
  private async call<T>(name: string, ...args: unknown[]): Promise<T> {
    let lastError = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      this.checkPause();
      await this.waitForYtm();
      let result: Result<T> | undefined;
      try {
        [result] = (await this.api.invokeMessage(name, ...args)) as [Result<T>];
      } catch {
        lastError = "YouTube Music didn't respond";
      }
      if (result?.ok) return result.value;
      if (result && !result.ok) {
        if (result.status === 401 || result.status === 403) {
          throw new NeedsUserError("YouTube Music says you're signed out. Sign in in the main window, then resume.");
        }
        if (result.status === 400 || result.status === 404) throw new Error(`YouTube Music rejected the request: ${result.message}`);
        lastError = result.status === 0 ? "No connection to YouTube Music" : `YouTube Music error ${result.status}`;
      }
      const delay = Math.min(60_000, 2000 * 2 ** attempt);
      log.warn(`spotifyimport: ${name} failed (${lastError}), retrying in ${delay / 1000}s`);
      this.message = `${lastError}. Retrying…`;
      this.broadcast();
      for (let waited = 0; waited < delay; waited += 500) {
        this.checkPause();
        await sleep(500);
      }
    }
    throw new Error(lastError || "YouTube Music kept failing");
  }
  //#endregion

  //#region Not found
  private notFound(): SpotifyImportNotFound[] {
    const list: SpotifyImportNotFound[] = [];
    for (const playlist of this.selectedPlaylists()) {
      for (const track of playlist.tracks) {
        const m = this.store.matches.get(track.id);
        if (m && !m.videoId) {
          list.push({ playlist: playlist.name, name: track.name, artists: track.artists.join(", "), album: track.album, guess: m.title });
        }
      }
    }
    return list;
  }

  private async openSearch(query: string) {
    const windowManager = this.getDependency(AppWindowManager);
    if (windowManager.hasWindow("Main")) windowManager.getWindow("Main").showAndFocus();
    await this.api.invokeMessage("openSearch", String(query).slice(0, 300)).catch(() => undefined);
  }
  //#endregion
}
