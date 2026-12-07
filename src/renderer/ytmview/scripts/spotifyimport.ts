// Spotify import: YouTube Music requests made from inside the YTM page (see ./innertube).
//
// The main process drives the import and calls these handlers through the ProtectedAPI channel. Each handler
// returns a single result object; failures are returned (not thrown) so the main process can decide what to do.

import protectedapimanager from "./protectedapimanager";
import { innertube, type Result } from "./innertube";
import { parseLibraryPlaylists, parseSearchResponse, SEARCH_PARAMS } from "~shared/spotifyimport/ytmparse";

declare const ytcfg: { get(key: string): any };

function map<T, U>(result: Result<T>, fn: (value: T) => U): Result<U> {
  return result.ok ? { ok: true, value: fn(result.value) } : result;
}

function argsOf(event: Event): unknown[] {
  return (event as CustomEvent<{ args: unknown[] }>).detail.args;
}

export default function initSpotifyImport() {
  const api = protectedapimanager.createOrGetAPI("SpotifyImport");

  api.handleMessage("status", async () => {
    const signedIn = Boolean(ytcfg.get("LOGGED_IN"));
    return [{ ok: true, value: { signedIn } }];
  });

  api.handleMessage("search", async (event: Event) => {
    const [query, kind] = argsOf(event) as [string, "songs" | "videos"];
    const result = await innertube("search", { query, params: SEARCH_PARAMS[kind] });
    return [map(result, response => parseSearchResponse(response, kind === "songs" ? "song" : "video"))];
  });

  api.handleMessage("like", async (event: Event) => {
    const [videoId] = argsOf(event) as [string];
    return [map(await innertube("like/like", { target: { videoId } }), () => true)];
  });

  api.handleMessage("createPlaylist", async (event: Event) => {
    const [title, description, privacyStatus] = argsOf(event) as [string, string, string];
    const result = await innertube<{ playlistId?: string }>("playlist/create", { title, description, privacyStatus });
    if (result.ok && !result.value.playlistId) return [{ ok: false, status: 500, message: "No playlist id returned" }];
    return [map(result, response => response.playlistId)];
  });

  api.handleMessage("addToPlaylist", async (event: Event) => {
    const [playlistId, videoIds] = argsOf(event) as [string, string[]];
    const result = await innertube<{ status?: string }>("browse/edit_playlist", {
      playlistId,
      // DEDUPE_OPTION_SKIP makes re-sending a batch harmless, which is what lets an interrupted import resume safely
      actions: videoIds.map(addedVideoId => ({ action: "ACTION_ADD_VIDEO", addedVideoId, dedupeOption: "DEDUPE_OPTION_SKIP" }))
    });
    if (result.ok && result.value.status && result.value.status !== "STATUS_SUCCEEDED") {
      return [{ ok: false, status: 500, message: `YouTube Music answered ${result.value.status}` }];
    }
    return [map(result, () => true)];
  });

  api.handleMessage("openSearch", async (event: Event) => {
    const [query] = argsOf(event) as [string];
    document.dispatchEvent(new CustomEvent("yt-navigate", { detail: { endpoint: { searchEndpoint: { query } } } }));
    return [{ ok: true, value: true }];
  });

  api.handleMessage("libraryPlaylists", async () => {
    const result = await innertube("browse", { browseId: "FEmusic_liked_playlists" });
    return [map(result, parseLibraryPlaylists)];
  });
}
