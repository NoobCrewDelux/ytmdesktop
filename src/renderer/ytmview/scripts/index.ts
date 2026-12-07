import { YTMViewSetupCompletionFlags } from "~shared/types";
import initPlayerStateStore, { waitForYTMPlayerApiReady } from "./playerstatestore";
import ytmhook from "./ytmhook";
import protectedapimanager from "./protectedapimanager";
import { createMaterialSymbolsLink, createStyleSheet } from "./setup/styles";
import { createNavigationMenuArrows } from "./setup/navigation";
import initRemote from "./setup/remote";
import initSpotifyImport from "./spotifyimport";
import initRenderingFixes from "./setup/perf";
import initPlayCounts from "./setup/playcounts";
import {
  addTimedLyrics,
  createAdditionalPlayerBarControls,
  hideChromecastButton,
  overrideHistoryButtonDisplay,
  syncVolumeToStore
} from "./setup/extras";

protectedapimanager.init();
ytmhook.init();
// Must run before YTM stamps its first list rows
initRenderingFixes();
// Must run before YTM defines its list row and queue item elements
try {
  initPlayCounts();
} catch (error) {
  console.error("[ytmd-err(playCounts)]", error);
}
// Doesn't depend on any YTM hooks, only on ytcfg, so it's available as soon as the page has loaded
initSpotifyImport();

window.addEventListener("load", async () => {
  let setupCompletions = 0;
  try {
    {
      await ytmhook.ready();
      window.__YTMD_HOOK__ = Object.freeze({
        ytmPlayerController: ytmhook.ytmPlayerController,
        ytmStateStore: ytmhook.ytmStateStore
      });

      setupCompletions |= YTMViewSetupCompletionFlags.Early;
    }

    {
      createStyleSheet();
      const materialSymbols = createMaterialSymbolsLink();
      let materialSymbolsLoaded = false;
      materialSymbols.onload = () => {
        materialSymbolsLoaded = true;
      };
      document.head.appendChild(materialSymbols);

      await new Promise<void>(resolve => {
        const interval = setInterval(async () => {
          if (materialSymbolsLoaded) {
            clearInterval(interval);
            resolve();
          }
        }, 250);
      });

      setupCompletions |= YTMViewSetupCompletionFlags.Styles;
    }

    {
      createNavigationMenuArrows();

      setupCompletions |= YTMViewSetupCompletionFlags.Navigation;
    }

    {
      await waitForYTMPlayerApiReady();
      initPlayerStateStore();

      setupCompletions |= YTMViewSetupCompletionFlags.Hooks;
    }

    {
      initRemote();

      setupCompletions |= YTMViewSetupCompletionFlags.Remote;
    }

    {
      overrideHistoryButtonDisplay();
      hideChromecastButton();
      syncVolumeToStore();
      createAdditionalPlayerBarControls(); // Sort of broken as of new YTM player bar (10/03/26)
      addTimedLyrics();

      setupCompletions |= YTMViewSetupCompletionFlags.Extras;
    }
  } catch (error) {
    window.postMessage(
      {
        op: "ytmd-errored",
        error
      },
      "/"
    );
  } finally {
    window.postMessage(
      {
        op: "ytmd-ready",
        completions: setupCompletions
      },
      "/"
    );
  }
});
