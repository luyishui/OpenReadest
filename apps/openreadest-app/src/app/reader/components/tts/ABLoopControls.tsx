import clsx from 'clsx';
import React from 'react';
import { MdClose, MdRepeatOne } from 'react-icons/md';

import { ABLoopSnapshot } from '@/services/tts/abLoop';
import { useTranslation } from '@/hooks/useTranslation';

export type ABLoopControlsProps = {
  loop: ABLoopSnapshot;
  sentenceMode: boolean;
  onToggleSentenceMode: () => void;
  onSetStart: () => void;
  onSetEnd: () => void;
  onClear: () => void;
  onSetMaxLoops: (maxLoops: number | null) => void;
};

const LOOP_COUNTS: (number | null)[] = [3, 5, null];

const nextLoopCount = (current: number | null): number | null => {
  const index = LOOP_COUNTS.findIndex((count) => count === current);
  return LOOP_COUNTS[(index + 1) % LOOP_COUNTS.length] ?? 3;
};

const ABLoopControls: React.FC<ABLoopControlsProps> = ({
  loop,
  sentenceMode,
  onToggleSentenceMode,
  onSetStart,
  onSetEnd,
  onClear,
  onSetMaxLoops,
}) => {
  const _ = useTranslation();
  const hasA = loop.aIndex !== null;
  const hasB = loop.bIndex !== null;
  const looping = loop.state === 'looping';

  return (
    <div
      data-testid='ab-loop-controls'
      className='flex items-center justify-center gap-1.5 text-xs'
    >
      <button
        type='button'
        onClick={onToggleSentenceMode}
        aria-pressed={sentenceMode}
        aria-label={_('Single sentence mode')}
        title={_('Single sentence mode')}
        className={clsx(
          'rounded-full p-1 transition-colors',
          sentenceMode ? 'bg-primary/15 text-primary' : 'hover:bg-base-300',
        )}
      >
        <MdRepeatOne size={18} />
      </button>

      <button
        type='button'
        onClick={onSetStart}
        aria-label={_('Set loop start')}
        title={_('Set loop start')}
        className={clsx(
          'h-6 min-w-6 rounded-full px-1 font-medium transition-colors',
          hasA ? 'bg-primary/15 text-primary' : 'hover:bg-base-300',
        )}
      >
        A
      </button>
      <button
        type='button'
        onClick={onSetEnd}
        aria-label={_('Set loop end')}
        title={_('Set loop end')}
        className={clsx(
          'h-6 min-w-6 rounded-full px-1 font-medium transition-colors',
          hasB ? 'bg-primary/15 text-primary' : 'hover:bg-base-300',
        )}
      >
        B
      </button>
      <button
        type='button'
        onClick={() => onSetMaxLoops(nextLoopCount(loop.maxLoops))}
        aria-label={_('Loop count')}
        title={_('Loop count')}
        className={clsx(
          'h-6 rounded-full px-1.5 tabular-nums transition-colors',
          looping ? 'text-primary' : 'hover:bg-base-300',
        )}
      >
        {loop.maxLoops === null ? '∞' : `${loop.maxLoops}x`}
      </button>
      <button
        type='button'
        onClick={onClear}
        aria-label={_('Clear A-B loop')}
        title={_('Clear A-B loop')}
        className='hover:bg-base-300 rounded-full p-1 transition-colors'
      >
        <MdClose size={16} />
      </button>
    </div>
  );
};

export default ABLoopControls;
