// See the Electron documentation for details on how to use preload scripts:
// https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts

import { contextBridge, ipcRenderer, webUtils } from "electron";
import Store from "../../store-ipc/store";
import { MemoryStoreSchema, StoreSchema } from "~shared/store/schema";
import MemoryStore from "../../store-ipc/memory-store";
import { WindowsEventArguments } from "~shared/types";
import { LikedSongsMode, PlaylistPrivacy, SpotifyImportNotFound, SpotifyImportSnapshot } from "~shared/spotifyimport/types";

const store = new Store<StoreSchema>();
const memoryStore = new MemoryStore<MemoryStoreSchema>();

contextBridge.exposeInMainWorld("ytmd", {
  minimizeWindow: () => ipcRenderer.send("windowControls:minimize"),
  maximizeWindow: () => ipcRenderer.send("windowControls:maximize"),
  restoreWindow: () => ipcRenderer.send("windowControls:restore"),
  closeWindow: () => ipcRenderer.send("windowControls:close"),
  handleWindowEvents: (callback: (args: WindowsEventArguments) => void) =>
    ipcRenderer.on("windowControls:stateChanged", (event: Electron.IpcRendererEvent, args: WindowsEventArguments) => {
      callback(args);
    }),
  requestWindowState: () => ipcRenderer.send("windowControls:requestState"),

  isDarwin: process.platform === "darwin",
  isLinux: process.platform === "linux",
  isWindows: process.platform === "win32",
  memoryStore: {
    set: (key: string, value: unknown) => memoryStore.set(key, value),
    get: async (key: keyof MemoryStoreSchema) => await memoryStore.get(key),
    onStateChanged: (callback: (newState: MemoryStoreSchema, oldState: MemoryStoreSchema) => void) => memoryStore.onStateChanged(callback)
  },
  store: {
    set: (key: string, value: unknown) => store.set(key, value),
    get: async (key: keyof StoreSchema) => await store.get(key),
    reset: (key: keyof StoreSchema) => store.reset(key),
    onDidAnyChange: (callback: (newState: StoreSchema, oldState: StoreSchema) => void) => store.onDidAnyChange(callback)
  },
  safeStorage: {
    decryptString: async (value: string) => await ipcRenderer.invoke("safeStorage:decryptString", value),
    encryptString: async (value: string) => await ipcRenderer.invoke("safeStorage:encryptString", value)
  },
  restartApplication: () => ipcRenderer.send("app:relaunch"),
  restartApplicationForUpdate: () => ipcRenderer.send("app:restartApplicationForUpdate"),
  getAppVersion: async (): Promise<string> => await ipcRenderer.invoke("app:getVersion"),
  checkForUpdates: () => ipcRenderer.send("app:checkForUpdates"),
  handleCheckingForUpdate: (callback: () => void) => ipcRenderer.on("autoUpdater:checkingForUpdate", () => callback()),
  handleUpdateAvailable: (callback: () => void) => ipcRenderer.on("autoUpdater:updateAvailable", () => callback()),
  handleUpdateNotAvailable: (callback: () => void) => ipcRenderer.on("autoUpdater:updateNotAvailable", () => callback()),
  handleUpdateDownloaded: (callback: () => void) => ipcRenderer.on("autoUpdater:updateDownloaded", () => callback()),
  isAppUpdateAvailable: async (): Promise<boolean> => await ipcRenderer.invoke("autoUpdater:isUpdateAvailable"),
  isAppUpdateDownloaded: async (): Promise<boolean> => await ipcRenderer.invoke("autoUpdater:isUpdateDownloaded"),
  getTrueFilePath: (file: File) => webUtils.getPathForFile(file),

  lastFMStepAuthenticate: () => ipcRenderer.send("lastfm:authenticate"),

  spotifyImport: {
    subscribe: (callback: (snapshot: SpotifyImportSnapshot) => void) => {
      ipcRenderer.on("spotifyImport:state", (_event, snapshot: SpotifyImportSnapshot) => callback(snapshot));
      ipcRenderer.send("spotifyImport:subscribe");
    },
    connectSpotify: () => ipcRenderer.invoke("spotifyImport:connectSpotify"),
    cancelConnect: () => ipcRenderer.invoke("spotifyImport:cancelConnect"),
    loadBackup: (file: File) => ipcRenderer.invoke("spotifyImport:loadBackup", webUtils.getPathForFile(file)),
    setSelection: (ids: string[]) => ipcRenderer.invoke("spotifyImport:setSelection", [...ids]),
    setOptions: (privacy: PlaylistPrivacy, likedSongsMode: LikedSongsMode) => ipcRenderer.invoke("spotifyImport:setOptions", privacy, likedSongsMode),
    start: () => ipcRenderer.invoke("spotifyImport:start"),
    pause: () => ipcRenderer.invoke("spotifyImport:pause"),
    startOver: () => ipcRenderer.invoke("spotifyImport:startOver"),
    retryNotFound: () => ipcRenderer.invoke("spotifyImport:retryNotFound"),
    getNotFound: (): Promise<SpotifyImportNotFound[]> => ipcRenderer.invoke("spotifyImport:getNotFound"),
    openSearch: (query: string) => ipcRenderer.invoke("spotifyImport:openSearch", query)
  },

  processVersions: { electron: process.versions.electron, chrome: process.versions.chrome }
});
