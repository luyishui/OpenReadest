'use client';

import clsx from 'clsx';
import React, { useEffect, useRef } from 'react';
import { MdClose } from 'react-icons/md';

import { useTtsPlayerStore } from '@/store/ttsPlayerStore';
import { useTranslation } from '@/hooks/useTranslation';

type TTSLyricsViewProps = {
  bookKey?: string;
  onClose?: () => void;
};

/**
 * Lyrics-style follow-along view: the current chapter's sentences scroll with
 * the spoken mark, and tapping any line jumps playback to that sentence.
 */
const TTSLyricsView: React.FC<TTSLyricsViewProps> = ({ bookKey, onClose }) => {
  const _ = useTranslation();
  const session = useTtsPlayerStore((state) => state.session);
  const seekToSentence = useTtsPlayerStore((state) => state.seekToSentence);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  const bookHash = bookKey?.split('-')[0];
  const matchesBook = !bookHash || session?.book.bookHash === bookHash;
  const sentences = session && matchesBook ? session.sentences : [];
  const currentIndex = session?.currentIndex ?? -1;

  useEffect(() => {
    if (!session || currentIndex < 0) return;
    activeRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [currentIndex, session]);

  if (!session || !matchesBook) return null;

  return (
    <div
      data-testid='tts-lyrics-view'
      role='dialog'
      aria-modal='true'
      aria-label={_('Lyrics')}
      className='bg-base-100/95 fixed inset-0 z-50 flex flex-col backdrop-blur'
    >
      <header className='border-base-300 flex h-14 shrink-0 items-center justify-between border-b px-4'>
        <div className='min-w-0'>
          <div className='truncate text-sm font-medium'>{_('Lyrics')}</div>
          <div className='truncate text-xs opacity-70'>{session.book.title}</div>
        </div>
        {onClose && (
          <button
            type='button'
            onClick={onClose}
            className='hover:bg-base-300 rounded-full p-2'
            title={_('Close')}
            aria-label={_('Close')}
          >
            <MdClose size={22} />
          </button>
        )}
      </header>

      <div className='flex-1 overflow-y-auto px-4 py-6'>
        {sentences.length === 0 ? (
          <div className='mx-auto max-w-2xl text-center text-sm opacity-60'>
            {_('No lyrics available')}
          </div>
        ) : (
          <div className='mx-auto flex max-w-2xl flex-col gap-1.5'>
            {sentences.map((sentence, index) => {
              const active = index === currentIndex;
              return (
                <button
                  key={`${index}-${sentence.slice(0, 16)}`}
                  type='button'
                  ref={active ? activeRef : null}
                  onClick={() => void seekToSentence(index)}
                  aria-current={active ? 'true' : undefined}
                  data-testid={active ? 'tts-lyrics-active' : undefined}
                  className={clsx(
                    'rounded-xl px-3 py-2 text-start text-base leading-relaxed transition-colors',
                    'hover:bg-base-300/60',
                    active
                      ? 'bg-primary/15 text-primary font-medium'
                      : 'text-base-content/80 opacity-80',
                  )}
                >
                  {sentence}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default TTSLyricsView;
