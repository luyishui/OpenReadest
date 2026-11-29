'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RiDownloadCloud2Line, RiGithubLine } from 'react-icons/ri';
import { relaunch } from '@tauri-apps/plugin-process';
import { useTranslation } from '@/hooks/useTranslation';
import { isTauriAppPlatform } from '@/services/environment';
import { DOWNLOAD_READEST_URL } from '@/services/constants';
import { checkForAppUpdates, type AvailableUpdate } from '@/helpers/updater';
import { eventDispatcher } from '@/utils/event';
import { openExternalUrl } from '@/utils/open';
import { getAppVersion } from '@/utils/version';
import Dialog from './Dialog';

const PROJECT_HOMEPAGE = 'https://github.com/luyishui/OpenReadest';
const RELEASE_PAGE = DOWNLOAD_READEST_URL;

type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'installed'
  | 'error'
  | 'web';

export const setUpdateDialogVisible = (visible: boolean) => {
  const dialog = document.getElementById('update_window');
  if (dialog) {
    const event = new CustomEvent('setDialogVisibility', {
      detail: { visible },
    });
    dialog.dispatchEvent(event);
  }
};

export const UpdateWindow = () => {
  const _ = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [status, setStatus] = useState<UpdateStatus>('idle');
  const [available, setAvailable] = useState<AvailableUpdate | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const availableRef = useRef<AvailableUpdate | null>(null);

  const currentVersion = getAppVersion();

  const openUpdateTarget = async (url: string) => {
    const opened = await openExternalUrl(url);
    if (!opened) {
      eventDispatcher.dispatch('toast', {
        message: _('链接打开失败，请稍后再试。'),
        type: 'warning',
      });
    }
  };

  const runCheck = useCallback(async () => {
    if (!isTauriAppPlatform()) {
      setStatus('web');
      return;
    }
    if (status === 'downloading') return;

    if (status !== 'installed' && availableRef.current?.desktopUpdate) {
      void availableRef.current.desktopUpdate.close();
      availableRef.current = null;
    }

    setStatus('checking');
    setAvailable(null);
    setProgress(null);
    setError(null);

    try {
      const update = await checkForAppUpdates(_, false);
      if (update) {
        setAvailable(update);
        setStatus('available');
      } else {
        setStatus('up-to-date');
      }
    } catch (err) {
      console.error('Update check failed', err);
      setError(err instanceof Error ? err.message : String(err));
      setStatus('error');
    }
  }, [_, status]);

  const downloadAndInstall = useCallback(async () => {
    const update = available?.desktopUpdate;
    if (!update) return;

    setStatus('downloading');
    setProgress(0);
    setError(null);

    try {
      let total = 0;
      let downloaded = 0;

      await update.downloadAndInstall((event) => {
        if (event.event === 'Started') {
          total = event.data.contentLength ?? 0;
          setProgress(0);
        } else if (event.event === 'Progress') {
          downloaded += event.data.chunkLength;
          setProgress(total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null);
        } else if (event.event === 'Finished') {
          setProgress(100);
        }
      });

      setStatus('installed');
    } catch (err) {
      console.error('Update download failed', err);
      setError(err instanceof Error ? err.message : String(err));
      setStatus('error');
    }
  }, [available]);

  const restartApp = async () => {
    try {
      await relaunch();
    } catch (err) {
      console.error('Failed to relaunch app', err);
      eventDispatcher.dispatch('toast', {
        message: _('重启失败，请手动关闭并重新打开应用。'),
        type: 'warning',
      });
    }
  };

  const handleClose = () => {
    if (status !== 'downloading' && status !== 'installed') {
      const update = availableRef.current?.desktopUpdate;
      if (update) void update.close();
      availableRef.current = null;
      setAvailable(null);
    }
    setIsOpen(false);
  };

  useEffect(() => {
    availableRef.current = available;
  }, [available]);

  useEffect(() => {
    return () => {
      const update = availableRef.current?.desktopUpdate;
      if (update) void update.close();
    };
  }, []);

  useEffect(() => {
    const handleCustomEvent = (event: CustomEvent) => {
      const visible = Boolean(event.detail.visible);
      setIsOpen(visible);
      if (visible) {
        void runCheck();
      }
    };

    const el = document.getElementById('update_window');
    if (el) {
      el.addEventListener('setDialogVisibility', handleCustomEvent as EventListener);
    }

    return () => {
      if (el) {
        el.removeEventListener('setDialogVisibility', handleCustomEvent as EventListener);
      }
    };
  }, [runCheck]);

  const renderStatus = () => {
    if (status === 'checking') {
      return (
        <div className='text-base-content/70 flex items-center gap-3 text-sm'>
          <span className='loading loading-spinner loading-sm' />
          {_('正在检查更新…')}
        </div>
      );
    }

    if (status === 'up-to-date' || status === 'web') {
      return (
        <div className='space-y-2'>
          <p className='text-base-content text-sm font-semibold'>
            {status === 'up-to-date' ? _('当前已是最新版本') : _('当前版本 {{version}}', { version: currentVersion })}
          </p>
          <p className='text-base-content/70 text-sm leading-6'>
            {status === 'up-to-date'
              ? _('暂时没有发现可用的新版本。')
              : _('网页版请前往 GitHub Releases 查看最新版本。')}
          </p>
        </div>
      );
    }

    if (status === 'available' && available) {
      return (
        <div className='space-y-4'>
          <div className='space-y-1'>
            <p className='text-base-content text-lg font-black'>
              {_('新版本 {{version}}', { version: available.version })}
            </p>
            <p className='text-base-content/60 text-xs'>
              {_('当前版本 {{version}}', { version: currentVersion })}
            </p>
          </div>

          {available.notes && (
            <div className='text-base-content/75 themed-scrollbar max-h-40 overflow-y-auto whitespace-pre-wrap text-sm leading-6'>
              {available.notes}
            </div>
          )}

          {available.desktopUpdate ? (
            <button
              type='button'
              className='btn bg-base-content text-base-100 hover:bg-base-content/90 active:bg-base-content h-12 w-full rounded-2xl border-none shadow-none'
              onClick={() => void downloadAndInstall()}
            >
              <RiDownloadCloud2Line className='h-4 w-4' />
              {_('下载并安装')}
            </button>
          ) : available.downloadUrl ? (
            <div className='space-y-2'>
              <button
                type='button'
                className='btn bg-base-content text-base-100 hover:bg-base-content/90 active:bg-base-content h-12 w-full rounded-2xl border-none shadow-none'
                onClick={() => void openUpdateTarget(available.downloadUrl!)}
              >
                <RiDownloadCloud2Line className='h-4 w-4' />
                {_('下载 APK')}
              </button>
              <p className='text-base-content/60 text-xs leading-5'>
                {_('首次从旧版本升级时，如果覆盖安装失败，请先卸载旧版本再安装。')}
              </p>
            </div>
          ) : (
            <button
              type='button'
              className='btn bg-base-content text-base-100 hover:bg-base-content/90 active:bg-base-content h-12 w-full rounded-2xl border-none shadow-none'
              onClick={() => void openUpdateTarget(RELEASE_PAGE)}
            >
              <RiDownloadCloud2Line className='h-4 w-4' />
              {_('查看最新版本')}
            </button>
          )}
        </div>
      );
    }

    if (status === 'downloading') {
      return (
        <div className='space-y-3'>
          <p className='text-base-content text-sm font-semibold'>
            {progress === null ? _('正在下载…') : _('正在下载… {{progress}}%', { progress })}
          </p>
          {progress === null ? (
            <progress className='progress progress-primary w-full' />
          ) : (
            <progress className='progress progress-primary w-full' value={progress} max={100} />
          )}
          <p className='text-base-content/60 text-xs'>
            {_('下载完成后会自动安装，请保持应用开启。')}
          </p>
        </div>
      );
    }

    if (status === 'installed') {
      return (
        <div className='space-y-3'>
          <p className='text-base-content text-sm font-semibold'>{_('安装完成，重启应用')}</p>
          <p className='text-base-content/70 text-sm leading-6'>
            {_('新版本已经安装，重启后生效。')}
          </p>
          <button
            type='button'
            className='btn bg-base-content text-base-100 hover:bg-base-content/90 active:bg-base-content h-12 w-full rounded-2xl border-none shadow-none'
            onClick={() => void restartApp()}
          >
            {_('立即重启')}
          </button>
          <button
            type='button'
            className='btn border-base-300 bg-base-100 text-base-content hover:bg-base-100 h-11 w-full rounded-2xl shadow-none'
            onClick={handleClose}
          >
            {_('稍后重启')}
          </button>
        </div>
      );
    }

    if (status === 'error') {
      return (
        <div className='space-y-3'>
          <p className='text-base-content text-sm font-semibold'>{_('更新检查失败')}</p>
          <p className='text-base-content/70 break-words text-sm leading-6'>
            {error || _('请稍后重试。')}
          </p>
          <div className='grid gap-2 sm:grid-cols-2'>
            <button
              type='button'
              className='btn bg-base-content text-base-100 hover:bg-base-content/90 active:bg-base-content h-11 rounded-2xl border-none shadow-none'
              onClick={() => void runCheck()}
            >
              {_('重试')}
            </button>
            <button
              type='button'
              className='btn border-base-300 bg-base-100 text-base-content hover:bg-base-100 h-11 rounded-2xl shadow-none'
              onClick={() => void openUpdateTarget(RELEASE_PAGE)}
            >
              {_('打开 Release 页面')}
            </button>
          </div>
        </div>
      );
    }

    return null;
  };

  return (
    <Dialog
      id='update_window'
      isOpen={isOpen}
      title={_('检查更新')}
      onClose={handleClose}
      boxClassName='sm:!w-[540px] sm:!max-w-[92vw] sm:h-auto'
      contentClassName='px-5 pb-6 sm:px-6'
    >
      {isOpen && (
        <div className='flex flex-col gap-5 py-2'>
          <div className='bg-base-200 rounded-[28px] p-5 shadow-[0_18px_60px_rgba(0,0,0,0.08)] ring-1 ring-black/5'>
            <div className='space-y-2'>
              <p className='text-neutral-content/50 text-[11px] font-semibold uppercase tracking-[0.28em]'>
                {_('OpenReadest Update')}
              </p>
              <h2 className='text-base-content text-2xl font-black tracking-tight'>
                {_('当前版本 {{version}}', { version: currentVersion })}
              </h2>
            </div>
            <div className='mt-4'>{renderStatus()}</div>
          </div>

          <div className='bg-base-200 grid gap-3 rounded-[28px] p-4 shadow-[0_18px_50px_rgba(0,0,0,0.08)] ring-1 ring-black/5 sm:grid-cols-2'>
            <button
              type='button'
              className='btn border-base-300 bg-base-100 text-base-content hover:bg-base-100 hover:text-base-content active:bg-base-200 h-11 rounded-2xl shadow-none focus-visible:outline-none'
              onClick={() => void openUpdateTarget(PROJECT_HOMEPAGE)}
            >
              <RiGithubLine className='h-4 w-4' />
              {_('打开项目主页')}
            </button>
            <button
              type='button'
              className='btn border-base-300 bg-base-100 text-base-content hover:bg-base-100 hover:text-base-content active:bg-base-200 h-11 rounded-2xl shadow-none focus-visible:outline-none'
              onClick={() => void openUpdateTarget(RELEASE_PAGE)}
            >
              <RiDownloadCloud2Line className='h-4 w-4' />
              {_('查看最新版本')}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
};
