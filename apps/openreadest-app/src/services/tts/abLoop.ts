/**
 * Pure A-B loop state machine for sentence-level TTS repeat practice.
 *
 * States:
 *   idle    -> no A/B marks
 *   a-set   -> A is set, B is not (or the pair is not looping yet)
 *   looping -> [A, B] is actively looping
 *
 * The controller owns playback; this class only answers "should playback loop
 * back to A or continue/finish?" after a sentence completes.
 */
export type ABLoopState = 'idle' | 'a-set' | 'looping';

export type ABLoopTick = 'continue' | 'loop' | 'finished';

export interface ABLoopSnapshot {
  state: ABLoopState;
  aIndex: number | null;
  bIndex: number | null;
  completedLoops: number;
  maxLoops: number | null;
  sectionIndex: number;
}

export class ABLoopController {
  #state: ABLoopState = 'idle';
  #aIndex: number | null = null;
  #bIndex: number | null = null;
  #completedLoops = 0;
  #maxLoops: number | null = 3;
  #sectionIndex = -1;

  constructor(maxLoops: number | null = 3) {
    this.setMaxLoops(maxLoops);
  }

  get state(): ABLoopState {
    return this.#state;
  }

  get aIndex(): number | null {
    return this.#aIndex;
  }

  get bIndex(): number | null {
    return this.#bIndex;
  }

  get completedLoops(): number {
    return this.#completedLoops;
  }

  get maxLoops(): number | null {
    return this.#maxLoops;
  }

  get sectionIndex(): number {
    return this.#sectionIndex;
  }

  /** Set (or replace) the A sentence. Clears B and restarts the loop count. */
  setStart(index: number): boolean {
    if (!Number.isInteger(index) || index < 0) return false;
    this.#aIndex = index;
    this.#bIndex = null;
    this.#completedLoops = 0;
    this.#state = 'a-set';
    return true;
  }

  /** Set B. B must be after A; invalid values are rejected. */
  setEnd(index: number): boolean {
    if (!Number.isInteger(index) || index < 0) return false;
    if (this.#aIndex === null || index <= this.#aIndex) return false;
    this.#bIndex = index;
    this.#completedLoops = 0;
    this.#state = 'a-set';
    return true;
  }

  /** Begin looping. Requires a valid [A, B] pair with B > A. */
  startLooping(): boolean {
    if (this.#aIndex === null || this.#bIndex === null) return false;
    if (this.#bIndex <= this.#aIndex) return false;
    this.#state = 'looping';
    this.#completedLoops = 0;
    return true;
  }

  /** `null` means loop forever; invalid counts are ignored. */
  setMaxLoops(maxLoops: number | null): void {
    if (maxLoops === null) {
      this.#maxLoops = null;
      return;
    }
    if (Number.isFinite(maxLoops) && maxLoops > 0) {
      this.#maxLoops = Math.floor(maxLoops);
    }
  }

  /**
   * Call after the sentence at `index` finishes.
   * - 'continue': keep playing normally
   * - 'loop': jump back to A
   * - 'finished': loop limit reached; A/B state has been cleared
   */
  onSentenceCompleted(index: number): ABLoopTick {
    if (this.#state !== 'looping' || this.#aIndex === null || this.#bIndex === null) {
      return 'continue';
    }
    if (index < this.#bIndex) return 'continue';

    this.#completedLoops += 1;
    if (this.#maxLoops !== null && this.#completedLoops >= this.#maxLoops) {
      this.clear();
      return 'finished';
    }
    return 'loop';
  }

  /** A chapter change invalidates sentence indices; reset the loop. */
  onSectionChange(sectionIndex: number): void {
    if (this.#sectionIndex === sectionIndex) return;
    this.#sectionIndex = sectionIndex;
    if (this.#state !== 'idle') {
      this.clear();
    }
  }

  clear(): void {
    this.#state = 'idle';
    this.#aIndex = null;
    this.#bIndex = null;
    this.#completedLoops = 0;
  }

  snapshot(): ABLoopSnapshot {
    return {
      state: this.#state,
      aIndex: this.#aIndex,
      bIndex: this.#bIndex,
      completedLoops: this.#completedLoops,
      maxLoops: this.#maxLoops,
      sectionIndex: this.#sectionIndex,
    };
  }
}
