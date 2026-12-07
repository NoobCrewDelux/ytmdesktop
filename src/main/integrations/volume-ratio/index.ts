import enableScript from "./script/enable.script?raw";
import disableScript from "./script/disable.script?raw";
import forceUpdateVolume from "./script/forceupdatevolume.script?raw";
import Integration from "../integration";
import YTMViewManager from "../../services/ytmviewmanager";
import { YTMViewStatus } from "~shared/types";

export default class VolumeRatio extends Integration {
  public override name = "VolumeRatio";
  public override storeEnableProperty: Integration["storeEnableProperty"] = "playback.ratioVolume";
  public override disableFlags = ["disable_volume_ratio"];

  // This integration is based upon the following GreasyFork script:
  // https://greasyfork.org/en/scripts/397686-youtube-music-fix-volume-ratio
  // Made by: Marco Pfeiffer <git@marco.zone>

  // The patch lives in the page, so every page load needs it again: startup, a reload, or the view being recreated.
  // Each of those ends with the view reporting Ready. The enable script does nothing if the page already has it.
  private statusChangedListener = () => {
    if (this.getService(YTMViewManager).status === YTMViewStatus.Ready) this.apply();
  };

  public onSetup() {}

  public async onEnabled() {
    const ytmViewManager = this.getService(YTMViewManager);
    ytmViewManager.on("status-changed", this.statusChangedListener);
    if (ytmViewManager.status === YTMViewStatus.Ready) this.apply();
  }

  public async onDisabled() {
    const ytmViewManager = this.getService(YTMViewManager);
    ytmViewManager.off("status-changed", this.statusChangedListener);
    if (ytmViewManager.status === YTMViewStatus.Ready) {
      this.executeYTMScript(disableScript);
      this.forceUpdateVolume();
    }
  }

  private apply() {
    this.executeYTMScript(enableScript);
    this.forceUpdateVolume();
  }

  private forceUpdateVolume(): void {
    this.executeYTMScript(forceUpdateVolume);
  }
}
