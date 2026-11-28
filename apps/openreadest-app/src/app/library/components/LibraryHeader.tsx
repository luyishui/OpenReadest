import clsx from 'clsx';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { FaSearch } from 'react-icons/fa';
import { PiPlus } from 'react-icons/pi';
import { PiSelectionAll, PiSelectionAllFill } from 'react-icons/pi';
import { PiDotsThreeCircle } from 'react-icons/pi';
import { MdOutlineMenu } from 'react-icons/md';
import { IoMdCloseCircle } from 'react-icons/io';

import { useEnv } from '@/context/EnvContext';
import { useThemeStore } from '@/store/themeStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useLibraryStore } from '@/store/libraryStore';
import { useTrafficLight } from '@/hooks/useTrafficLight';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { debounce } from '@/utils/debounce';
import useShortcuts from '@/hooks/useShortcuts';
import WindowButtons from '@/components/WindowButtons';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import SettingsMenu from './SettingsMenu';
import ImportMenu from './ImportMenu';
import ViewMenu from './ViewMenu';

export type LibrarySearchMode = 'shelf' | 'online';

interface LibraryHeaderProps {
  mode: LibrarySearchMode;
  onlineSourceCount: number;
  onModeChange: (mode: LibrarySearchMode) => void;
  onOnlineSearch: (query: string) => void;
  isSelectMode: boolean;
  isSelectAll: boolean;
  onImportBooksFromFiles: () => void;
  onImportBooksFromDirectory?: () => void;
  onOpenCatalogManager: () => void;
  onToggleSelectMode: () => void;
  onSelectAll: () => void;
  onDeselectAll: () => void;
}

