'use client';

import clsx from 'clsx';
import React from 'react';
import { useRouter } from 'next/navigation';
import {
  MdClose,
  MdOpenInNew,
  MdOutlinePause,
  MdPlayArrow,
  MdSkipNext,
  MdSkipPrevious,
} from 'react-icons/md';

import { useTtsPlayerStore } from '@/store/ttsPlayerStore';
import { useTranslation } from '@/hooks/useTranslation';
import { navigateToReader } from '@/utils/nav';

const RATE_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

const nextRate = (rate: number): number => {
  const index = RATE_OPTIONS.findIndex((option) => option >= rate - 0.001);
  return RATE_OPTIONS[(index + 1) % RATE_OPTIONS.length] ?? 1;
};

/**
 * Global mini player for background reading-aloud sessions. It is deliberately
 * self-contained: Wave 3 mounts it app-wide (Providers / library) and it keeps
 * working after the reader page unmounts because the session lives in the
 * global TTS player store.
 */
const MiniAudioPlayer: React.FC = () => {
  const _ = useTranslation();
  const router = useRouter();
  const session = useTtsPlayerStore((state) => state.session);
  const attachedReaderBookKey = useTtsPlayerStore((state) => state.attachedReaderBookKey);
  const togglePlay = useTtsPlayerStore((state) => state.togglePlay);
  const next = useTtsPlayerStore((state) => state.next);
  const previous = useTtsPlayerStore((state) => state.previous);
  const setRate = useTtsPlayerStore((state) => state.setRate);
  const stop = useTtsPlayerStore((state) => state.stop);

  if (!session || session.status === 'stopped') return null;
  if (attachedReaderBookKey === session.book.bookKey) return null;

  const isPlaying = session.status === 'playing';
  const sentence = session.sentences[session.currentIndex] || session.book.title;

  const handleOpen = () => {
    navigateToReader(router, [session.book.bookHash]);
  };

  return (
    <div
      data-testid='mini-audio-player'
      role='status'
      aria-label={`${_('Reading aloud')}: ${session.book.title}`}
      className={clsx(
        'fixed bottom-4 z-50 flex w-[min(92vw,420px)] items-center gap-2',
        'border-base-300 bg-base-200/95 end-4 rounded-2xl border p-2 shadow-xl backdrop-blur',
      )}
    >
      <button
        type='button'
        onClick={handleOpen}
        className='hover:bg-base-300/60 flex min-w-0 flex-1 items-center gap-2 rounded-xl p-1 text-start'
        title={_('Open Book')}
        aria-label={`${_('Open Book')}: ${session.book.title}`}
      >
        {session.book.coverUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={session.book.coverUrl}
            alt=''
            className='h-10 w-10 shrink-0 rounded-lg object-cover'
          />
        ) : (
          <span className='bg-base-300 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-xs'>
            {_('TTS')}
          </span>
        )}
        <span className='min-w-0 flex-1'>
          <span className='block truncate text-sm font-medium'>{session.book.title}</span>
          <span className='block truncate text-xs opacity-70'>{sentence}</span>
        </span>
      </button>

      <div className='flex shrink-0 items-center gap-0.5'>
        <button
          type='button'
          onClick={() => void previous()}
          className='hover:bg-base-300 rounded-full p-1.5'
          title={_('Previous Sentence')}
          aria-label={_('Previous Sentence')}
        >
          <MdSkipPrevious size={22} />
        </button>
        <button
          type='button'
          onClick={() => void togglePlay()}
          className='hover:bg-base-300 rounded-full p-1'
          title={isPlaying ? _('Pause') : _('Play')}
          aria-label={isPlaying ? _('Pause') : _('Play')}
        >
          {isPlaying ? <MdOutlinePause size={28} /> : <MdPlayArrow size={28} />}
        </button>
        <button
          type='button'
          onClick={() => void next()}
          className='hover:bg-base-300 rounded-full p-1.5'
          title={_('Next Sentence')}
          aria-label={_('Next Sentence')}
        >
          <MdSkipNext size={22} />
        </button>
        <button
          type='button'
          onClick={() => void setRate(nextRate(session.rate))}
          className='hover:bg-base-300 rounded-full px-1.5 py-1 text-xs tabular-nums'
          title={_('Playback Speed')}
          aria-label={_('Playback Speed')}
        >
          {session.rate}x
        </button>
        <button
          type='button'
          onClick={handleOpen}
          className='hover:bg-base-300 rounded-full p-1.5'
          title={_('Open Book')}
          aria-label={_('Open Book')}
        >
          <MdOpenInNew size={20} />
        </button>
        <button
          type='button'
          onClick={() => void stop()}
          className='hover:bg-base-300 rounded-full p-1.5'
          title={_('Stop reading aloud')}
          aria-label={_('Stop reading aloud')}
        >
          <MdClose size={22} />
        </button>
      </div>
    </div>
  );
};

export default MiniAudioPlayer;
