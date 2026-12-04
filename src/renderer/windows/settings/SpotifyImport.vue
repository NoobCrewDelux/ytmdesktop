<script setup lang="ts">
import { computed, ref } from "vue";
import YTMDSetting from "../../components/YTMDSetting.vue";
import type { LikedSongsMode, PlaylistPrivacy, SpotifyImportNotFound, SpotifyImportSnapshot } from "~shared/spotifyimport/types";

const spotifyImport = window.ytmd.spotifyImport;

const PRIVACY: PlaylistPrivacy[] = ["PRIVATE", "UNLISTED", "PUBLIC"];
const LIKED: LikedSongsMode[] = ["like", "playlist"];

const snapshot = ref<SpotifyImportSnapshot | null>(null);
const selected = ref(new Set<string>());
const privacy = ref(0);
const likedSongsMode = ref(0);
const filter = ref("");
const actionError = ref<string | null>(null);
const notFound = ref<SpotifyImportNotFound[] | null>(null);
const showMenu = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

let localSelectionPending = false;
spotifyImport.subscribe(next => {
  snapshot.value = next;
  if (!localSelectionPending) selected.value = new Set(next.selected);
  privacy.value = Math.max(0, PRIVACY.indexOf(next.options.privacy));
  likedSongsMode.value = Math.max(0, LIKED.indexOf(next.options.likedSongsMode));
});

const phase = computed(() => snapshot.value?.phase ?? "idle");
const busy = computed(() => ["connecting", "fetching", "running", "pausing"].includes(phase.value));
const running = computed(() => phase.value === "running" || phase.value === "pausing");
const hasLibrary = computed(() => (snapshot.value?.playlists.length ?? 0) > 0);
const canResume = computed(() => phase.value === "paused" || phase.value === "interrupted");

const visiblePlaylists = computed(() => {
  const query = filter.value.trim().toLowerCase();
  const list = snapshot.value?.playlists ?? [];
  return query ? list.filter(p => p.name.toLowerCase().includes(query) || p.owner.toLowerCase().includes(query)) : list;
});

const uniqueSongs = computed(() => snapshot.value?.playlists.reduce((sum, p) => sum + p.trackCount, 0) ?? 0);
const selectedSongs = computed(
  () => snapshot.value?.playlists.filter(p => selected.value.has(p.id)).reduce((sum, p) => sum + p.trackCount, 0) ?? 0
);
const percent = computed(() => {
  const progress = snapshot.value?.progress;
  if (!progress || progress.total === 0) return 0;
  return Math.min(100, Math.floor((progress.done / progress.total) * 100));
});
const libraryLine = computed(() => {
  const s = snapshot.value;
  if (!s || !hasLibrary.value) return "Not connected";
  const who = s.user ? `${s.user} · ` : "";
  const when = s.fetchedAt ? ` · loaded ${new Date(s.fetchedAt).toLocaleDateString()}` : "";
  return `${who}${s.playlists.length} playlists · ${uniqueSongs.value.toLocaleString()} songs${when}`;
});

