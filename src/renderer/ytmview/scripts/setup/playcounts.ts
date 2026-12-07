/**
 * Shows how many times each song has been played (or each video viewed) next to it, in every song list that YTM
 * doesn't already show it in: playlists (Liked Music included), the library, history, the home page and the queue,
 * and for the song that's playing, in the player bar. Album, artist and search pages already show plays, so rows that
 * have them are left alone.
 *
 * Counts come from InnerTube's `updated_metadata` endpoint, asked as the YouTube web client: about 2KB per song,
 * against ~90KB for `player`, which is the fallback. Only rows on (or near) the screen are fetched, a few at a time,
 * and results are cached in localStorage so scrolling back or reopening a playlist costs nothing. The playing song's
 * count is already in YTM's player response, so the player bar needs no request at all.
 */
import { innertube } from "../innertube";
import ytmhook from "../ytmhook";

declare const ytcfg: { get(key: string): any };

const ROW = "ytmusic-responsive-list-item-renderer";
const QUEUE_ITEM = "ytmusic-player-queue-item";

// Any recent YouTube web client version works; `updated_metadata` answers with a view count only for that client
const WEB_CLIENT = { clientName: "WEB", clientVersion: "2.20261201.00.00" };

const CACHE_KEY = "ytmd-play-counts";
const CACHE_MAX_ENTRIES = 20000;
const COUNT_TTL_S = 24 * 60 * 60;
const MISSING_TTL_S = 6 * 60 * 60; // Deleted, private or region-locked: nothing to show, check again later
const MAX_CONCURRENT = 4;
const RATE_LIMIT_PAUSE_MS = 60 * 1000;
const RECHECK_INTERVAL_MS = 1500;

// Matches the plays/views YTM shows itself, e.g. "7.2m plays", "Rick Astley • 6.3m views • 9:20"
const ALREADY_SHOWN = /\d\s*\S*\s+(plays|views)\b/i;

type Kind = "plays" | "views";
type Song = { videoId: string; kind: Kind };
type CacheEntry = [count: number | null, fetchedAt: number];

let cache = new Map<string, CacheEntry>();
let cacheDirty = false;

const nowS = () => Math.floor(Date.now() / 1000);

function loadCache() {
  try {
    const stored = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null");
    if (stored && typeof stored === "object")
      cache = new Map(Object.entries(stored) as [string, CacheEntry][]);
  } catch {
    cache = new Map();
  }
}

function saveCache() {
  if (!cacheDirty) return;
  cacheDirty = false;
  // Map iteration is in insertion order and entries are re-inserted when refreshed, so the oldest come first
  const entries = [...cache.entries()].slice(-CACHE_MAX_ENTRIES);
  cache = new Map(entries);
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify(Object.fromEntries(entries)),
    );
  } catch (error) {
    console.warn("[ytmd(playCounts)] could not save cache", error);
  }
}

function cached(videoId: string): CacheEntry | undefined {
  const entry = cache.get(videoId);
  if (!entry) return undefined;
  const ttl = entry[0] === null ? MISSING_TTL_S : COUNT_TTL_S;
  return nowS() - entry[1] < ttl ? entry : undefined;
}

function remember(videoId: string, count: number | null) {
  cache.delete(videoId);
  cache.set(videoId, [count, nowS()]);
  cacheDirty = true;
}

// ---- Reading songs out of YTM's elements ----

function kindOfType(musicVideoType: unknown): Kind {
  return !musicVideoType || musicVideoType === "MUSIC_VIDEO_TYPE_ATV"
    ? "plays"
    : "views";
}

function kindOf(watchEndpoint: any): Kind {
  return kindOfType(
    watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
      ?.musicVideoType,
  );
}

function runsText(text: any): string {
  return (
    text?.runs?.map((run: any) => run.text).join("") ?? text?.simpleText ?? ""
  );
}

function songOfRow(data: any): Song | null {
  if (!data) return null;
  const watchEndpoint =
    data.overlay?.musicItemThumbnailOverlayRenderer?.content
      ?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint;
  const videoId = data.playlistItemData?.videoId ?? watchEndpoint?.videoId;
  if (typeof videoId !== "string") return null; // An album, artist or playlist row

  const columns = [...(data.flexColumns ?? []), ...(data.fixedColumns ?? [])];
  const shown = columns.some((column) => {
    const renderer =
      column.musicResponsiveListItemFlexColumnRenderer ??
      column.musicResponsiveListItemFixedColumnRenderer;
    return ALREADY_SHOWN.test(runsText(renderer?.text));
  });
  if (shown) return null;

  return { videoId, kind: kindOf(watchEndpoint) };
}

function songOfQueueItem(data: any): Song | null {
  if (typeof data?.videoId !== "string") return null;
  return {
    videoId: data.videoId,
    kind: kindOf(data.navigationEndpoint?.watchEndpoint),
  };
}

function songOf(element: HTMLElement): Song | null {
  const data = (element as any).data;
  return element.localName === QUEUE_ITEM
    ? songOfQueueItem(data)
    : songOfRow(data);
}

// ---- Labels ----

