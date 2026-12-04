// Parsing for YouTube Music InnerTube responses used by the Spotify import.
// Pure functions only so they can be unit tested against saved responses.

import type { YTMSearchResult } from "./types";

// Search params for filtered searches (same values ytmusicapi uses)
export const SEARCH_PARAMS = {
  songs: "EgWKAQIIAWoMEA4QChADEAQQCRAF",
  videos: "EgWKAQIQAWoMEA4QChADEAQQCRAF"
} as const;

type Run = {
  text?: string;
  navigationEndpoint?: {
    browseEndpoint?: {
      browseId?: string;
      browseEndpointContextSupportedConfigs?: {
        browseEndpointContextMusicConfig?: { pageType?: string };
      };
    };
    watchEndpoint?: { videoId?: string };
  };
};

const DURATION = /^\d+(:\d{2})+$/;

function pageType(run: Run): string | undefined {
  return run.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
}

function columnRuns(item: any, index: number): Run[] {
  return item?.flexColumns?.[index]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [];
}

export function parseDuration(text: string): number | null {
  if (!DURATION.test(text)) return null;
  return text.split(":").reduce((total, part) => total * 60 + parseInt(part, 10), 0);
}

function parseListItem(item: any, resultType: "song" | "video"): YTMSearchResult | null {
  const titleRuns = columnRuns(item, 0);
  const title = titleRuns.map(r => r.text ?? "").join("");
  const videoId =
    item?.playlistItemData?.videoId ??
    titleRuns.find(r => r.navigationEndpoint?.watchEndpoint?.videoId)?.navigationEndpoint?.watchEndpoint?.videoId ??
    item?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
  if (!videoId || !title) return null;

  // Column 1 is "<artists> • <album or views> • <duration>", groups separated by " • "
  const groups: Run[][] = [[]];
  for (const run of columnRuns(item, 1)) {
    if (run.text === " • ") groups.push([]);
    else groups[groups.length - 1].push(run);
  }

  let artists: string[] = [];
  let album: string | null = null;
  let durationSeconds: number | null = null;

  for (const group of groups) {
    const text = group.map(r => r.text ?? "").join("");
    if (group.some(r => pageType(r) === "MUSIC_PAGE_TYPE_ALBUM")) {
      album = text;
    } else if (DURATION.test(text)) {
      durationSeconds = parseDuration(text);
    } else if (
      artists.length === 0 &&
      group.some(r => pageType(r) === "MUSIC_PAGE_TYPE_ARTIST" || pageType(r) === "MUSIC_PAGE_TYPE_USER_CHANNEL")
    ) {
      artists = group.map(r => (r.text ?? "").trim()).filter(t => t && t !== "," && t !== "&");
    }
  }

  // Some results (e.g. artists without a channel) have no link: assume the first group is the artist
  if (artists.length === 0 && groups[0].length > 0) {
    const first = groups[0].map(r => r.text ?? "").join("");
    if (first && !DURATION.test(first) && first !== album && !/^(Song|Video)$/.test(first)) {
      artists = first.split(/, | & /).map(a => a.trim()).filter(Boolean);
    }
  }

  return { videoId, title, artists, album, durationSeconds, resultType };
}

export function parseSearchResponse(response: any, resultType: "song" | "video"): YTMSearchResult[] {
  const tabs = response?.contents?.tabbedSearchResultsRenderer?.tabs ?? [];
  const sections = tabs[0]?.tabRenderer?.content?.sectionListRenderer?.contents ?? [];
  const results: YTMSearchResult[] = [];
  for (const section of sections) {
    const items = section?.musicShelfRenderer?.contents ?? [];
    for (const entry of items) {
      const parsed = parseListItem(entry?.musicResponsiveListItemRenderer, resultType);
      if (parsed) results.push(parsed);
    }
  }
  return results;
}

/**
 * Library playlists (browseId FEmusic_liked_playlists). Only used to recover a playlist whose creation
 * was interrupted by a crash, so this is best effort.
 */
export function parseLibraryPlaylists(response: any): { playlistId: string; title: string }[] {
  const found: { playlistId: string; title: string }[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    const renderer = node.musicTwoRowItemRenderer;
    if (renderer) {
      const title = (renderer.title?.runs ?? []).map((r: Run) => r.text ?? "").join("");
      const browseId: string | undefined = renderer.navigationEndpoint?.browseEndpoint?.browseId;
      if (title && browseId?.startsWith("VL")) found.push({ playlistId: browseId.slice(2), title });
      return;
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(response?.contents);
  return found;
}