async function act(action: () => Promise<unknown>) {
  actionError.value = null;
  try {
    await action();
  } catch (error) {
    actionError.value = String((error as Error).message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  }
}

let selectionTimer: ReturnType<typeof setTimeout> | null = null;
function commitSelection() {
  localSelectionPending = true;
  if (selectionTimer) clearTimeout(selectionTimer);
  selectionTimer = setTimeout(async () => {
    await spotifyImport.setSelection([...selected.value]);
    localSelectionPending = false;
  }, 250);
}

function toggle(id: string, trackCount: number) {
  if (busy.value || trackCount === 0) return;
  const next = new Set(selected.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selected.value = next;
  commitSelection();
}

function selectVisible(on: boolean) {
  const next = new Set(selected.value);
  for (const p of visiblePlaylists.value) {
    if (p.trackCount === 0) continue;
    if (on) next.add(p.id);
    else next.delete(p.id);
  }
  selected.value = next;
  commitSelection();
}

function optionsChanged() {
  act(() => spotifyImport.setOptions(PRIVACY[privacy.value], LIKED[likedSongsMode.value]));
}

function backupChosen(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) act(() => spotifyImport.loadBackup(file));
  input.value = "";
}

async function openNotFound() {
  notFound.value = await spotifyImport.getNotFound();
}

function statusText(p: SpotifyImportSnapshot["playlists"][number]) {
  if (p.trackCount === 0) return "Spotify didn't share its songs";
  if (p.status === "matching") return `Matching ${p.matched + p.notFound}/${p.trackCount}`;
  if (p.status === "writing") return `Copying ${p.written}/${p.matched}`;
  if (p.status === "done") return p.notFound ? `Done · ${p.notFound} not found` : "Done";
  if (p.matched + p.notFound > 0) return `Matched ${p.matched + p.notFound}/${p.trackCount}`;
  return "";
}

function startOver() {
  showMenu.value = false;
  act(() => spotifyImport.startOver());
}

function retryNotFound() {
  showMenu.value = false;
  act(() => spotifyImport.retryNotFound());
}
</script>

<template>
  <div class="import-tab">
    <div
      v-if="phase === 'interrupted' || snapshot?.error || actionError"
      class="banner"
    >
      <p class="message">
        <span class="material-symbols-outlined">{{ phase === 'interrupted' ? 'history' : 'error' }}</span>
        {{ actionError ?? snapshot?.error ?? snapshot?.message }}
      </p>
      <button
        v-if="phase === 'interrupted'"
        class="banner-button"
        @click="act(spotifyImport.start)"
      >
        Resume
      </button>
    </div>

    <YTMDSetting
      type="custom"
      name="Spotify library"
      :description="libraryLine"
    >
      <div class="buttons">
        <button
          v-if="phase === 'connecting' || phase === 'fetching'"
          @click="act(spotifyImport.cancelConnect)"
        >
          <span class="material-symbols-outlined">close</span>Cancel
        </button>
        <button
          v-else
          :disabled="busy"
          @click="act(spotifyImport.connectSpotify)"
        >
          <span class="material-symbols-outlined">{{ hasLibrary ? 'sync' : 'login' }}</span>{{ hasLibrary ? 'Refresh' : 'Connect Spotify' }}
        </button>
        <button
          :disabled="busy"
          title="Load a playlists.json backup made by spotify2ytmusic or s2yt"
          @click="fileInput?.click()"
        >
          <span class="material-symbols-outlined">upload_file</span>Backup file
        </button>
        <input
          ref="fileInput"
          type="file"
          accept=".json,application/json"
          hidden
          @change="backupChosen"
        >
      </div>
    </YTMDSetting>
    <p
      v-if="(phase === 'connecting' || phase === 'fetching') && snapshot?.message"
      class="hint"
    >
      <span class="material-symbols-outlined spin">progress_activity</span>{{ snapshot.message }}
    </p>

    <template v-if="hasLibrary">
      <YTMDSetting
        v-model="privacy"
        type="select"
        name="New playlists are"
        :options-map="{ 0: 'Private', 1: 'Unlisted', 2: 'Public' }"
        :disabled="busy"
        @change="optionsChanged"
      />
      <YTMDSetting
        v-model="likedSongsMode"
        type="select"
        name="Liked Songs"
        description="Liking adds them to Liked Music, which YouTube shares with your YouTube likes"
        :options-map="{ 0: 'Like them', 1: 'Copy into a playlist' }"
        :disabled="busy"
        @change="optionsChanged"
      />

      <div class="toolbar">
        <input
          v-model="filter"
          class="filter"
          type="text"
          placeholder="Filter playlists"
        >
        <button
          :disabled="busy"
          @click="selectVisible(true)"
        >
          All
        </button>
        <button
          :disabled="busy"
          @click="selectVisible(false)"
        >
          None
        </button>
      </div>

      <ul class="playlists">
        <li
          v-for="p in visiblePlaylists"
          :key="p.id"
          :class="{ disabled: p.trackCount === 0 || busy, unselected: !selected.has(p.id) }"
          @click="toggle(p.id, p.trackCount)"
        >
          <input
            type="checkbox"
            :checked="selected.has(p.id)"
            :disabled="p.trackCount === 0 || busy"
            tabindex="-1"
          >
          <div class="playlist-text">
            <span class="name">{{ p.name }}</span>
            <span class="owner">{{ p.owner }} · {{ p.trackCount.toLocaleString() }} songs</span>
          </div>
          <span
            class="status"
            :class="p.status"
          >
            <span
              v-if="p.status === 'matching' || p.status === 'writing'"
              class="material-symbols-outlined spin"
            >progress_activity</span>
            <span
              v-else-if="p.status === 'done'"
              class="material-symbols-outlined"
            >check</span>
            {{ statusText(p) }}
          </span>
        </li>
      </ul>

      <div class="action-bar">
        <div class="progress-line">
          <div
            class="progress-fill"
            :style="{ width: `${percent}%` }"
          />
        </div>
        <div class="action-row">
          <div class="action-text">
            <span class="primary">
              <template v-if="running">{{ percent }}% · {{ snapshot?.progress.current ?? snapshot?.message }}</template>
              <template v-else-if="phase === 'done' || phase === 'paused'">{{ snapshot?.message ?? `${percent}% done` }}</template>
              <template v-else>{{ selected.size }} playlists · {{ selectedSongs.toLocaleString() }} songs selected</template>
            </span>
            <span
              v-if="running && snapshot?.message && snapshot.progress.current"
              class="secondary"
            >{{ snapshot.message }}</span>
          </div>
          <button
            v-if="(snapshot?.notFoundTotal ?? 0) > 0 && !running"
            @click="openNotFound"
          >
            <span class="material-symbols-outlined">search_off</span>{{ snapshot?.notFoundTotal }} not found
          </button>
          <button
            v-if="running"
            :disabled="phase === 'pausing'"
            class="primary-button"
            @click="act(spotifyImport.pause)"
          >
            <span class="material-symbols-outlined">pause</span>Pause
          </button>
          <button
            v-else
            class="primary-button"
            :disabled="busy || selected.size === 0"
            @click="act(spotifyImport.start)"
          >
            <span class="material-symbols-outlined">{{ canResume ? 'play_arrow' : phase === 'done' ? 'sync' : 'download' }}</span>
            {{ canResume ? 'Resume' : phase === 'done' ? 'Import again' : 'Import' }}
          </button>
          <div class="menu-anchor">
            <button
              :disabled="busy"
              title="More"
              @click="showMenu = !showMenu"
            >
              <span class="material-symbols-outlined">more_vert</span>
            </button>
            <div
              v-if="showMenu"
              class="menu"
              @mouseleave="showMenu = false"
            >
              <div
                class="menu-item"
                @click="retryNotFound"
              >
                <span class="material-symbols-outlined">manage_search</span>Search again for songs not found
              </div>
              <div
                class="menu-item"
                @click="startOver"
              >
                <span class="material-symbols-outlined">restart_alt</span>Start over
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>

    <div
      v-if="notFound"
      class="overlay"
      @click.self="notFound = null"
    >
      <div class="sheet">
        <div class="sheet-header">
          <h3>Not found on YouTube Music</h3>
          <button @click="notFound = null">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
        <p class="hint">
          Click a song to search for it in YouTube Music.
        </p>
        <ul class="not-found">
          <li
            v-for="(item, index) in notFound"
            :key="index"
            @click="spotifyImport.openSearch(`${item.name} ${item.artists}`)"
          >
            <div class="playlist-text">
              <span class="name">{{ item.name }}</span>
              <span class="owner">{{ item.artists }} · {{ item.playlist }}</span>
            </div>
            <span class="material-symbols-outlined">search</span>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>

<style scoped>
.import-tab {
  display: flex;
  flex-direction: column;
  min-height: 100%;
}

.banner {
  background-color: #f44336;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.banner .message {
  display: flex;
  align-items: center;
  margin: 12px 8px 12px 0;
}

.banner .message .material-symbols-outlined {
  margin: 0 8px;
}

.banner .banner-button {
  margin: 0 8px;
  background-color: transparent;
  border: 1px solid #ffffff;
  padding: 8px 16px;
}

.buttons {
  display: flex;
}

button {
  margin: 3px 3px 3px 4px;
  border-radius: 4px;
  padding: 8px;
  display: flex;
  align-items: center;
  background-color: #212121;
  color: #eeeeee;
  cursor: pointer;
  border: none;
  white-space: nowrap;
  font-family: inherit;
}

button:hover:not(:disabled) {
  background-color: #2e2e2e;
}

button:disabled {
  color: #696969;
  cursor: not-allowed;
}

button .material-symbols-outlined {
  font-size: 20px;
  margin-right: 4px;
}

.primary-button {
  background-color: #f44336;
}

.primary-button:hover:not(:disabled) {
  background-color: #e53935;
}

.primary-button:disabled {
  background-color: #212121;
}

.hint {
  display: flex;
  align-items: center;
  color: #969696;
  margin: 0 0 12px 0;
}

.hint .material-symbols-outlined {
  margin-right: 6px;
  font-size: 18px;
}

.spin {
  animation: rotation 1s infinite linear;
}

@keyframes rotation {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(359deg);
  }
}

