import { useTranslation } from '@/hooks/useTranslation';
import { PDF_ZOOM_LOCK_THRESHOLD } from './pdfZoomLock';

export interface PdfZoomLockToggleProps {
  /** Current PDF zoom level in percent (100 = fit/actual size). */
  zoomLevel: number;
  locked: boolean;
  onToggle: (locked: boolean) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Small toggle shown only after the PDF is zoomed past 100%. It controls the
 * fixed-layout renderer's `horizontalScrollLocked` property (via the Wave 3
 * wiring), preventing a one-finger down-scroll from drifting sideways on a
 * tablet/phone.
 */
export const PdfZoomLockToggle = ({
  zoomLevel,
  locked,
  onToggle,
  disabled = false,
  className = '',
}: PdfZoomLockToggleProps) => {
  const _ = useTranslation();
  if (zoomLevel <= PDF_ZOOM_LOCK_THRESHOLD) return null;

  const label = locked ? _('Unlock horizontal panning') : _('Lock horizontal panning');

  return (
    <button
      type='button'
      data-testid='pdf-zoom-lock-toggle'
      aria-label={label}
      aria-pressed={locked}
      title={label}
      disabled={disabled}
      onClick={() => onToggle(!locked)}
      className={`inline-flex items-center justify-center rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
        locked
          ? 'border-blue-500 bg-blue-500 text-white'
          : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
      } ${disabled ? 'cursor-not-allowed opacity-50' : ''} ${className}`}
    >
      <span aria-hidden='true' className='mr-1'>
        {locked ? '↔' : '↕'}
      </span>
      {locked ? _('Locked') : _('Unlocked')}
    </button>
  );
};

export default PdfZoomLockToggle;
