import clsx from 'clsx';
import React, { useCallback, useEffect, useMemo, useState } from 'react';

import { useSettingsStore } from '@/store/settingsStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useWordNotesStore } from '@/store/wordNotesStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useNotebookStore } from '@/store/notebookStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useThemeStore } from '@/store/themeStore';
import { useEnv } from '@/context/EnvContext';
import { DragKey, useDrag } from '@/hooks/useDrag';
import { TextSelection } from '@/utils/sel';
import { BookNote } from '@/types/book';
import { uniqueId } from '@/utils/misc';
import { eventDispatcher } from '@/utils/event';
import { getBookDirFromLanguage } from '@/utils/book';
import { Overlay } from '@/components/Overlay';
import { saveSysSettings } from '@/helpers/settings';
import { saveNoteScope } from '@/helpers/wordNotes';
import {
  deleteBooknote,
  replaceBooknoteInViews,
  upsertNotebookAnnotation,
} from '@/helpers/annotations';
import { resolveWordNote } from '@/utils/wordNotes';
import { NOTE_PREFIX } from '@/types/view';
import useShortcuts from '@/hooks/useShortcuts';
import BooknoteItem from '../sidebar/BooknoteItem';
import NotebookHeader from './Header';
import NoteEditor from './NoteEditor';
import SearchBar from './SearchBar';

const MIN_NOTEBOOK_WIDTH = 0.15;
const MAX_NOTEBOOK_WIDTH = 0.45;

