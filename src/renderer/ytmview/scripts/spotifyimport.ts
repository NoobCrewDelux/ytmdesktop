// Spotify import: YouTube Music requests made from inside the YTM page.
//
// Running here means every request uses the page's own live, signed-in session: there are no copied cookies that can
// go stale, and Google keeps the session refreshed exactly as it does for normal use of YTM.
//
// The main process drives the import and calls these handlers through the ProtectedAPI channel. Each handler
// returns a single result object; failures are returned (not thrown) so the main process can decide what to do.

import protectedapimanager from "./protectedapimanager";
import { parseLibraryPlaylists, parseSearchResponse, SEARCH_PARAMS } from "~shared/spotifyimport/ytmparse";

type Result<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

declare const ytcfg: { get(key: string): any };

async function sha1Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

function cookie(name: string): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name.replace(/[.$?*|{}()[\]\\/+^]/g, "\\$&")}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

async function authorizationHeader(): Promise<string | null> {
  const sapisid = cookie("SAPISID") ?? cookie("__Secure-3PAPISID");
  if (!sapisid) return null;
  const timestamp = Math.floor(Date.now() / 1000);
  return `SAPISIDHASH ${timestamp}_${await sha1Hex(`${timestamp} ${sapisid} ${location.origin}`)}`;
}

async function innertube<T = any>(endpoint: string, body: Record<string, unknown>): Promise<Result<T>> {
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Origin": location.origin,
      "X-Goog-AuthUser": String(ytcfg.get("SESSION_INDEX") ?? 0),
      "X-Youtube-Client-Name": String(ytcfg.get("INNERTUBE_CONTEXT_CLIENT_NAME") ?? 67),
      "X-Youtube-Client-Version": String(ytcfg.get("INNERTUBE_CLIENT_VERSION") ?? "")
    };
    const authorization = await authorizationHeader();
    if (authorization) headers["Authorization"] = authorization;
    const visitorData = ytcfg.get("VISITOR_DATA");
    if (visitorData) headers["X-Goog-Visitor-Id"] = visitorData;
    const pageId = ytcfg.get("DELEGATED_SESSION_ID");
    if (pageId) headers["X-Goog-PageId"] = pageId;

    const response = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({ context: ytcfg.get("INNERTUBE_CONTEXT"), ...body })
    });
    if (!response.ok) {
      let message = response.statusText;
      try {
        message = (await response.json())?.error?.message ?? message;
      } catch {
        /* not JSON */
      }
      return { ok: false, status: response.status, message };
    }
    return { ok: true, value: (await response.json()) as T };
  } catch (error) {
    // Network failure (offline, page navigating, etc.)
    return { ok: false, status: 0, message: String(error) };
  }
}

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
