import { describe, it, expect } from 'vitest';
import { ABLoopController } from '@/services/tts/abLoop';

describe('ABLoopController', () => {
  it('walks idle -> a-set -> looping and rejects invalid ranges', () => {
    const loop = new ABLoopController(3);
    expect(loop.state).toBe('idle');

    expect(loop.setEnd(2)).toBe(false);
    expect(loop.setStart(2)).toBe(true);
    expect(loop.state).toBe('a-set');
    expect(loop.setEnd(1)).toBe(false);
    expect(loop.setEnd(2)).toBe(false);
    expect(loop.startLooping()).toBe(false);
    expect(loop.setEnd(3)).toBe(true);
    expect(loop.startLooping()).toBe(true);
    expect(loop.state).toBe('looping');
    expect(loop.aIndex).toBe(2);
    expect(loop.bIndex).toBe(3);
  });

  it('loops within [A, B] and finishes after the configured count', () => {
    const loop = new ABLoopController(3);
    loop.setStart(1);
    loop.setEnd(4);
    loop.startLooping();

    expect(loop.onSentenceCompleted(2)).toBe('continue');
    expect(loop.onSentenceCompleted(4)).toBe('loop');
    expect(loop.completedLoops).toBe(1);
    expect(loop.onSentenceCompleted(4)).toBe('loop');
    expect(loop.completedLoops).toBe(2);
    expect(loop.onSentenceCompleted(4)).toBe('finished');
    expect(loop.state).toBe('idle');
    expect(loop.aIndex).toBeNull();
    expect(loop.bIndex).toBeNull();
    expect(loop.onSentenceCompleted(4)).toBe('continue');
  });

  it('loops forever when maxLoops is null', () => {
    const loop = new ABLoopController(null);
    loop.setStart(0);
    loop.setEnd(1);
    loop.startLooping();
    for (let i = 0; i < 10; i++) {
      expect(loop.onSentenceCompleted(1)).toBe('loop');
    }
    expect(loop.completedLoops).toBe(10);
    expect(loop.state).toBe('looping');
  });

  it('resets on section change and on clear', () => {
    const loop = new ABLoopController(5);
    loop.onSectionChange(2);
    loop.setStart(3);
    loop.setEnd(5);
    loop.startLooping();
    expect(loop.state).toBe('looping');

    loop.onSectionChange(3);
    expect(loop.state).toBe('idle');
    expect(loop.aIndex).toBeNull();
    expect(loop.bIndex).toBeNull();

    loop.setStart(1);
    loop.setEnd(2);
    loop.clear();
    expect(loop.state).toBe('idle');
    expect(loop.maxLoops).toBe(5);
  });

  it('replacing A while looping drops B and restarts the count', () => {
    const loop = new ABLoopController(3);
    loop.setStart(0);
    loop.setEnd(2);
    loop.startLooping();
    loop.onSentenceCompleted(2);
    expect(loop.completedLoops).toBe(1);

    loop.setStart(5);
    expect(loop.state).toBe('a-set');
    expect(loop.aIndex).toBe(5);
    expect(loop.bIndex).toBeNull();
    expect(loop.completedLoops).toBe(0);
  });

  it('ignores invalid loop counts and indices', () => {
    const loop = new ABLoopController(3);
    loop.setMaxLoops(0);
    loop.setMaxLoops(-2);
    loop.setMaxLoops(Number.NaN);
    expect(loop.maxLoops).toBe(3);
    loop.setMaxLoops(4.8);
    expect(loop.maxLoops).toBe(4);

    expect(loop.setStart(-1)).toBe(false);
    expect(loop.setStart(1.5)).toBe(false);
    expect(loop.setStart(0)).toBe(true);
    expect(loop.setEnd(0.5)).toBe(false);
  });
});
