// eslint-disable-next-line @typescript-eslint/no-unused-expressions
(function () {
  if (
    typeof window.HTMLMediaElement_volume !== "undefined" &&
    typeof window.HTMLMediaElement_volume.get !== "undefined" &&
    typeof window.HTMLMediaElement_volume.set !== "undefined"
  ) {
    // Restore the original volume property
    Object.defineProperty(HTMLMediaElement.prototype, "volume", {
      get: window.HTMLMediaElement_volume.get,
      set: window.HTMLMediaElement_volume.set
    });
    // So the enable script knows it can apply the curve again
    delete window.HTMLMediaElement_volume;
  }
});
