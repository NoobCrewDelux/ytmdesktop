// Types shared between the main process, the YTM view and the settings window for the Spotify import feature.
// Keep this file free of imports so it can be used from anywhere (including tests run directly by Node).

export type SpotifyTrack = {
  id: string;
  name: string;
  artists: string[];
  album: string;
  durationMs: number;
  isrc: string | null;
};

export type SpotifyPlaylist = {
  id: string;
  name: string;
  owner: string;
  tracks: SpotifyTrack[];
};

export type SpotifyLibrary = {
  fetchedAt: string;
  user: string | null;
  playlists: SpotifyPlaylist[];
};

export type YTMSearchResult = {
  videoId: string;
  title: string;
  artists: string[];
  album: string | null;
  durationSeconds: number | null;
  resultType: "song" | "video";
};

export type TrackMatch = {
  videoId: string | null;
  title: string | null;
  artist: string | null;
  score: number;
};

export type PlaylistPrivacy = "PRIVATE" | "UNLISTED" | "PUBLIC";
export type LikedSongsMode = "like" | "playlist";

export type SpotifyImportOptions = {
  privacy: PlaylistPrivacy;
  likedSongsMode: LikedSongsMode;
};

export type SpotifyImportPhase =
  | "idle" // nothing loaded yet
  | "connecting" // waiting for the Spotify login in the browser
  | "fetching" // downloading the Spotify library
  | "ready" // library loaded, nothing running
  | "running"
  | "pausing"
  | "paused"
  | "interrupted" // the app closed or crashed during a run
  | "done";

export type SpotifyImportPlaylistStatus = "pending" | "matching" | "writing" | "done";

export type SpotifyImportPlaylistSummary = {
  id: string;
  name: string;
  owner: string;
  trackCount: number;
  status: SpotifyImportPlaylistStatus;
  matched: number;
  notFound: number;
  written: number;
};

export type SpotifyImportSnapshot = {
  phase: SpotifyImportPhase;
  message: string | null;
  error: string | null;
  user: string | null;
  fetchedAt: string | null;
  playlists: SpotifyImportPlaylistSummary[];
  selected: string[];
  options: SpotifyImportOptions;
  progress: {
    done: number;
    total: number;
    current: string | null;
  };
  notFoundTotal: number;
};

export type SpotifyImportNotFound = {
  playlist: string;
  name: string;
  artists: string;
  album: string;
  guess: string | null;
};
