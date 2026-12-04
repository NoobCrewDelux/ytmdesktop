import { WindowsEventArguments, YTMViewStatus } from "~shared/types";
import Store from "../store-ipc/store";
import { StoreSchema, MemoryStoreSchema } from "~shared/store/schema";
import MemoryStore from "../store-ipc/memory-store";
import { PlayerState } from "~shared/playerstatestore/types";
import { LikedSongsMode, PlaylistPrivacy, SpotifyImportNotFound, SpotifyImportSnapshot } from "~shared/spotifyimport/types";

declare global {
  interface Window {
    ytmd: {
      // Settings specific
      isDarwin: boolean;
      isLinux: boolean;
      isWindows: boolean;
      store: Store<StoreSchema>;
      memoryStore: MemoryStore<MemoryStoreSchema>;
      safeStorage: {
        decryptString(value: string): string;
        encryptString(value: string): Buffer;
      };
      openSettingsWindow(): void;
      restartApplication(): void;
      restartApplicationForUpdate(): void;
      getTrueFilePath(file: File): string;
      spotifyImport: {
        subscribe(callback: (snapshot: SpotifyImportSnapshot) => void): void;
        connectSpotify(): Promise<void>;
        cancelConnect(): Promise<void>;
        loadBackup(file: File): Promise<void>;
        setSelection(ids: string[]): Promise<void>;
        setOptions(privacy: PlaylistPrivacy, likedSongsMode: LikedSongsMode): Promise<void>;
        start(): Promise<void>;
        pause(): Promise<void>;
        startOver(): Promise<void>;
        retryNotFound(): Promise<void>;
        getNotFound(): Promise<SpotifyImportNotFound[]>;
        openSearch(query: string): Promise<void>;
      };
      processVersions: {
        electron: string;
        chrome: string;
      }

      // Companion Authorization specific
      sendResult(authorized: boolean);
      getAppName(): string;
      getCode(): string;

      // Main window specific
      switchFocus(context: "main" | "ytm"): void;

      // YTM view specific
      ytmViewNavigateDefault(): void;
      ytmViewRecreate(): void;
      ytmViewStatusChanged(callback: (status: YTMViewStatus) => void): void;
      ytmViewLoadError(callback: (loadError: { code: number; description: string }) => void): void;
      ytmViewReload(): void;

      // View specific
      appViewHiding(callback: () => void): void;
      appViewShowing(callback: () => void): void;
      appViewHide(): void;

      // Window control
      minimizeWindow(): void;
      maximizeWindow(): void;
      restoreWindow(): void;
      closeWindow(): void;
      setAlwaysOnTopWindow(alwaysOnTop: boolean): void;
      handleWindowEvents(callback: (args: WindowsEventArguments) => void);
      requestWindowState(): void;

      // App specific
      getAppVersion(): Promise<string>;
      checkForUpdates(): void;
      handleCheckingForUpdate(callback: () => void);
      handleUpdateAvailable(callback: () => void);
      handleUpdateNotAvailable(callback: () => void);
      handleUpdateDownloaded(callback: () => void);
      isAppUpdateAvailable(): Promise<boolean>;
      isAppUpdateDownloaded(): Promise<boolean>;

      // Miniplayer specific
      playerStore: {
        getState(): PlayerState | null;
        handleStateChanged(callback: (state: PlayerState) => void);
      };
      executeCommandInYTMView(command: string, ...args: unknown[]);
      isWayland(): boolean;
    };
  }

  // Fixes the navigator type to include windowControlsOverlay
  interface Navigator {
    windowControlsOverlay: {
      visible: boolean;
      addEventListener(event: "geometrychange", listener: (event: { visible: boolean }) => void);
    };
  }
}