.toolbar {
  display: flex;
  align-items: center;
  margin-top: 8px;
}

.filter {
  flex-grow: 1;
  background-color: #111111;
  border: 1px solid #212121;
  border-radius: 4px;
  color: #eeeeee;
  padding: 8px;
  font-family: inherit;
  outline: none;
}

.filter:focus {
  border-color: #414141;
}

.playlists,
.not-found {
  list-style: none;
  margin: 8px 0;
  padding: 0;
}

.playlists li,
.not-found li {
  display: flex;
  align-items: center;
  padding: 8px;
  border-bottom: 1px solid #111111;
  cursor: pointer;
  /* Only lay out and paint rows that are on screen: keeps scrolling smooth with large libraries */
  content-visibility: auto;
  contain-intrinsic-size: auto 52px;
}

.playlists li:hover,
.not-found li:hover {
  background-color: #111111;
}

.playlists li.unselected .name {
  color: #bbbbbb;
}

.playlists li.disabled {
  cursor: default;
}

.playlists li.disabled .name,
.playlists li.disabled .owner {
  color: #696969;
}

.playlist-text {
  display: flex;
  flex-direction: column;
  flex-grow: 1;
  min-width: 0;
  margin-left: 12px;
}

.playlist-text .name,
.playlist-text .owner {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.playlist-text .owner {
  color: #969696;
  font-size: 14px;
  margin-top: 2px;
}

.status {
  display: flex;
  align-items: center;
  color: #969696;
  font-size: 14px;
  margin-left: 12px;
  white-space: nowrap;
}

.status .material-symbols-outlined {
  font-size: 18px;
  margin-right: 4px;
}

.status.done {
  color: #bbbbbb;
}

.status.matching,
.status.writing {
  color: #eeeeee;
}

input[type="checkbox"] {
  appearance: none;
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  margin: 0;
  border: 2px solid #bbbbbb;
  border-radius: 2px;
  display: grid;
  place-content: center;
  pointer-events: none;
}

input[type="checkbox"]::before {
  content: "";
  width: 10px;
  height: 10px;
  transform: scale(0);
  box-shadow: inset 1em 1em #ffffff;
  clip-path: polygon(14% 44%, 0 65%, 50% 100%, 100% 16%, 80% 0%, 43% 62%);
}

input[type="checkbox"]:checked {
  background-color: #f44336;
  border-color: #f44336;
}

input[type="checkbox"]:checked::before {
  transform: scale(1);
}

input[type="checkbox"]:disabled {
  border-color: #414141;
}

.action-bar {
  position: sticky;
  bottom: 0;
  margin: auto -16px 0 -16px;
  padding: 0 16px 8px 16px;
  background-color: #000000;
  border-top: 1px solid #212121;
}

.progress-line {
  height: 2px;
  margin: 0 -16px 8px -16px;
  background-color: #212121;
}

.progress-fill {
  height: 100%;
  background-color: #f44336;
  transition: width 300ms ease-out;
}

.action-row {
  display: flex;
  align-items: center;
}

.action-text {
  display: flex;
  flex-direction: column;
  flex-grow: 1;
  min-width: 0;
}

.action-text .primary,
.action-text .secondary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.action-text .secondary {
  color: #969696;
  font-size: 14px;
}

.menu-anchor {
  position: relative;
}

.menu {
  position: absolute;
  right: 0;
  bottom: 100%;
  background-color: #212121;
  border-radius: 4px;
  padding: 4px 0;
  min-width: 280px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6);
  z-index: 2;
}

.menu-item {
  display: flex;
  align-items: center;
  padding: 10px 12px;
  cursor: pointer;
}

.menu-item:hover {
  background-color: #2e2e2e;
}

.menu-item .material-symbols-outlined {
  margin-right: 8px;
}

.overlay {
  position: fixed;
  inset: 36px 0 0 0;
  background-color: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 3;
}

.sheet {
  background-color: #000000;
  border: 1px solid #212121;
  border-radius: 4px;
  width: 85%;
  max-height: 85%;
  display: flex;
  flex-direction: column;
  padding: 0 16px;
}

.sheet-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.sheet .not-found {
  overflow: auto;
}

.sheet .not-found::-webkit-scrollbar {
  width: 12px;
}

.sheet .not-found::-webkit-scrollbar-track {
  background: #212121;
}

.sheet .not-found::-webkit-scrollbar-thumb {
  background-color: #414141;
}
</style>