const labels = new WeakMap<HTMLElement, HTMLElement>();
let formatter: Intl.NumberFormat | null = null;

function format(count: number): string {
  if (!formatter) {
    try {
      formatter = new Intl.NumberFormat(ytcfg.get("HL") || undefined, {
        notation: "compact",
        maximumFractionDigits: 1,
      });
    } catch {
      formatter = new Intl.NumberFormat(undefined, {
        notation: "compact",
        maximumFractionDigits: 1,
      });
    }
  }
  return formatter.format(count);
}

function placeLabel(element: HTMLElement, label: HTMLElement): boolean {
  if (element.localName === QUEUE_ITEM) {
    const byline = element.querySelector(".byline-wrapper");
    if (!byline) return false;
    byline.appendChild(label);
  } else {
    const fixedColumns = element.querySelector(".fixed-columns");
    if (!fixedColumns) return false;
    fixedColumns.prepend(label);
  }
  return true;
}

/** The element's label, created and put in place if it isn't there (YTM can re-render the parts it sits in). */
function labelOf(element: HTMLElement, create: boolean): HTMLElement | null {
  let label = labels.get(element);
  if (label && element.contains(label)) return label;
  if (!create) return null;
  label ??= document.createElement("span");
  label.className = "ytmd-play-count";
  if (!placeLabel(element, label)) return null;
  labels.set(element, label);
  return label;
}

function render(label: HTMLElement, song: Song) {
  const entry = cached(song.videoId) ?? cache.get(song.videoId); // A stale count beats an empty space while it refreshes
  const count = entry?.[0];
  // Just the number; the tooltip says whether it counts plays or views
  const text = typeof count === "number" ? format(count) : "";
  if (label.textContent !== text) label.textContent = text;
  label.title =
    typeof count === "number"
      ? `${count.toLocaleString(ytcfg.get("HL") || undefined)} ${song.kind}`
      : "";
}

/** Bring one element's label in line with the song it currently shows. Cheap when nothing changed. */
function update(element: HTMLElement) {
  const song = songOf(element);
  if (!song) {
    labelOf(element, false)?.remove();
    return;
  }
  const label = labelOf(element, true);
  if (!label) return;
  // YTM reuses elements for other songs (sorting, filtering, the queue changing), so this is checked every time
  if (
    label.dataset.videoId === song.videoId &&
    label.dataset.kind === song.kind &&
    label.dataset.rendered === "1"
  )
    return;
  label.dataset.videoId = song.videoId;
  label.dataset.kind = song.kind;
  render(label, song);
  if (cached(song.videoId)) label.dataset.rendered = "1";
  else {
    delete label.dataset.rendered;
    request(song.videoId);
  }
}

// ---- Fetching ----

const visible = new Set<HTMLElement>();
const waiting = new Set<string>();
const inFlight = new Set<string>();
let pausedUntil = 0;
let resumeTimer: ReturnType<typeof setTimeout> | null = null;

function stillWanted(videoId: string): boolean {
  for (const element of visible) {
    if (labels.get(element)?.dataset.videoId === videoId) return true;
  }
  return false;
}

function request(videoId: string) {
  if (inFlight.has(videoId)) return;
  waiting.add(videoId);
  pump();
}

function pump() {
  if (Date.now() < pausedUntil) {
    resumeTimer ??= setTimeout(() => {
      resumeTimer = null;
      pump();
    }, pausedUntil - Date.now());
    return;
  }
  for (const videoId of waiting) {
    if (inFlight.size >= MAX_CONCURRENT) return;
    waiting.delete(videoId);
    // Scrolled past before its turn came: it's requested again if it comes back into view
    if (!stillWanted(videoId)) continue;
    inFlight.add(videoId);
    fetchCount(videoId).finally(() => {
      inFlight.delete(videoId);
      pump();
    });
  }
}

function digits(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const number = Number(String(value).replace(/\D/g, ""));
  return String(value).match(/\d/) && Number.isFinite(number) ? number : null;
}

async function fetchCount(videoId: string) {
  let count: number | null = null;
  const metadata = await innertube("updated_metadata", { videoId }, WEB_CLIENT);
  if (metadata.ok) {
    const viewCount = metadata.value?.actions?.find(
      (action: any) => action.updateViewershipAction,
    )?.updateViewershipAction?.viewCount?.videoViewCountRenderer;
    count =
      digits(viewCount?.originalViewCount) ??
      digits(viewCount?.unlabeledViewCountValue?.simpleText);
  } else {
    if (metadata.status === 429 || metadata.status === 0) {
      // Rate limited or offline: back off, and try this one again after
      pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
      waiting.add(videoId);
      return;
    }
    // The web client was refused (YouTube changed something): ask the way YTM's own player does
    const player = await innertube("player", { videoId });
    if (player.ok) count = digits(player.value?.videoDetails?.viewCount);
    else if (player.status === 429 || player.status === 0) {
      pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
      waiting.add(videoId);
      return;
    }
  }

  remember(videoId, count);
  for (const element of visible) {
    const label = labels.get(element);
    if (label?.dataset.videoId === videoId) {
      delete label.dataset.rendered;
      update(element);
    }
  }
}

// ---- The player bar ----

