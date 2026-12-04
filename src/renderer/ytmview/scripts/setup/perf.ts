/**
 * Fixes for YouTube Music's own rendering hot paths.
 * Every patch here must give the same result as the code it wraps and must do nothing if YTM changes underneath it.
 */

type Badged = { badges?: unknown[] } | null | undefined;
type PaddingMethod = (this: HTMLElement, data: Badged) => boolean;

const PADDING_METHOD = "computeShouldAddPaddingToMenu";

function withoutLayoutRead(original: PaddingMethod): PaddingMethod {
  return function (this: HTMLElement, data: Badged) {
    const badges = data?.badges;
    if (!Array.isArray(badges) || !badges.some(badge => JSON.stringify(badge)?.includes('"RSS"'))) return false;
    return original.call(this, data);
  };
}

/**
 * ytmusic-responsive-list-item-renderer (every row in playlists, albums, the library, search results and
 * the home page's song shelves) computes `shouldAddPaddingToMenu` for each row it stamps. YTM reads
 * `#top-level-buttons.clientWidth` before checking whether the row even has a podcast (RSS) badge, so every
 * row forces a synchronous layout while content streams in.
 *
 * YTM's logic is `hasRssBadge && !(menuButtonsWidth > 0)`. When no badge mentions RSS the answer is
 * false whatever the width is, so we return false without touching layout and leave other rows to YTM.
 *
 * YTM assigns the method to each row instance rather than sharing it on the prototype, so a setter on the
 * prototype wraps it as it is assigned. If YTM ever puts it on the prototype instead, the setter is never
 * called and nothing changes.
 */
function skipListRowLayoutRead() {
  const tag = "ytmusic-responsive-list-item-renderer";
  customElements.whenDefined(tag).then(() => {
    const proto = customElements.get(tag)?.prototype;
    if (!proto) return;
    // Something on the prototype chain already defines it: YTM changed, leave it alone
    if (PADDING_METHOD in proto) return;

    Object.defineProperty(proto, PADDING_METHOD, {
      configurable: true,
      get: () => undefined,
      set(this: HTMLElement, value: unknown) {
        Object.defineProperty(this, PADDING_METHOD, {
          value: typeof value === "function" ? withoutLayoutRead(value as PaddingMethod) : value,
          writable: true,
          configurable: true,
          enumerable: true
        });
      }
    });
  });
}

/**
 * Every button in YTM contains invisible touch-feedback (ripple) elements styled with `will-change: opacity`.
 * That gives each of them its own GPU layer: a 160 song playlist has three buttons per row, which came to
 * more than 1,200 layers. Chromium re-sorts every layer on each frame that repaints anything (the progress
 * bar repaints constantly while playing), which cost ~35ms per frame: scrolling was capped near 60fps on a
 * 240Hz display, with regular hitches of several hundred ms.
 *
 * The ripples are only animated while a button is being pressed, and Chromium promotes an element to its own
 * layer for the duration of an opacity animation anyway, so they look and animate the same without the hint.
 */
const layerFixCss = `
  .ytSpecTouchFeedbackShapeStroke,
  .ytSpecTouchFeedbackShapeFill,
  yt-interaction .stroke,
  yt-interaction .fill {
    will-change: auto !important;
  }
`;

function reduceCompositedLayers() {
  // These scripts run from the preload, before the page has a <head>. A constructed sheet needs no DOM.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(layerFixCss);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

export default function initRenderingFixes() {
  // These are optimisations: a failure must never stop the rest of the YTMDesktop scripts from loading
  for (const fix of [reduceCompositedLayers, skipListRowLayoutRead]) {
    try {
      fix();
    } catch (error) {
      console.error("[ytmd-err(renderingFixes)]", error);
    }
  }
}
