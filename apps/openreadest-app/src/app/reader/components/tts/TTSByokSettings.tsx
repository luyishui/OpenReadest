'use client';

import clsx from 'clsx';
import React, { useEffect, useRef, useState } from 'react';
import { MdClose } from 'react-icons/md';

import { TTSController } from '@/services/tts/TTSController';
import {
  DEFAULT_OPENAI_COMPATIBLE_CONFIG,
  isOpenAICompatibleConfigValid,
  loadOpenAICompatibleConfig,
  normalizeOpenAICompatibleConfig,
  OpenAICompatibleConfig,
  saveOpenAICompatibleConfig,
  clearOpenAICompatibleConfig,
} from '@/services/tts/OpenAICompatibleTTSClient';
import { AudioCacheStats } from '@/services/tts/audioCache';
import { useTranslation } from '@/hooks/useTranslation';
import { eventDispatcher } from '@/utils/event';

type TTSByokSettingsProps = {
  open: boolean;
  controller: TTSController | null;
  onClose: () => void;
  onSaved: () => void;
};

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

const TTSByokSettings: React.FC<TTSByokSettingsProps> = ({
  open,
  controller,
  onClose,
  onSaved,
}) => {
  const _ = useTranslation();
  const [config, setConfig] = useState<OpenAICompatibleConfig>(() => {
    return loadOpenAICompatibleConfig() ?? { ...DEFAULT_OPENAI_COMPATIBLE_CONFIG };
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [stats, setStats] = useState<AudioCacheStats>({ count: 0, bytes: 0 });
  const [cacheProgress, setCacheProgress] = useState<{ done: number; total: number } | null>(null);
  const [cacheError, setCacheError] = useState('');
  const cacheAbortRef = useRef<AbortController | null>(null);

  const refreshStats = async () => {
    if (!controller) return;
    try {
      setStats(await controller.getAudioCacheStats());
    } catch {
      // Cache storage may be unavailable; keep the last known stats.
    }
  };

  useEffect(() => {
    if (!open) return;
    setConfig(loadOpenAICompatibleConfig() ?? { ...DEFAULT_OPENAI_COMPATIBLE_CONFIG });
    setError('');
    setCacheError('');
    void refreshStats();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, controller]);

  if (!open) return null;

  const update = <K extends keyof OpenAICompatibleConfig>(
    key: K,
    value: OpenAICompatibleConfig[K],
  ) => {
    setConfig((current) => ({ ...current, [key]: value }));
  };

  const handleSave = async () => {
    const normalized = normalizeOpenAICompatibleConfig(config);
    if (!isOpenAICompatibleConfigValid(normalized)) {
      setError(_('Enter a valid http(s) Base URL, model, voice and output format'));
      return;
    }
    if (!controller) return;
    setSaving(true);
    setError('');
    try {
      saveOpenAICompatibleConfig(normalized);
      const ok = await controller.applyOpenAICompatibleConfig(normalized);
      if (!ok) {
        setError(_('Could not initialize the custom TTS service'));
        return;
      }
      setConfig(normalized);
      onSaved();
      eventDispatcher.dispatch('toast', {
        message: _('Custom voice service saved'),
        type: 'success',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleClearConfig = async () => {
    if (!controller) return;
    setSaving(true);
    try {
      clearOpenAICompatibleConfig();
      await controller.applyOpenAICompatibleConfig(null);
      setConfig({ ...DEFAULT_OPENAI_COMPATIBLE_CONFIG });
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  const handleCacheChapter = async () => {
    if (!controller || cacheProgress) return;
    const abort = new AbortController();
    cacheAbortRef.current = abort;
    setCacheError('');
    setCacheProgress({ done: 0, total: 0 });
    try {
      await controller.cacheCurrentChapter(
        (done, total) => setCacheProgress({ done, total }),
        abort.signal,
      );
      await refreshStats();
      eventDispatcher.dispatch('toast', {
        message: _('Chapter audio cached'),
        type: 'success',
      });
    } catch (err) {
      if (!abort.signal.aborted) {
        setCacheError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      cacheAbortRef.current = null;
      setCacheProgress(null);
    }
  };

  const handleClearCache = async () => {
    if (!controller) return;
    await controller.clearAudioCache();
    await refreshStats();
  };

  return (
    <div
      data-testid='tts-byok-settings'
      role='dialog'
      aria-modal='true'
      aria-label={_('Custom Voice Service')}
      className='fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm'
    >
      <div className='bg-base-100 max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl p-4 shadow-2xl'>
        <div className='mb-3 flex items-center justify-between'>
          <h2 className='text-base font-semibold'>{_('Custom Voice Service')}</h2>
          <button
            type='button'
            onClick={onClose}
            className='hover:bg-base-300 rounded-full p-1.5'
            aria-label={_('Close')}
          >
            <MdClose size={20} />
          </button>
        </div>

        <div className='flex flex-col gap-3 text-sm'>
          <label className='flex flex-col gap-1'>
            <span>{_('Base URL')}</span>
            <input
              className='input input-bordered input-sm'
              value={config.baseUrl}
              onChange={(e) => update('baseUrl', e.target.value)}
              placeholder='https://api.openai.com/v1/audio/speech'
              spellCheck={false}
            />
          </label>
          <label className='flex flex-col gap-1'>
            <span>{_('API Key')}</span>
            <input
              className='input input-bordered input-sm'
              type='password'
              autoComplete='off'
              value={config.apiKey}
              onChange={(e) => update('apiKey', e.target.value)}
              placeholder={_('Optional for local services')}
            />
          </label>
          <div className='grid grid-cols-2 gap-2'>
            <label className='flex flex-col gap-1'>
              <span>{_('Model')}</span>
              <input
                className='input input-bordered input-sm'
                value={config.model}
                onChange={(e) => update('model', e.target.value)}
              />
            </label>
            <label className='flex flex-col gap-1'>
              <span>{_('Voice')}</span>
              <input
                className='input input-bordered input-sm'
                value={config.voice}
                onChange={(e) => update('voice', e.target.value)}
              />
            </label>
          </div>
          <label className='flex flex-col gap-1'>
            <span>{_('Output Format')}</span>
            <select
              className='select select-bordered select-sm'
              value={config.format}
              onChange={(e) => update('format', e.target.value as OpenAICompatibleConfig['format'])}
            >
              <option value='mp3'>mp3</option>
              <option value='opus'>opus</option>
              <option value='wav'>wav</option>
            </select>
          </label>

          {error && <div className='text-error text-xs'>{error}</div>}

          <div className='flex justify-end gap-2'>
            <button type='button' className='btn btn-ghost btn-sm' onClick={handleClearConfig}>
              {_('Clear Custom Voice')}
            </button>
            <button
              type='button'
              className='btn btn-primary btn-sm'
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {_('Save')}
            </button>
          </div>
        </div>

        <div className='border-base-300 mt-4 border-t pt-3 text-sm'>
          <div className='mb-2 font-medium'>{_('Offline Chapter Audio')}</div>
          <div className='mb-2 flex items-center justify-between text-xs opacity-70'>
            <span>
              {_('{{count}} cached clips', { count: stats.count })} · {formatBytes(stats.bytes)}
            </span>
            <button
              type='button'
              className='btn btn-ghost btn-xs'
              onClick={() => void handleClearCache()}
            >
              {_('Clear Cache')}
            </button>
          </div>
          {cacheProgress ? (
            <div className='flex items-center gap-2'>
              <progress
                className='progress progress-primary flex-1'
                value={cacheProgress.done}
                max={Math.max(cacheProgress.total, 1)}
              />
              <span className='text-xs tabular-nums'>
                {cacheProgress.done}/{cacheProgress.total || '?'}
              </span>
              <button
                type='button'
                className='btn btn-ghost btn-xs'
                onClick={() => cacheAbortRef.current?.abort()}
              >
                {_('Cancel')}
              </button>
            </div>
          ) : (
            <button
              type='button'
              className={clsx('btn btn-outline btn-sm w-full')}
              onClick={() => void handleCacheChapter()}
            >
              {_('Cache This Chapter')}
            </button>
          )}
          {cacheError && <div className='text-error mt-1 text-xs'>{cacheError}</div>}
        </div>
      </div>
    </div>
  );
};

export default TTSByokSettings;
