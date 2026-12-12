/** Zoom level (percent) above which PDF horizontal panning may be locked. */
export const PDF_ZOOM_LOCK_THRESHOLD = 100;

/**
 * Resolve the PDF horizontal-pan policy.
 *
 * - `null`/omitted: automatic — lock only when zoomed past 100%.
 * - `true`: the user explicitly locked, even at 100%.
 * - `false`: the user explicitly unlocked, even when zoomed in.
 *
 * The renderer side (`fixed-layout.horizontalScrollLocked`) applies the result;
 * this pure helper keeps the tri-state policy testable.
 */
export const shouldLockPdfHorizontalScroll = (
  zoomLevel: number,
  userLocked: boolean | null = null,
): boolean => {
  if (userLocked === true) return true;
  if (userLocked === false) return false;
  return zoomLevel > PDF_ZOOM_LOCK_THRESHOLD;
};
