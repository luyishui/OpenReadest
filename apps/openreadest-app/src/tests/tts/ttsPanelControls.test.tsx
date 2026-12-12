import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

import ABLoopControls from '@/app/reader/components/tts/ABLoopControls';
import { ABLoopSnapshot } from '@/services/tts/abLoop';

const idleLoop: ABLoopSnapshot = {
  state: 'idle',
  aIndex: null,
  bIndex: null,
  completedLoops: 0,
  maxLoops: 3,
  sectionIndex: 0,
};

const setup = (loop: ABLoopSnapshot = idleLoop, sentenceMode = false) => {
  const handlers = {
    onToggleSentenceMode: vi.fn(),
    onSetStart: vi.fn(),
    onSetEnd: vi.fn(),
    onClear: vi.fn(),
    onSetMaxLoops: vi.fn(),
  };
  render(<ABLoopControls loop={loop} sentenceMode={sentenceMode} {...handlers} />);
  return handlers;
};

afterEach(() => cleanup());

describe('ABLoopControls', () => {
  it('exposes A/B, clear, loop count and sentence-mode actions', () => {
    const handlers = setup();

    fireEvent.click(screen.getByRole('button', { name: 'Set loop start' }));
    fireEvent.click(screen.getByRole('button', { name: 'Set loop end' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear A-B loop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Single sentence mode' }));

    expect(handlers.onSetStart).toHaveBeenCalledTimes(1);
    expect(handlers.onSetEnd).toHaveBeenCalledTimes(1);
    expect(handlers.onClear).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleSentenceMode).toHaveBeenCalledTimes(1);
  });

  it('cycles the loop count 3x -> 5x -> infinite -> 3x', () => {
    const handlers = setup();
    const countButton = screen.getByRole('button', { name: 'Loop count' });
    expect(countButton.textContent).toBe('3x');

    fireEvent.click(countButton);
    expect(handlers.onSetMaxLoops).toHaveBeenLastCalledWith(5);

    cleanup();
    const infinite = setup({ ...idleLoop, maxLoops: null });
    fireEvent.click(screen.getByRole('button', { name: 'Loop count' }));
    expect(infinite.onSetMaxLoops).toHaveBeenLastCalledWith(3);
  });

  it('reflects the active sentence mode and A/B marks', () => {
    setup({ ...idleLoop, state: 'looping', aIndex: 1, bIndex: 4 }, true);
    expect(
      screen.getByRole('button', { name: 'Single sentence mode' }).getAttribute('aria-pressed'),
    ).toBe('true');
    expect(screen.getByRole('button', { name: 'Set loop start' }).textContent).toBe('A');
    expect(screen.getByRole('button', { name: 'Set loop end' }).textContent).toBe('B');
  });
});
