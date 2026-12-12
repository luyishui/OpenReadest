import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@/hooks/useTranslation';
import {
  clampSplitRatio,
  DEFAULT_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
} from '@/store/parallelViewStore';

/**
 * CSS Grid template for a two-pane parallel view. Both tracks can shrink to
 * zero (`minmax(0, …)`) so a long book title or a wide PDF cannot force the
 * grid wider than the viewport.
 */
export const getSplitGridTemplate = (ratio: number): string => {
  const clamped = clampSplitRatio(ratio);
  return `minmax(0, ${clamped}fr) minmax(0, ${1 - clamped}fr)`;
};

const clampWithBounds = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export interface ParallelSplitHandleProps {
  /** Left pane fraction, 0.2–0.8. */
  ratio: number;
  onRatioChange: (ratio: number) => void;
  onReset?: () => void;
  minRatio?: number;
  maxRatio?: number;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}

/**
 * Standalone draggable divider for the parallel (双屏对照) view.
 *
 * The handle is absolutely positioned at `ratio * 100%` of its parent, so the
 * parent only needs `position: relative` and the two panes can use
 * `getSplitGridTemplate(ratio)`. Pointer events cover mouse, touch and pen;
 * keyboard users can resize with the arrow keys and reset with Enter/Space.
 *
 * This component is intentionally independent of BooksGrid/FoliateViewer so
 * Wave 3 can mount it without touching the frozen hub files.
 */
export const ParallelSplitHandle = ({
  ratio,
  onRatioChange,
  onReset,
  minRatio = MIN_SPLIT_RATIO,
  maxRatio = MAX_SPLIT_RATIO,
  disabled = false,
  className = '',
  ariaLabel,
}: ParallelSplitHandleProps) => {
  const _ = useTranslation();
  const handleRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const normalized = clampWithBounds(ratio, minRatio, maxRatio);
  const normalizedPercent = Math.round(normalized * 100);

  const updateFromClientX = useCallback(
    (clientX: number) => {
      if (disabled) return;
      const parent = handleRef.current?.parentElement;
      const rect = parent?.getBoundingClientRect();
      if (!rect || !(rect.width > 0)) return;
      const next = clampWithBounds((clientX - rect.left) / rect.width, minRatio, maxRatio);
      onRatioChange(next);
    },
    [disabled, maxRatio, minRatio, onRatioChange],
  );

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => {
      event.preventDefault();
      updateFromClientX(event.clientX);
    };
    const onUp = () => setDragging(false);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [dragging, updateFromClientX]);

  const reset = () => {
    if (disabled) return;
    if (onReset) onReset();
    else onRatioChange(DEFAULT_SPLIT_RATIO);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = 0.02;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowUp':
        next = normalized - step;
        break;
      case 'ArrowRight':
      case 'ArrowDown':
        next = normalized + step;
        break;
      case 'Home':
        next = minRatio;
        break;
      case 'End':
        next = maxRatio;
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        reset();
        return;
      default:
        return;
    }
    event.preventDefault();
    onRatioChange(clampWithBounds(next, minRatio, maxRatio));
  };

  return (
    // A separator is the correct ARIA role for a splitter; it is focusable and
    // exposes aria-valuenow, so pointer/keyboard handlers are intentional.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={handleRef}
      role='separator'
      aria-orientation='vertical'
      aria-valuemin={Math.round(minRatio * 100)}
      aria-valuemax={Math.round(maxRatio * 100)}
      aria-valuenow={normalizedPercent}
      aria-label={ariaLabel ?? _('Drag to resize parallel view')}
      title={_('Drag to resize; double click to reset')}
      tabIndex={disabled ? -1 : 0}
      data-testid='parallel-split-handle'
      data-dragging={dragging ? 'true' : 'false'}
      className={`${disabled ? 'cursor-default' : 'cursor-col-resize'} group absolute inset-y-0 z-20 flex select-none items-center justify-center ${className}`}
      style={{
        left: `${normalized * 100}%`,
        width: 10,
        transform: 'translateX(-50%)',
        touchAction: 'none',
      }}
      onPointerDown={(event) => {
        if (disabled) return;
        event.preventDefault();
        setDragging(true);
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // jsdom / older WebViews do not implement pointer capture.
        }
      }}
      onPointerUp={(event) => {
        setDragging(false);
        try {
          event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore unsupported pointer capture.
        }
      }}
      onDoubleClick={(event) => {
        event.preventDefault();
        reset();
      }}
      onKeyDown={handleKeyDown}
    >
      <span
        aria-hidden='true'
        className='pointer-events-none rounded-full bg-gray-400 opacity-70 transition-opacity group-hover:opacity-100'
        style={{ width: 4, height: 40 }}
      />
    </div>
  );
};

export default ParallelSplitHandle;
