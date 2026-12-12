/** Zoom level (percent) above which PDF horizontal panning may be locked. */
export const PDF_ZOOM_LOCK_THRESHOLD = 100;

/**
 * Whether the PDF view should lock horizontal panning. A user can lock it
 * manually even at 100%, and it becomes the default once the page is zoomed in
 * beyond 100%. The renderer side (fixed-layout `horizontalScrollLocked`) applies
 * the result; this pure helper keeps the policy testable.
 */
export const shouldLockPdfHorizontalScroll = (
  zoomLevel: number,
  userLocked: boolean = false,
): boolean => userLocked || zoomLevel > PDF_ZOOM_LOCK_THRESHOLD;
