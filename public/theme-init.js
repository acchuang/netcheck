// Runs before the stylesheet so a high-contrast user never sees a frame of
// the dim wall. Anything but "contrast" (including values saved by earlier
// versions) is the wall. Storage key must match src/client/theme.ts.
try {
  if (localStorage.getItem("netcheck-theme") === "contrast") {
    document.documentElement.setAttribute("data-theme", "contrast");
  }
} catch (e) {
  /* private mode can throw on localStorage; the markup default stands */
}
