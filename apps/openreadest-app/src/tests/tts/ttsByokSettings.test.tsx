import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

import TTSByokSettings from '@/app/reader/components/tts/TTSByokSettings';
import { DEFAULT_OPENAI_COMPATIBLE_CONFIG } from '@/services/tts/OpenAICompatibleTTSClient';
import type { TTSController } from '@/services/tts/TTSController';

const makeController = () =>
  ({
    getAudioCacheStats: vi.fn(async () => ({ count: 2, bytes: 2048 })),
    applyOpenAICompatibleConfig: vi.fn(async () => true),
    cacheCurrentChapter: vi.fn(async (_progress?: (done: number, total: number) => void) => ({
      cached: 0,
      synthesized: 2,
      total: 2,
      bytes: 2048,
    })),
    clearAudioCache: vi.fn(async () => {}),
  }) as unknown as TTSController;

beforeEach(() => localStorage.clear());
afterEach(() => cleanup());

describe('TTSByokSettings', () => {
  it('saves a custom voice config and clears it', async () => {
    const controller = makeController();
    const onSaved = vi.fn();
    render(<TTSByokSettings open controller={controller} onClose={vi.fn()} onSaved={onSaved} />);

    const baseUrl = screen.getByLabelText('Base URL') as HTMLInputElement;
    expect(baseUrl.value).toBe(DEFAULT_OPENAI_COMPATIBLE_CONFIG.baseUrl);

    fireEvent.change(baseUrl, { target: { value: 'http://localhost:8880/v1/audio/speech' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(controller.applyOpenAICompatibleConfig).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'http://localhost:8880/v1/audio/speech' }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Clear Custom Voice' }));
    await waitFor(() =>
      expect(controller.applyOpenAICompatibleConfig).toHaveBeenLastCalledWith(null),
    );
  });

  it('runs chapter caching and clears cache stats', async () => {
    const controller = makeController();
    render(<TTSByokSettings open controller={controller} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cache This Chapter' }));
    await waitFor(() => expect(controller.cacheCurrentChapter).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(controller.getAudioCacheStats).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Clear Cache' }));
    await waitFor(() => expect(controller.clearAudioCache).toHaveBeenCalledTimes(1));
  });
});