let nowPlayingLabel: HTMLElement | null = null;

/** The playing song's count, after the artist, album and year under its title in the player bar. */
function updateNowPlaying() {
  const byline = document.querySelector<HTMLElement>(
    "ytmusic-miniplayer .ytmusicTrackInfoByline",
  );
  const details =
    ytmhook.ytmPlayerController?.playerApi?.getPlayerResponse?.()?.videoDetails;
  const videoId = details?.videoId;
  if (!byline || typeof videoId !== "string") {
    nowPlayingLabel?.remove();
    return;
  }

  const count = digits(details.viewCount);
  if (count !== null && cache.get(videoId)?.[0] !== count)
    remember(videoId, count);

  if (!nowPlayingLabel) {
    nowPlayingLabel = document.createElement("span");
    nowPlayingLabel.className = "ytmd-play-count ytmd-play-count-byline";
  }
  // YTM re-renders the byline when the song changes
  if (nowPlayingLabel.parentElement !== byline)
    byline.appendChild(nowPlayingLabel);
  render(nowPlayingLabel, {
    videoId,
    kind: kindOfType(details.musicVideoType),
  });
}

// ---- Finding the elements ----

const intersection = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      const element = entry.target as HTMLElement;
      if (entry.isIntersecting) {
        visible.add(element);
        update(element);
      } else visible.delete(element);
    }
  },
  // Start fetching a little before rows scroll into view
  { rootMargin: "400px 0px" },
);

function track(element: HTMLElement) {
  intersection.observe(element);
}

function untrack(element: HTMLElement) {
  intersection.unobserve(element);
  visible.delete(element);
}

/**
 * Custom elements read their lifecycle callbacks when they are defined, so connectedCallback has to be wrapped
 * before YTM defines the element. These scripts run before YTM's own, so customElements.define is intercepted.
 *
 * The interception is never undone: YTM's custom-elements-es5-adapter keeps a reference to whatever define it finds
 * when it loads (this one) and installs its own on top, so deleting or replacing ours would remove the adapter's
 * instead and break every element defined after that. Once both elements are hooked it only passes calls through.
 */
function hookElementLifecycles(tags: string[]) {
  const remaining = new Set(tags.filter((tag) => !customElements.get(tag)));
  for (const tag of tags) {
    if (!remaining.has(tag))
      console.warn(
        `[ytmd(playCounts)] ${tag} was defined before it could be hooked: play counts won't show there`,
      );
  }
  if (remaining.size === 0) return;

  const define = customElements.define;
  customElements.define = function (
    this: CustomElementRegistry,
    name,
    constructor,
    options,
  ) {
    if (remaining.has(name)) {
      try {
        wrapLifecycle(constructor.prototype);
      } catch (error) {
        console.error("[ytmd-err(playCounts)]", error);
      }
      remaining.delete(name);
    }
    return define.call(this, name, constructor, options);
  };
}

function wrapLifecycle(prototype: any) {
  const connected = prototype.connectedCallback;
  const disconnected = prototype.disconnectedCallback;
  Object.defineProperty(prototype, "connectedCallback", {
    configurable: true,
    writable: true,
    value: function (this: HTMLElement, ...args: unknown[]) {
      const result = connected?.apply(this, args);
      track(this);
      return result;
    },
  });
  Object.defineProperty(prototype, "disconnectedCallback", {
    configurable: true,
    writable: true,
    value: function (this: HTMLElement, ...args: unknown[]) {
      const result = disconnected?.apply(this, args);
      untrack(this);
      return result;
    },
  });
}

const css = `
  .ytmd-play-count {
    flex: none;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    color: rgba(255, 255, 255, 0.7);
  }
  .ytmd-play-count:empty {
    visibility: hidden;
  }
  ${ROW} .fixed-columns .ytmd-play-count {
    font-size: 16px;
    line-height: inherit;
    min-width: 56px;
    text-align: right;
    margin-right: 16px;
  }
  /* Same look as the artist name it follows (the wrapper it sits in has YTM's 10px base font) */
  ${QUEUE_ITEM} .byline-wrapper .ytmd-play-count {
    font-size: 16px;
    line-height: 1.2;
    color: #aaa;
  }
  .ytmd-play-count-byline {
    color: inherit;
  }
  /* In a byline it follows other text, so it gets the same separator YTM puts between the rest */
  ${QUEUE_ITEM} .byline-wrapper .ytmd-play-count:not(:empty)::before,
  .ytmd-play-count-byline:not(:empty)::before {
    content: "•";
    margin: 0 4px;
  }
`;

export default function initPlayCounts() {
  loadCache();

  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];

  hookElementLifecycles([ROW, QUEUE_ITEM]);

  // YTM can put another song into an element that is already on screen without it leaving and re-entering view, so
  // what's on screen is re-checked now and then. It's a few dozen property reads, and nothing at all when hidden.
  setInterval(() => {
    if (document.hidden) return;
    for (const element of visible) update(element);
    updateNowPlaying();
  }, RECHECK_INTERVAL_MS);

  setInterval(saveCache, 10 * 1000);
  window.addEventListener("pagehide", saveCache);
}
