/** Root class that activates the PDF-only dark inversion rule. */
export const PDF_DARK_INVERT_CLASS = 'pdf-dark-invert';

export interface PdfDarkInvertOptions {
  brightness?: number;
  contrast?: number;
}

/**
 * Dark-mode filter for PDF canvases. A plain `invert(100%)` turns colour
 * illustrations into negatives; `invert(1) hue-rotate(180deg)` restores their
 * approximate hue, while a small brightness/contrast reduction keeps white
 * paper from glowing. Returns null when inversion is disabled.
 */
export const getPdfDarkInvertFilter = (
  isDarkMode: boolean,
  invertImgColorInDark: boolean,
  options: PdfDarkInvertOptions = {},
): string | null => {
  if (!isDarkMode || !invertImgColorInDark) return null;
  const brightness = Math.min(1.5, Math.max(0.5, options.brightness ?? 0.9));
  const contrast = Math.min(1.5, Math.max(0.5, options.contrast ?? 0.95));
  return `invert(1) hue-rotate(180deg) brightness(${brightness}) contrast(${contrast})`;
};

/**
 * Toggle the root class/CSS variable that `applyFixedlayoutStyles` targets.
 * The class is only added for PDF documents; EPUB images keep the existing
 * theme behavior.
 */
export const applyPdfDarkInvert = (doc: Document, filter: string | null) => {
  const root = doc.documentElement;
  if (!root) return;
  if (filter) {
    root.classList.add(PDF_DARK_INVERT_CLASS);
    root.style.setProperty('--pdf-dark-invert-filter', filter);
  } else {
    root.classList.remove(PDF_DARK_INVERT_CLASS);
    root.style.removeProperty('--pdf-dark-invert-filter');
  }
};