const LibraryHeader: React.FC<LibraryHeaderProps> = ({
  mode,
  onlineSourceCount,
  onModeChange,
  onOnlineSearch,
  isSelectMode,
  isSelectAll,
  onImportBooksFromFiles,
  onImportBooksFromDirectory,
  onOpenCatalogManager,
  onToggleSelectMode,
  onSelectAll,
  onDeselectAll,
}) => {
  const _ = useTranslation();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { appService } = useEnv();
  const { systemUIVisible, statusBarHeight } = useThemeStore();
  const { currentBookshelf } = useLibraryStore();
  const { isTrafficLightVisible } = useTrafficLight();
  const [searchQuery, setSearchQuery] = useState(searchParams?.get('q') ?? '');

  const headerRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const shelfPillRef = useRef<HTMLButtonElement>(null);
  const onlinePillRef = useRef<HTMLButtonElement>(null);
  const [pillThumb, setPillThumb] = useState<{ left: number; width: number } | null>(null);
  const iconSize18 = useResponsiveSize(18);
  const { safeAreaInsets: insets } = useThemeStore();

  useShortcuts({
    onToggleSelectMode,
  });

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const debouncedUpdateQueryParam = useCallback(
    debounce((value: string) => {
      // 用当前地址栏而不是渲染时捕获的 searchParams：切模式会换 URL，
      // 旧闭包若把旧参数推回去，会把刚切好的 mode 覆盖掉。
      const params = new URLSearchParams(window.location.search);
      if (value) {
        params.set('q', value);
      } else {
        params.delete('q');
      }
      router.push(`?${params.toString()}`);
    }, 500),
    [router],
  );

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newQuery = e.target.value;
    setSearchQuery(newQuery);
    if (mode === 'shelf') {
      debouncedUpdateQueryParam(newQuery);
    }
  };

  const clearSearch = () => {
    setSearchQuery('');
    if (mode === 'shelf') {
      debouncedUpdateQueryParam('');
    } else {
      onOnlineSearch('');
    }
  };

  const handleModeSwitch = (nextMode: LibrarySearchMode) => {
    if (nextMode === mode) return;
    debouncedUpdateQueryParam.cancel();
    setSearchQuery('');
    onOnlineSearch('');
    onModeChange(nextMode);
  };

  const windowButtonVisible = appService?.hasWindowBar && !isTrafficLightVisible;
  const currentBooksCount = currentBookshelf.reduce(
    (acc, item) => acc + ('books' in item ? item.books.length : 1),
    0,
  );
  const [isMobile, setIsMobile] = useState(
    () => !!appService?.isMobile || (typeof window !== 'undefined' && window.innerWidth <= 640),
  );

  useEffect(() => {
    const updateIsMobile = () =>
      setIsMobile(!!appService?.isMobile || window.innerWidth <= 640);
    updateIsMobile();
    window.addEventListener('resize', updateIsMobile);
    return () => window.removeEventListener('resize', updateIsMobile);
  }, [appService?.isMobile]);

  const measurePillThumb = useCallback(() => {
    if (isMobile) {
      setPillThumb(null);
      return;
    }
    const container = pillRef.current;
    const target = mode === 'shelf' ? shelfPillRef.current : onlinePillRef.current;
    if (!container || !target) {
      setPillThumb(null);
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    setPillThumb({
      left: targetRect.left - containerRect.left,
      width: targetRect.width,
    });
  }, [isMobile, mode]);

  useLayoutEffect(() => {
    measurePillThumb();
  }, [measurePillThumb, onlineSourceCount]);

  useEffect(() => {
    if (isMobile) return;
    const container = pillRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => measurePillThumb());
    observer.observe(container);
    if (shelfPillRef.current) observer.observe(shelfPillRef.current);
    if (onlinePillRef.current) observer.observe(onlinePillRef.current);
    window.addEventListener('resize', measurePillThumb);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measurePillThumb);
    };
  }, [isMobile, measurePillThumb]);

  const placeholder =
    mode === 'online'
      ? isMobile
        ? _('Search title...')
        : _('Search online sources, press Enter')
      : currentBooksCount > 1
        ? _('Search in {{count}} Book(s)...', { count: currentBooksCount })
        : _('Search Books...');

  if (!insets) return null;

  return (
    <div
      ref={headerRef}
      className={clsx(
        'titlebar z-10 flex h-[52px] w-full items-center py-2 pr-4 sm:h-[48px]',
        windowButtonVisible ? 'sm:pr-4' : 'sm:pr-6',
        isTrafficLightVisible ? 'pl-16' : 'pl-0 sm:pl-2',
      )}
      style={{
        marginTop: appService?.hasSafeAreaInset
          ? `max(${insets.top}px, ${systemUIVisible ? statusBarHeight : 0}px)`
          : '0px',
      }}
    >
      <div className='flex w-full min-w-0 items-center justify-between space-x-2 sm:space-x-12'>
        <div className='exclude-title-bar-mousedown relative flex w-full min-w-0 items-center pl-4'>
          {!isMobile && (
            <div
              ref={pillRef}
              className='bg-base-300/45 relative mr-3 flex shrink-0 items-center rounded-full p-0.5'
            >
              {pillThumb && (
                <span
                  aria-hidden='true'
                  className='bg-base-100 pointer-events-none absolute bottom-0.5 left-0 top-0.5 z-0 rounded-full shadow-sm transition-[transform,width] duration-300 ease-[cubic-bezier(0.34,1.12,0.64,1)] motion-reduce:transition-none eink:border eink:border-base-content/30 eink:shadow-none eink:transition-none'
                  style={{
                    width: `${pillThumb.width}px`,
                    transform: `translate3d(${pillThumb.left}px, 0, 0)`,
                  }}
                />
              )}
              <button
                ref={shelfPillRef}
                type='button'
                onClick={() => handleModeSwitch('shelf')}
                aria-pressed={mode === 'shelf'}
                className={clsx(
                  'relative z-10 whitespace-nowrap rounded-full px-3 py-1 text-xs transition-colors',
                  mode === 'shelf'
                    ? 'text-base-content'
                    : 'text-base-content/55 hover:text-base-content/80',
                )}
              >
                {_('My Bookshelf')}
              </button>
              <button
                ref={onlinePillRef}
                type='button'
                onClick={() => handleModeSwitch('online')}
                aria-pressed={mode === 'online'}
                className={clsx(
                  'relative z-10 flex items-center gap-1 whitespace-nowrap rounded-full px-3 py-1 text-xs transition-colors',
                  mode === 'online'
                    ? 'text-base-content'
                    : 'text-base-content/55 hover:text-base-content/80',
                )}
              >
                {_('Online Sources')}
                {onlineSourceCount > 0 && (
                  <span className='bg-success inline-block h-1.5 w-1.5 rounded-full' />
                )}
              </button>
            </div>
          )}
          <div className='bg-base-300/45 relative flex h-9 w-full min-w-0 items-center rounded-full px-1.5 sm:h-7'>
            {isMobile && (
              <Dropdown
                label={_('Search Scope')}
                className='exclude-title-bar-mousedown dropdown-bottom relative z-20 shrink-0'
                buttonClassName='flex h-7 items-center gap-1 rounded-full bg-base-300/60 px-2 text-xs text-base-content/75'
                toggleButton={
                  <span className='flex items-center gap-1'>
                    {mode === 'shelf' ? _('Shelf') : _('Sources')}
                    {mode === 'online' && onlineSourceCount > 0 && (
                      <span className='bg-success inline-block h-1.5 w-1.5 rounded-full' />
                    )}
                    <span className='text-[9px] opacity-60'>▼</span>
                  </span>
                }
              >
                <Menu className='dropdown-content bg-base-100 rounded-box start-0 z-[1] mt-2 w-[63px] min-w-0 max-w-[calc(100vw-2rem)] !p-1 shadow no-triangle'>
                  <MenuItem
                    label={_('Shelf')}
                    transient
                    noIcon
                    buttonClass='!min-h-11 !py-1 sm:!min-h-8'
                    labelClass='!mx-1 !text-center !text-sm sm:!text-xs'
                    onClick={() => handleModeSwitch('shelf')}
                  />
                  <MenuItem
                    label={_('Sources')}
                    transient
                    noIcon
                    buttonClass='!min-h-11 !py-1 sm:!min-h-8'
                    labelClass='!mx-1 !text-center !text-sm sm:!text-xs'
                    onClick={() => handleModeSwitch('online')}
                  />
                </Menu>
              </Dropdown>
            )}
            {isMobile && <span className='bg-base-content/15 mx-1 h-4 w-px shrink-0 sm:mx-1.5' />}
            <FaSearch className='text-base-content/50 mx-1 h-4 w-4 shrink-0 sm:mx-2' />
            <input
              type='text'
              value={searchQuery}
              placeholder={placeholder}
              onChange={handleSearchChange}
              onKeyDown={(event) => {
                if (mode === 'online' && event.key === 'Enter') {
                  event.preventDefault();
                  onOnlineSearch(searchQuery.trim());
                }
              }}
              spellCheck='false'
              enterKeyHint={mode === 'online' ? 'search' : undefined}
              className={clsx(
                'search-input input h-full w-0 min-w-0 flex-1 rounded-full border-0 bg-transparent px-1',
                'font-sans text-sm font-light',
                'placeholder:text-base-content/50 truncate',
                'focus:outline-none focus:ring-0',
              )}
            />
            <div className='text-base-content/50 flex shrink-0 items-center space-x-2 sm:space-x-4'>
              {searchQuery && (
                <button
                  type='button'
                  onClick={clearSearch}
                  className='text-base-content/40 hover:text-base-content/60 pe-1'
                  aria-label={_('Clear Search')}
                >
                  <IoMdCloseCircle className='h-4 w-4' />
                </button>
              )}
              <span className='bg-base-content/50 mx-1 h-4 w-[0.5px] sm:mx-2'></span>
              <Dropdown
                label={_('Import Books')}
                className={clsx(
                  'exclude-title-bar-mousedown dropdown-bottom dropdown-end flex h-6 cursor-pointer justify-center',
                )}
                buttonClassName='p-0 h-6 min-h-6 w-6 flex touch-target items-center justify-center !bg-transparent'
                toggleButton={<PiPlus role='none' className='m-0.5 h-5 w-5' />}
              >
                <ImportMenu
                  onImportBooksFromFiles={onImportBooksFromFiles}
                  onImportBooksFromDirectory={onImportBooksFromDirectory}
                  onOpenCatalogManager={onOpenCatalogManager}
                />
              </Dropdown>
              {!isMobile && mode !== 'online' && (
                <button
                  type='button'
                  onClick={onToggleSelectMode}
                  aria-label={_('Select Books')}
                  title={_('Select Books')}
                  className='h-6'
                >
                  {isSelectMode ? (
                    <PiSelectionAllFill role='button' className='text-base-content/60 h-6 w-6' />
                  ) : (
                    <PiSelectionAll role='button' className='text-base-content/60 h-6 w-6' />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
        {isSelectMode && mode !== 'online' ? (
          <div
            className={clsx(
              'flex h-full items-center',
              'w-max-[72px] w-min-[72px] sm:w-max-[80px] sm:w-min-[80px]',
            )}
          >
            <button
              onClick={isSelectAll ? onDeselectAll : onSelectAll}
              className='btn btn-ghost text-base-content/85 h-8 min-h-8 w-[72px] p-0 sm:w-[80px]'
              aria-label={isSelectAll ? _('Deselect') : _('Select All')}
            >
              <span className='font-sans text-base font-normal sm:text-sm'>
                {isSelectAll ? _('Deselect') : _('Select All')}
              </span>
            </button>
          </div>
        ) : (
          <div className='flex h-full items-center gap-x-2 sm:gap-x-4'>
            {mode !== 'online' && (
              <Dropdown
                label={_('View Menu')}
                className='exclude-title-bar-mousedown dropdown-bottom dropdown-end'
                buttonClassName='btn btn-ghost h-8 min-h-8 w-8 p-0'
                toggleButton={<PiDotsThreeCircle role='none' size={iconSize18} />}
              >
                <ViewMenu />
              </Dropdown>
            )}
            <Dropdown
              label={_('Settings Menu')}
              className='exclude-title-bar-mousedown dropdown-bottom dropdown-end'
              buttonClassName='btn btn-ghost h-8 min-h-8 w-8 p-0'
              toggleButton={<MdOutlineMenu role='none' size={iconSize18} />}
            >
              <SettingsMenu />
            </Dropdown>
            {appService?.hasWindowBar && (
              <WindowButtons
                headerRef={headerRef}
                showMinimize={windowButtonVisible}
                showMaximize={windowButtonVisible}
                showClose={windowButtonVisible}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default LibraryHeader;
