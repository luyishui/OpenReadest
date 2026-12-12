import { Book } from '@/types/book';
import { detectLanguage, isSameLang } from '@/utils/lang';
import { getLocale } from '@/utils/misc';

const DAILY_USAGE_KEY = 'translationDailyUsage';

export const saveDailyUsage = (usage: number, date?: string) => {
  if (typeof window !== 'undefined') {
    const isoDate = date || new Date().toISOString().split('T')[0]!;
    const dailyUsage = { [isoDate]: usage };
    localStorage.setItem(DAILY_USAGE_KEY, JSON.stringify(dailyUsage));
  }
};

export const getDailyUsage = (date?: string): number | null => {
  if (typeof window !== 'undefined') {
    const isoDate = date || new Date().toISOString().split('T')[0]!;
    const usage = localStorage.getItem(DAILY_USAGE_KEY);
    if (usage) {
      const dailyUsage = JSON.parse(usage);
      if (dailyUsage[isoDate]) {
        return dailyUsage[isoDate];
      }
    }
  }
  return null;
};

const normalizeLanguage = (language?: string | null): string => {
  const value = language?.trim();
  if (!value || value.toLowerCase() === 'und') return '';
  return value;
};

const getMetadataLanguage = (book: Book): string => {
  const language = book.metadata?.language;
  const value = Array.isArray(language) ? language.find((item) => !!item?.trim()) : language;
  return normalizeLanguage(value);
};

/**
 * Resolve the book language, including PDFs whose language only lives in the
 * document metadata (or not at all). For a PDF without metadata, callers can
 * pass a sample of the text layer; `franc-min` is used as the last resort so a
 * scanned/metadata-less PDF can still be translated once it has selectable text.
 */
export const resolveBookLanguage = (book?: Book | null, fallbackText?: string | null): string => {
  if (!book) return '';
  const primary = normalizeLanguage(book.primaryLanguage);
  if (primary) return primary;
  const metadata = getMetadataLanguage(book);
  if (metadata) return metadata;
  if (fallbackText && fallbackText.trim().length >= 20) {
    return normalizeLanguage(detectLanguage(fallbackText));
  }
  return '';
};

export const isTranslationAvailable = (
  book?: Book | null,
  targetLanguage?: string | null,
  fallbackText?: string | null,
) => {
  if (!book) {
    return false;
  }

  const primaryLanguage = resolveBookLanguage(book, fallbackText);
  if (!primaryLanguage) {
    return false;
  }

  if (targetLanguage && isSameLang(primaryLanguage, targetLanguage)) {
    return false;
  }

  if (!targetLanguage && isSameLang(primaryLanguage, getLocale())) {
    return false;
  }

  return true;
};
