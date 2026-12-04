// Scoring Spotify tracks against YouTube Music search results.
// Pure functions only so they can be unit tested.

import type { SpotifyTrack, YTMSearchResult } from "./types";

export const ACCEPT_SCORE = 0.72;
export const ISRC_GOOD_ENOUGH = 0.8;

const BRACKETS = /[([].*?[)\]]/g;
const SUFFIX = /\s+-\s+.*(remaster|version|edit|mix|live|mono|stereo|from|feat).*$/i;
const FEAT = /\b(feat|ft|featuring)\b.*$/i;

export function normalize(text: string): string {
  return (text ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(SUFFIX, "")
    .replace(BRACKETS, " ")
    .replace(FEAT, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// Ratcliff/Obershelp similarity (same algorithm as Python's difflib.SequenceMatcher.ratio)
function matchingCharacters(a: string, b: string): number {
  if (!a.length || !b.length) return 0;
  let bestLength = 0;
  let bestA = 0;
  let bestB = 0;
  let previous = Array.from<number>({ length: b.length + 1 }).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const current = Array.from<number>({ length: b.length + 1 }).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        current[j] = previous[j - 1] + 1;
        if (current[j] > bestLength) {
          bestLength = current[j];
          bestA = i - bestLength;
          bestB = j - bestLength;
        }
      }
    }
    previous = current;
  }
  if (bestLength === 0) return 0;
  return (
    bestLength +
    matchingCharacters(a.slice(0, bestA), b.slice(0, bestB)) +
    matchingCharacters(a.slice(bestA + bestLength), b.slice(bestB + bestLength))
  );
}

export function similarity(rawA: string, rawB: string): number {
  const a = normalize(rawA);
  const b = normalize(rawB);
  if (!a || !b) return 0;
  if (a === b) return 1;
  let ratio = (2 * matchingCharacters(a, b)) / (a.length + b.length);
  if (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a))) ratio = Math.max(ratio, 0.85);
  return ratio;
}

function artistScore(track: SpotifyTrack, candidate: YTMSearchResult): number {
  const wanted = track.artists.length ? track.artists : [""];
  const candidateTitle = normalize(candidate.title);
  let best = 0;
  wanted.forEach((artist, index) => {
    for (const name of candidate.artists) {
      const score = similarity(artist, name);
      best = Math.max(best, index === 0 ? score : score * 0.9);
    }
    // Videos often put the artist in the title ("Artist - Song")
    const normalized = normalize(artist);
    if (normalized && candidateTitle.includes(normalized)) best = Math.max(best, 0.8);
  });
  return best;
}

function durationScore(track: SpotifyTrack, candidate: YTMSearchResult): number {
  if (!candidate.durationSeconds || !track.durationMs) return 0.5;
  const difference = Math.abs(track.durationMs / 1000 - candidate.durationSeconds);
  if (difference <= 3) return 1;
  if (difference <= 10) return 0.7;
  if (difference <= 30) return 0.3;
  return 0;
}

export function score(track: SpotifyTrack, candidate: YTMSearchResult, byIsrc = false): number {
  const title = similarity(track.name, candidate.title);
  const duration = durationScore(track, candidate);
  let total = 0.45 * title + 0.35 * artistScore(track, candidate) + 0.2 * duration;
  // Same recording code and length: trust it even if the artist is written differently (e.g. たかやん vs Takayan)
  if (byIsrc && duration === 1 && title >= 0.6) total = Math.max(total, 0.6 * title + 0.4);
  if (candidate.resultType === "video") total *= 0.95; // prefer the audio track over music videos
  return Math.round(total * 1000) / 1000;
}

export function best(track: SpotifyTrack, results: YTMSearchResult[], byIsrc = false): { score: number; result: YTMSearchResult | null } {
  let top = { score: 0, result: null as YTMSearchResult | null };
  for (const result of results.slice(0, byIsrc ? 2 : 5)) {
    const s = score(track, result, byIsrc);
    if (s > top.score) top = { score: s, result };
  }
  return top;
}

export type SearchPlan = { query: string; kind: "songs" | "videos"; byIsrc: boolean; goodEnough: number }[];

export function searchPlan(track: SpotifyTrack): SearchPlan {
  const query = `${track.name} ${track.artists[0] ?? ""}`.trim();
  const plan: SearchPlan = [];
  if (track.isrc) plan.push({ query: track.isrc, kind: "songs", byIsrc: true, goodEnough: ISRC_GOOD_ENOUGH });
  plan.push({ query, kind: "songs", byIsrc: false, goodEnough: ACCEPT_SCORE });
  plan.push({ query, kind: "videos", byIsrc: false, goodEnough: ACCEPT_SCORE });
  return plan;
}