const Notebook: React.FC = ({}) => {
  const _ = useTranslation();
  const { updateAppTheme, safeAreaInsets } = useThemeStore();
  const { envConfig, appService } = useEnv();
  const { settings } = useSettingsStore();
  const wordNotes = useWordNotesStore((s) => s.wordNotes);
  const { sideBarBookKey } = useSidebarStore();
  const { notebookWidth, isNotebookVisible, isNotebookPinned } = useNotebookStore();
  const { notebookNewAnnotation, notebookEditAnnotation, setNotebookPin } = useNotebookStore();
  const { getBookData, getConfig, saveConfig, updateBooknotes } = useBookDataStore();
  const { getView, getViewsById, getViewSettings } = useReaderStore();
  const { getNotebookWidth, setNotebookWidth, setNotebookVisible, toggleNotebookPin } =
    useNotebookStore();
  const { setNotebookNewAnnotation, setNotebookEditAnnotation } = useNotebookStore();

  const [isSearchBarVisible, setIsSearchBarVisible] = useState(false);
  const [searchResults, setSearchResults] = useState<BookNote[] | null>(null);
  const [searchTerm, setSearchTerm] = useState('');

  const onNavigateEvent = async () => {
    const pinButton = document.querySelector('.sidebar-pin-btn');
    const isPinButtonHidden = !pinButton || window.getComputedStyle(pinButton).display === 'none';
    if (isPinButtonHidden) {
      setNotebookVisible(false);
    }
  };

  const handleHideNotebook = useCallback(() => {
    if (!isNotebookPinned) {
      setNotebookVisible(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNotebookPinned]);

  useShortcuts({ onEscape: handleHideNotebook }, [handleHideNotebook]);

  useEffect(() => {
    if (isNotebookVisible) {
      updateAppTheme('base-200');
    } else {
      updateAppTheme('base-100');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNotebookVisible]);

  useEffect(() => {
    setNotebookWidth(settings.globalReadSettings.notebookWidth);
    setNotebookPin(settings.globalReadSettings.isNotebookPinned);
    setNotebookVisible(settings.globalReadSettings.isNotebookPinned);

    eventDispatcher.on('navigate', onNavigateEvent);
    return () => {
      eventDispatcher.off('navigate', onNavigateEvent);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleNotebookResize = (newWidth: string) => {
    setNotebookWidth(newWidth);
    settings.globalReadSettings.notebookWidth = newWidth;
  };

  const handleTogglePin = () => {
    toggleNotebookPin();
    const globalReadSettings = settings.globalReadSettings;
    const newGlobalReadSettings = { ...globalReadSettings, isNotebookPinned: !isNotebookPinned };
    saveSysSettings(envConfig, 'globalReadSettings', newGlobalReadSettings);
  };

  const handleClickOverlay = () => {
    setNotebookVisible(false);
    setNotebookNewAnnotation(null);
    setNotebookEditAnnotation(null);
  };

  const handleSaveNote = async (selection: TextSelection, note: string, allBooks: boolean) => {
    if (!sideBarBookKey) return;
    const view = getView(sideBarBookKey);
    const config = getConfig(sideBarBookKey);
    if (!config) return;

    const cfi = view?.getCFI(selection.index, selection.range);
    if (!cfi) return;

    const { booknotes: annotations = [] } = config;
    const previousBefore = annotations.find(
      (entry) => !entry.deletedAt && entry.cfi === cfi && entry.style && !entry.note.trim(),
    );
    const shared = await saveNoteScope(
      envConfig,
      {
        id: previousBefore?.id ?? uniqueId(),
        type: 'annotation',
        cfi,
        note,
        text: selection.text,
        wordNoteId: previousBefore?.wordNoteId,
        style: settings.globalReadSettings.highlightStyle,
        color:
          settings.globalReadSettings.highlightStyles[settings.globalReadSettings.highlightStyle],
        createdAt: previousBefore?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
      },
      allBooks,
    );
    // Re-read after the async word-note write; a WebDAV sync or another note
    // action may have replaced the book config in the meantime.
    const latestConfig = getConfig(sideBarBookKey);
    if (!latestConfig) return;
    const latestAnnotations = latestConfig.booknotes ?? [];
    const previous = latestAnnotations.find(
      (entry) => !entry.deletedAt && entry.cfi === cfi && entry.style && !entry.note.trim(),
    );
    const { annotations: nextAnnotations, annotation } = upsertNotebookAnnotation(latestAnnotations, {
      id: shared.id,
      cfi,
      text: selection.text,
      note,
      style: shared.style,
      color: shared.color,
      wordNoteId: shared.wordNoteId,
    });
    const views = getViewsById(sideBarBookKey.split('-')[0]!);
    if (previous) {
      const remainingAtCfi = nextAnnotations.filter(
        (entry) => entry.cfi === cfi && entry.id !== annotation.id && !entry.deletedAt,
      );
      replaceBooknoteInViews(views, previous, annotation, remainingAtCfi);
    } else {
      for (const bookView of views) {
        if (annotation.style) bookView?.addAnnotation(annotation);
        if (annotation.note.trim()) {
          bookView?.addAnnotation({ ...annotation, value: `${NOTE_PREFIX}${annotation.cfi}` });
        }
      }
    }
    const updatedConfig = updateBooknotes(sideBarBookKey, nextAnnotations);
    if (updatedConfig) {
      await saveConfig(envConfig, sideBarBookKey, updatedConfig, settings);
    }
    setNotebookNewAnnotation(null);
  };

  const handleEditNote = async (note: BookNote, isDelete: boolean, allBooks = false) => {
    if (!sideBarBookKey) return;
    if (isDelete) {
      try {
        await deleteBooknote(envConfig, sideBarBookKey, note);
        setNotebookEditAnnotation(null);
      } catch (error) {
        console.error('Failed to delete note:', error);
        eventDispatcher.dispatch('toast', {
          type: 'error',
          message: _('Failed to save note. Please try again.'),
        });
      }
      return;
    }
    const latestConfig = getConfig(sideBarBookKey);
    if (!latestConfig) return;
    const latestAnnotations = latestConfig.booknotes ?? [];
    if (!latestAnnotations.some((item) => item.id === note.id)) return;
    const next = await saveNoteScope(envConfig, { ...note, updatedAt: Date.now() }, allBooks);
    // Re-read after the async word-note write before merging into the array.
    const afterConfig = getConfig(sideBarBookKey) ?? latestConfig;
    const afterAnnotations = afterConfig.booknotes ?? latestAnnotations;
    const afterIndex = afterAnnotations.findIndex((item) => item.id === next.id);
    if (afterIndex === -1) return;
    const previous = afterAnnotations[afterIndex]!;
    const nextAnnotations = afterAnnotations.map((entry, index) =>
      index === afterIndex ? next : entry,
    );
    const remainingAtCfi = nextAnnotations.filter(
      (entry) => entry.cfi === next.cfi && entry.id !== next.id && !entry.deletedAt,
    );
    replaceBooknoteInViews(
      getViewsById(sideBarBookKey.split('-')[0]!),
      previous,
      next,
      remainingAtCfi,
    );
    const updatedConfig = updateBooknotes(sideBarBookKey, nextAnnotations);
    if (updatedConfig) {
      await saveConfig(envConfig, sideBarBookKey, updatedConfig, settings);
    }
    setNotebookEditAnnotation(null);
  };

  const onDragMove = (data: { clientX: number }) => {
    const widthFraction = 1 - data.clientX / window.innerWidth;
    const newWidth = Math.max(MIN_NOTEBOOK_WIDTH, Math.min(MAX_NOTEBOOK_WIDTH, widthFraction));
    handleNotebookResize(`${Math.round(newWidth * 10000) / 100}%`);
  };

  const onDragKeyDown = (data: { key: DragKey; step: number }) => {
    const currentWidth = parseFloat(getNotebookWidth()) / 100;
    let newWidth = currentWidth;

    if (data.key === 'ArrowLeft') {
      newWidth = Math.max(MIN_NOTEBOOK_WIDTH, currentWidth + data.step);
    } else if (data.key === 'ArrowRight') {
      newWidth = Math.min(MAX_NOTEBOOK_WIDTH, currentWidth - data.step);
    }
    handleNotebookResize(`${Math.round(newWidth * 10000) / 100}%`);
  };

  const { handleDragStart, handleDragKeyDown } = useDrag(onDragMove, onDragKeyDown);

  const config = getConfig(sideBarBookKey);
  const { booknotes: allNotes = [] } = config || {};
  const annotationNotes = allNotes
    .filter((note) => note.type === 'annotation' && note.note && !note.deletedAt)
    .map((note) => resolveWordNote(note, wordNotes))
    .sort((a, b) => b.createdAt - a.createdAt);
  const excerptNotes = allNotes
    .filter((note) => note.type === 'excerpt' && note.text && !note.deletedAt)
    .sort((a, b) => a.createdAt - b.createdAt);

  const handleToggleSearchBar = () => {
    setIsSearchBarVisible((prev) => !prev);
    if (isSearchBarVisible) {
      setSearchResults(null);
      setSearchTerm('');
    }
  };

  const filteredAnnotationNotes = useMemo(
    () =>
      isSearchBarVisible && searchResults
        ? searchResults.filter((note) => note.type === 'annotation' && note.note && !note.deletedAt)
        : annotationNotes,
    [annotationNotes, searchResults, isSearchBarVisible],
  );

  const filteredExcerptNotes = useMemo(
    () =>
      isSearchBarVisible && searchResults
        ? searchResults.filter((note) => note.type === 'excerpt' && note.text && !note.deletedAt)
        : excerptNotes,
    [excerptNotes, searchResults, isSearchBarVisible],
  );

  if (!sideBarBookKey) return null;

  const bookData = getBookData(sideBarBookKey);
  const viewSettings = getViewSettings(sideBarBookKey);
  if (!bookData || !bookData.bookDoc) {
    return null;
  }
  const { bookDoc } = bookData;
  const languageDir = getBookDirFromLanguage(bookDoc.metadata.language);

  const hasSearchResults = filteredAnnotationNotes.length > 0 || filteredExcerptNotes.length > 0;
  const hasAnyNotes = annotationNotes.length > 0 || excerptNotes.length > 0;

  return isNotebookVisible ? (
    <>
      {!isNotebookPinned && (
        <Overlay
          className={clsx('z-[45]', viewSettings?.isEink ? '' : 'bg-black/20')}
          onDismiss={handleClickOverlay}
        />
      )}
      <div
        className={clsx(
          'notebook-container right-0 flex min-w-60 select-none flex-col',
          'full-height font-sans text-base font-normal sm:text-sm',
          viewSettings?.isEink ? 'bg-base-100' : 'bg-base-200',
          appService?.hasRoundedWindow && 'rounded-window-top-right rounded-window-bottom-right',
          isNotebookPinned ? 'z-20' : 'z-[45] shadow-2xl',
          !isNotebookPinned && viewSettings?.isEink && 'border-base-content border-s',
        )}
        role='group'
        aria-label={_('Notebook')}
        dir={viewSettings?.rtl && languageDir === 'rtl' ? 'rtl' : 'ltr'}
        style={{
          width: `${notebookWidth}`,
          maxWidth: `${MAX_NOTEBOOK_WIDTH * 100}%`,
          position: isNotebookPinned ? 'relative' : 'absolute',
          paddingTop: `${safeAreaInsets?.top || 0}px`,
        }}
      >
        <style jsx>{`
          @media (max-width: 640px) {
            .notebook-container {
              width: 100%;
              min-width: 100%;
            }
          }
        `}</style>
        <div
          className={clsx(
            'drag-bar absolute -left-2 top-0 h-full w-0.5 cursor-col-resize bg-transparent p-2',
          )}
          role='slider'
          tabIndex={0}
          aria-label={_('Resize Notebook')}
          aria-orientation='horizontal'
          aria-valuenow={parseFloat(notebookWidth)}
          onMouseDown={handleDragStart}
          onTouchStart={handleDragStart}
          onKeyDown={handleDragKeyDown}
        />
        <div className='flex-shrink-0'>
          <NotebookHeader
            isPinned={isNotebookPinned}
            isSearchBarVisible={isSearchBarVisible}
            handleClose={() => setNotebookVisible(false)}
            handleTogglePin={handleTogglePin}
            handleToggleSearchBar={handleToggleSearchBar}
          />
          <div
            className={clsx('search-bar', {
              'search-bar-visible': isSearchBarVisible,
            })}
          >
            <SearchBar
              isVisible={isSearchBarVisible}
              bookKey={sideBarBookKey}
              searchTerm={searchTerm}
              onSearchResultChange={setSearchResults}
            />
          </div>
        </div>
        <div className='flex-grow overflow-y-auto px-3'>
          {isSearchBarVisible && searchResults && !hasSearchResults && hasAnyNotes && (
            <div className='flex h-32 items-center justify-center text-gray-500'>
              <p className='font-size-sm text-center'>{_('No notes match your search')}</p>
            </div>
          )}
          <div dir='ltr'>
            {filteredExcerptNotes.length > 0 && (
              <p className='content font-size-base'>
                {_('Excerpts')}
                {isSearchBarVisible && searchResults && (
                  <span className='font-size-xs ml-2 text-gray-500'>
                    ({filteredExcerptNotes.length})
                  </span>
                )}
              </p>
            )}
          </div>
          <ul className=''>
            {filteredExcerptNotes.map((item, index) => (
              <li key={`${index}-${item.id}`} className='my-2'>
                <div
                  role='button'
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Backspace' || e.key === 'Delete') {
                      handleEditNote(item, true);
                    }
                  }}
                  className='booknote-item collapse-arrow border-base-300 bg-base-100 collapse border'
                >
                  <div
                    className={clsx(
                      'collapse-title pe-8 text-sm font-medium',
                      'h-[2.5rem] min-h-[2.5rem] p-[0.6rem]',
                    )}
                    style={
                      {
                        '--top-override': '1.25rem',
                        '--end-override': '0.7rem',
                      } as React.CSSProperties
                    }
                  >
                    <p className='line-clamp-1'>{item.text || `Excerpt ${index + 1}`}</p>
                  </div>
                  <div className='collapse-content font-size-xs select-text px-3 pb-0'>
                    <p className='hyphens-auto text-justify'>{item.text}</p>
                    <div className='flex justify-end' dir='ltr'>
                      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions*/}
                      <div
                        className='font-size-xs cursor-pointer align-bottom text-red-500 hover:text-red-600'
                        onClick={() => void handleEditNote(item, true)}
                        aria-label={_('Delete')}
                      >
                        {_('Delete')}
                      </div>
                    </div>
                  </div>
                </div>
              </li>
            ))}
          </ul>
          <div dir='ltr'>
            {(notebookNewAnnotation || filteredAnnotationNotes.length > 0) && (
              <p className='content font-size-base'>
                {_('Notes')}
                {isSearchBarVisible && searchResults && filteredAnnotationNotes.length > 0 && (
                  <span className='font-size-xs ml-2 text-gray-500'>
                    ({filteredAnnotationNotes.length})
                  </span>
                )}
              </p>
            )}
          </div>
          {(notebookNewAnnotation || notebookEditAnnotation) && !isSearchBarVisible && (
            <NoteEditor
              onSave={handleSaveNote}
              onEdit={(item, allBooks) => handleEditNote(item, false, allBooks)}
            />
          )}
          <ul>
            {filteredAnnotationNotes.map((item, index) => (
              <BooknoteItem key={`${index}-${item.cfi}`} bookKey={sideBarBookKey} item={item} />
            ))}
          </ul>
        </div>
      </div>
    </>
  ) : null;
};

export default Notebook;
