'use client';

import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';
import {
  IoAdd,
  IoTrash,
  IoArrowBack,
  IoChevronForward,
  IoChevronDown,
  IoCreateOutline,
  IoBook,
  IoEyeOff,
  IoEye,
} from 'react-icons/io5';
import { useRouter } from 'next/navigation';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useSettingsStore } from '@/store/settingsStore';
import { isWebAppPlatform } from '@/services/environment';
import { saveSysSettings } from '@/helpers/settings';
import { getProvider } from '@/services/bookSources/registry';
import { BookSourceRecord } from '@/services/bookSources/types';
import { OPDSCatalog } from '@/types/opds';
import { isLanAddress } from '@/utils/network';
import { validateOPDSURL } from '../utils/opdsUtils';

const DEFAULT_JSON_SOURCE_VALUES: Record<string, string> = {
  baseUrl: '',
  'search.path': '/search?q={query}&page={page}',
  'search.method': 'GET',
  'search.itemsPath': 'items',
  'search.hasMorePath': 'hasMore',
  'mapping.id': 'id',
  'mapping.title': 'title',
  'mapping.author': 'authors',
  'mapping.cover': 'cover',
  'mapping.format': 'format',
  'mapping.size': 'size',
  'mapping.download': 'download',
  'auth.type': 'none',
  'auth.name': '',
  'auth.valueFrom': 'apiKey',
};

const DEFAULT_ZLIB_VALUES = {
  baseUrl: '',
  email: '',
  password: '',
  sessionUserId: '',
  sessionUserKey: '',
};

type SourceKind = 'opds' | 'zlib' | 'json';

interface SourceRow {
  kind: SourceKind;
  providerId?: string;
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  icon?: string;
  catalog?: OPDSCatalog;
  bookSource?: BookSourceRecord;
}

const POPULAR_CATALOGS: OPDSCatalog[] = [
  {
    id: 'gutenberg',
    name: 'Project Gutenberg',
    url: 'https://m.gutenberg.org/ebooks.opds/',
    description: "World's largest collection of free ebooks",
    icon: '🏛️',
  },
  {
    id: 'standardebooks',
    name: 'Standard Ebooks',
    url: 'https://standardebooks.org/feeds/opds',
    description: 'Free and liberated ebooks, carefully produced for the true book lover',
    icon: '📚',
  },
  {
    id: 'manybooks',
    name: 'ManyBooks',
    url: 'https://manybooks.net/opds/index.php',
    description: 'Over 50,000 free ebooks',
    icon: '📖',
  },
  {
    id: 'unglue.it',
    name: 'Unglue.it',
    url: 'https://unglue.it/api/opds/',
    description: 'Free ebooks from authors who have "unglued" their books',
    icon: '🔓',
  },
];

const CUSTOM_PRESET_ID = 'custom';

const normalizeCatalogURL = (url: string): string => {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const { origin, pathname, search } = new URL(trimmed);
    return `${origin.toLowerCase()}${pathname.replace(/\/+$/, '')}${search}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
};

const catalogNameFromURL = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

const isPresetCatalog = (catalog: OPDSCatalog): boolean =>
  POPULAR_CATALOGS.some(
    (preset) => normalizeCatalogURL(preset.url) === normalizeCatalogURL(catalog.url),
  );

async function validateOPDSCatalog(
  url: string,
  username?: string,
  password?: string,
): Promise<{ valid: boolean; error?: string }> {
  const result = await validateOPDSURL(url, username, password, isWebAppPlatform());
  return { valid: result.isValid, error: result.error };
}


interface SelectMenuOption {
  value: string;
  label: string;
}

interface SelectMenuProps {
  label: string;
  value: string;
  options: SelectMenuOption[];
  disabled?: boolean;
  onChange: (value: string) => void;
}

const SelectMenu = ({ label, value, options, disabled, onChange }: SelectMenuProps) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 捕获阶段先关下拉，别让 Dialog 把整个弹窗也关了。
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const current = options.find((option) => option.value === value);

  return (
    <div ref={containerRef} className='relative w-full'>
      <button
        type='button'
        aria-haspopup='listbox'
        aria-expanded={open}
        aria-label={label}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
        className={clsx(
          'border-base-300 bg-base-100 flex h-11 w-full items-center justify-between gap-2 rounded-xl border px-3 text-[15px] font-normal sm:h-9 sm:rounded-lg sm:text-sm',
          disabled && 'btn-disabled',
        )}
      >
        <span className='truncate'>{current?.label ?? value}</span>
        <IoChevronDown
          className={clsx('h-4 w-4 shrink-0 opacity-60 transition-transform', open && 'rotate-180')}
        />
      </button>
      {open && (
        <ul
          role='listbox'
          className='bg-base-100 border-base-300 absolute z-50 mt-1 max-h-64 w-full overflow-auto rounded-xl border p-1 shadow-lg sm:rounded-lg'
        >
          {options.map((option) => (
            <li key={option.value} role='option' aria-selected={option.value === value}>
              <button
                type='button'
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                className={clsx(
                  'flex h-11 w-full items-center rounded-lg px-2.5 text-left text-[15px] sm:h-8 sm:text-sm',
                  option.value === value
                    ? 'bg-primary/10 text-primary font-medium'
                    : 'hover:bg-base-200',
                )}
              >
                {option.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

function makeCustomCatalogId(existing: OPDSCatalog[]): string {
  let n = 0;
  while (existing.some((catalog) => catalog.id === `custom-${n}`)) n += 1;
  return `custom-${n}`;
}

function makeJsonSourceId(sources: BookSourceRecord[]): string {
  let n = 0;
  while (sources.some((source) => source.id === `json-${n}`)) n += 1;
  return `json-${n}`;
}

function makeZlibSourceId(sources: BookSourceRecord[]): string {
  let n = 0;
  while (sources.some((source) => source.id === `zlib-${n}`)) n += 1;
  return `zlib-${n}`;
}

const isSameZlibSource = (source: BookSourceRecord, url: string, email: string): boolean =>
  source.providerId === 'zlib' &&
  normalizeCatalogURL(source.values['baseUrl'] ?? '') === url &&
  source.values['email'] === email;

interface JsonInputProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: 'text' | 'url' | 'password';
  disabled?: boolean;
}

function JsonInput({
  id,
  label,
  value,
  onChange,
  placeholder,
  type = 'text',
  disabled,
}: JsonInputProps) {
  return (
    <div className='flex min-w-0 flex-col gap-1'>
      <label htmlFor={id} className='text-base-content/70 text-xs'>
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className='input input-bordered input-sm w-full min-w-0 placeholder:text-sm'
        disabled={disabled}
      />
    </div>
  );
}

export function CatalogManager({
  onFormOpenChange,
}: {
  onFormOpenChange?: (open: boolean, title?: string, back?: () => void) => void;
}) {
  const _ = useTranslation();
  const router = useRouter();
  const { envConfig, appService } = useEnv();
  const { settings } = useSettingsStore();
  const [sourceKind, setSourceKind] = useState<SourceKind>('opds');
  const [presetId, setPresetId] = useState(CUSTOM_PRESET_ID);
  const [newCatalog, setNewCatalog] = useState({
    name: '',
    url: '',
    username: '',
    password: '',
  });
  const [jsonName, setJsonName] = useState('');
  const [jsonValues, setJsonValues] = useState<Record<string, string>>({
    ...DEFAULT_JSON_SOURCE_VALUES,
  });
  const [jsonError, setJsonError] = useState('');
  const [zlibName, setZlibName] = useState('');
  const [zlibValues, setZlibValues] = useState({ ...DEFAULT_ZLIB_VALUES });
  const [zlibError, setZlibError] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [urlError, setUrlError] = useState('');
  const [isValidating, setIsValidating] = useState(false);
  const [isMobileFormOpen, setIsMobileFormOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ kind: SourceKind; id: string } | null>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const editingRowRef = useRef<HTMLLIElement>(null);
  const validationTokenRef = useRef(0);
  const removalTimerRef = useRef<number | null>(null);
  const formBackRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!editing) return;
    editingRowRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [editing]);


  useEffect(
    () => () => {
      // Closing the whole dialog must cancel any in-flight validation or removal.
      validationTokenRef.current += 1;
      if (removalTimerRef.current !== null) window.clearTimeout(removalTimerRef.current);
    },
    [],
  );

  // A single tap on the trash arms the icon; tapping elsewhere or waiting
  // clears it before the second tap can delete anything.
  useEffect(() => {
    if (!confirmDeleteId) return;
    const timer = window.setTimeout(() => setConfirmDeleteId(null), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmDeleteId]);

  const popularCatalogs = (appService?.isOnlineCatalogsAccessible ? POPULAR_CATALOGS : []).filter(
    (catalog) => !catalog.disabled,
  );

  const catalogs = settings.opdsCatalogs ?? [];
  const bookSources = settings.bookSources ?? [];
  const allSources: SourceRow[] = [
    ...catalogs.map((catalog) => ({
      kind: 'opds' as const,
      id: catalog.id,
      name: catalog.name,
      url: catalog.url,
      enabled: !catalog.disabled,
      icon: catalog.icon,
      catalog,
    })),
    ...bookSources.map((source) => ({
      kind: (source.providerId === 'zlib' ? 'zlib' : 'json') as SourceKind,
      providerId: source.providerId,
      id: source.id,
      name: source.displayName,
      url: source.values['baseUrl'] ?? '',
      enabled: source.enabled,
      bookSource: source,
    })),
  ];
  const editingSource = editing
    ? allSources.find((source) => source.kind === editing.kind && source.id === editing.id)
    : undefined;
  const editingName = editingSource?.name ?? _('Source');
  const formTitle = editing ? editingName : _('Add Source');

  // Keep the dialog's top bar in place when the form opens; only its title and
  // back action change, so mobile keeps the same draggable header.
  useEffect(() => {
    onFormOpenChange?.(isMobileFormOpen, formTitle, () => formBackRef.current());
  }, [isMobileFormOpen, formTitle, onFormOpenChange]);

  const saveCatalogs = async (updatedCatalogs: OPDSCatalog[]) => {
    await saveSysSettings(envConfig, 'opdsCatalogs', updatedCatalogs);
  };

  const saveBookSources = async (updatedSources: BookSourceRecord[]) => {
    await saveSysSettings(envConfig, 'bookSources', updatedSources);
  };

  const handleOpenCatalog = (catalog: OPDSCatalog) => {
    const params = new URLSearchParams({ url: catalog.url });
    if (catalog.username) params.set('id', catalog.id);
    router.push(`/opds?${params.toString()}`);
  };

  const resetForm = () => {
    // Invalidate an in-flight validation: closing/cancelling the form must not
    // let a late response silently save a source the user abandoned.
    validationTokenRef.current += 1;
    setIsValidating(false);
    setEditing(null);
    setSourceKind('opds');
    setPresetId(CUSTOM_PRESET_ID);
    setNewCatalog({ name: '', url: '', username: '', password: '' });
    setJsonName('');
    setJsonValues({ ...DEFAULT_JSON_SOURCE_VALUES });
    setJsonError('');
    setZlibName('');
    setZlibValues({ ...DEFAULT_ZLIB_VALUES });
    setZlibError('');
    setShowAdvanced(false);
    setShowPassword(false);
    setUrlError('');
    setIsMobileFormOpen(false);
  };
  formBackRef.current = resetForm;

  const handleShowAddForm = () => {
    resetForm();
    setIsMobileFormOpen(true);
    requestAnimationFrame(() => urlInputRef.current?.focus());
  };

  const handlePresetChange = (id: string) => {
    const preset = popularCatalogs.find((catalog) => catalog.id === id);
    if (!preset) {
      setPresetId(id);
      setUrlError('');
      return;
    }
    const previousPreset = popularCatalogs.find((catalog) => catalog.id === presetId);
    setNewCatalog((prev) => {
      const previousDerivedName = previousPreset?.name ?? catalogNameFromURL(prev.url);
      const keepCustomName = prev.name.trim() && prev.name !== previousDerivedName;
      return {
        ...prev,
        url: preset.url,
        name: keepCustomName ? prev.name : preset.name,
      };
    });
    setPresetId(id);
    setUrlError('');
  };

  const handleURLChange = (url: string) => {
    setNewCatalog((prev) => {
      const previousPreset = popularCatalogs.find(
        (catalog) => normalizeCatalogURL(catalog.url) === normalizeCatalogURL(prev.url),
      );
      const previousDerivedName = previousPreset?.name ?? catalogNameFromURL(prev.url);
      const nextPreset = popularCatalogs.find(
        (catalog) => normalizeCatalogURL(catalog.url) === normalizeCatalogURL(url),
      );
      const nextDerivedName = nextPreset?.name ?? catalogNameFromURL(url);
      const keepCustomName = prev.name.trim() && prev.name !== previousDerivedName;
      return {
        ...prev,
        url,
        name: keepCustomName ? prev.name : nextDerivedName,
      };
    });
    setUrlError('');
    const matched = popularCatalogs.find(
      (catalog) => normalizeCatalogURL(catalog.url) === normalizeCatalogURL(url),
    );
    setPresetId(matched ? matched.id : CUSTOM_PRESET_ID);
  };

  const handleEditCatalog = (catalog: OPDSCatalog) => {
    if (isValidating) return;
    setSourceKind('opds');
    const preset = POPULAR_CATALOGS.find(
      (item) => normalizeCatalogURL(item.url) === normalizeCatalogURL(catalog.url),
    );
    setPresetId(preset ? preset.id : CUSTOM_PRESET_ID);
    setNewCatalog({
      name: catalog.name,
      url: catalog.url,
      username: catalog.username ?? '',
      password: catalog.password ?? '',
    });
    setEditing({ kind: 'opds', id: catalog.id });
    setUrlError('');
    setIsMobileFormOpen(true);
    requestAnimationFrame(() => urlInputRef.current?.focus());
  };

  const handleAddCatalog = async () => {
    if (isValidating) return;
    const url = newCatalog.url.trim();
    if (!url) {
      setUrlError(_('Please enter an OPDS URL'));
      return;
    }

    const urlLower = url.toLowerCase();
    if (!urlLower.startsWith('http://') && !urlLower.startsWith('https://')) {
      setUrlError(_('URL must start with http:// or https://'));
      return;
    }

    if (process.env['NODE_ENV'] === 'production' && isWebAppPlatform() && isLanAddress(url)) {
      setUrlError(_('Adding LAN addresses is not supported in the web app version.'));
      return;
    }

    const normalizedURL = normalizeCatalogURL(url);
    const matchedPreset = POPULAR_CATALOGS.find(
      (preset) => normalizeCatalogURL(preset.url) === normalizedURL,
    );
    // 查重放在网络校验之前：重复源不需要再发一次最长 10s 的请求。
    const current = useSettingsStore.getState().settings.opdsCatalogs ?? [];
    if (
      current.some(
        (catalog) =>
          !(editing?.kind === 'opds' && catalog.id === editing.id) &&
          normalizeCatalogURL(catalog.url) === normalizedURL,
      )
    ) {
      setUrlError(matchedPreset ? _('Already added') : _('This source has already been added'));
      return;
    }

    const token = ++validationTokenRef.current;
    setIsValidating(true);
    setUrlError('');

    try {
      const validation = await validateOPDSCatalog(
        url,
        newCatalog.username || undefined,
        newCatalog.password || undefined,
      );
      if (token !== validationTokenRef.current) return;

      if (!validation.valid) {
        setUrlError(validation.error || _('Invalid OPDS catalog. Please check the URL.'));
        return;
      }

      // 校验期间列表可能被改动：写回用校验结束时的实时值，不用闭包快照。
      const latest = useSettingsStore.getState().settings.opdsCatalogs ?? [];
      if (
        latest.some(
          (catalog) =>
            !(editing?.kind === 'opds' && catalog.id === editing.id) &&
            normalizeCatalogURL(catalog.url) === normalizedURL,
        )
      ) {
        setUrlError(matchedPreset ? _('Already added') : _('This source has already been added'));
        return;
      }
      if (token !== validationTokenRef.current) return;

      if (editing?.kind === 'opds') {
        const displayName =
          newCatalog.name.trim() || matchedPreset?.name || catalogNameFromURL(url);
        const updated = latest.map((catalog) => {
          if (catalog.id !== editing.id) return catalog;
          const sameURL = normalizeCatalogURL(catalog.url) === normalizedURL;
          return {
            ...catalog,
            url,
            name: displayName,
            icon: matchedPreset?.icon ?? (sameURL ? catalog.icon : undefined),
            username: newCatalog.username || undefined,
            password: newCatalog.password || undefined,
          };
        });
        await saveCatalogs(updated);
        resetForm();
        return;
      }

      const catalog: OPDSCatalog = {
        // Re-adding a preset whose id is already owned by an edited source must
        // not create two records with the same id (delete/toggle would hit both).
        id:
          matchedPreset && !latest.some((catalog) => catalog.id === matchedPreset.id)
            ? matchedPreset.id
            : makeCustomCatalogId(latest),
        name: newCatalog.name.trim() || matchedPreset?.name || catalogNameFromURL(url),
        url,
        icon: matchedPreset?.icon,
        username: newCatalog.username || undefined,
        password: newCatalog.password || undefined,
      };

      await saveCatalogs([catalog, ...latest]);
      resetForm();
    } finally {
      if (token === validationTokenRef.current) setIsValidating(false);
    }
  };

  const handleEditJsonSource = (source: BookSourceRecord) => {
    if (isValidating) return;
    setSourceKind('json');
    setJsonName(source.displayName);
    setJsonValues({ ...DEFAULT_JSON_SOURCE_VALUES, ...source.values });
    setJsonError('');
    setEditing({ kind: 'json', id: source.id });
    setIsMobileFormOpen(true);
    requestAnimationFrame(() => urlInputRef.current?.focus());
  };

  const handleAddJsonSource = async () => {
    if (isValidating) return;
    const values: Record<string, string> = {
      ...jsonValues,
      baseUrl: (jsonValues['baseUrl'] ?? '').trim(),
    };
    if (
      process.env['NODE_ENV'] === 'production' &&
      isWebAppPlatform() &&
      isLanAddress(values['baseUrl'] ?? '')
    ) {
      setJsonError(_('Adding LAN addresses is not supported in the web app version.'));
      return;
    }
    setJsonError('');
    const token = ++validationTokenRef.current;
    setIsValidating(true);
    try {
      const validation = await getProvider('custom-json').validate({
        providerId: 'custom-json',
        values,
      });
      if (token !== validationTokenRef.current) return;
      if (!validation.ok) {
        setJsonError(validation.reason);
        return;
      }

      const normalizedURL = normalizeCatalogURL(values['baseUrl'] ?? '');
      const latest = useSettingsStore.getState().settings.bookSources ?? [];
      if (
        latest.some(
          (source) =>
            !(editing?.kind === 'json' && source.id === editing.id) &&
            normalizeCatalogURL(source.values['baseUrl'] ?? '') === normalizedURL &&
            source.values['search.path'] === values['search.path'],
        )
      ) {
        setJsonError(_('This JSON source has already been added'));
        return;
      }
      if (token !== validationTokenRef.current) return;

      if (editing?.kind === 'json') {
        const updated = latest.map((source) =>
          source.id === editing.id
            ? {
                ...source,
                displayName: jsonName.trim() || catalogNameFromURL(values['baseUrl'] ?? ''),
                values,
              }
            : source,
        );
        await saveBookSources(updated);
        resetForm();
        return;
      }

      const record: BookSourceRecord = {
        id: makeJsonSourceId(latest),
        displayName: jsonName.trim() || catalogNameFromURL(values['baseUrl'] ?? ''),
        providerId: 'custom-json',
        enabled: true,
        values,
      };
      await saveBookSources([record, ...latest]);
      resetForm();
    } finally {
      if (token === validationTokenRef.current) setIsValidating(false);
    }
  };

  const handleEditZlibSource = (source: BookSourceRecord) => {
    if (isValidating) return;
    setSourceKind('zlib');
    setZlibName(source.displayName);
    setZlibValues({
      ...DEFAULT_ZLIB_VALUES,
      ...source.values,
      baseUrl: source.values['baseUrl'] ?? '',
      email: source.values['email'] ?? '',
      password: source.values['password'] ?? '',
    });
    setZlibError('');
    setEditing({ kind: 'zlib', id: source.id });
    setIsMobileFormOpen(true);
    requestAnimationFrame(() => urlInputRef.current?.focus());
  };

  const handleAddZlibSource = async () => {
    if (isValidating) return;
    const existing = useSettingsStore.getState().settings.bookSources ?? [];
    const original =
      editing?.kind === 'zlib' ? existing.find((source) => source.id === editing.id) : undefined;
    const values: typeof DEFAULT_ZLIB_VALUES = {
      ...zlibValues,
      baseUrl: zlibValues.baseUrl.trim(),
      email: zlibValues.email.trim(),
      password: zlibValues.password,
    };
    const credentialsChanged =
      !!original &&
      (normalizeCatalogURL(original.values['baseUrl'] ?? '') !==
        normalizeCatalogURL(values.baseUrl) ||
        (original.values['email'] ?? '').trim() !== values.email ||
        (original.values['password'] ?? '') !== values.password);
    if (credentialsChanged) {
      // Sessions are scoped to one mirror and account; never replay an old
      // session against a new URL or a changed password.
      values.sessionUserId = '';
      values.sessionUserKey = '';
    }
    const displayName = zlibName.trim() || catalogNameFromURL(values.baseUrl);
    if (
      process.env['NODE_ENV'] === 'production' &&
      isWebAppPlatform() &&
      isLanAddress(values.baseUrl)
    ) {
      setZlibError(_('Adding LAN addresses is not supported in the web app version.'));
      return;
    }
    const normalizedURL = normalizeCatalogURL(values.baseUrl);
    if (
      existing.some(
        (source) =>
          !(editing?.kind === 'zlib' && source.id === editing.id) &&
          isSameZlibSource(source, normalizedURL, values.email),
      )
    ) {
      setZlibError(_('This Z-Library source has already been added'));
      return;
    }

    setZlibError('');
    const token = ++validationTokenRef.current;
    setIsValidating(true);
    try {
      const validation = await getProvider('zlib').validate({
        providerId: 'zlib',
        values,
      });
      if (token !== validationTokenRef.current) return;
      if (!validation.ok) {
        setZlibError(validation.reason);
        return;
      }
      if (validation.session) {
        values.sessionUserId = validation.session.userId;
        values.sessionUserKey = validation.session.userKey;
      }

      const latest = useSettingsStore.getState().settings.bookSources ?? [];
      if (
        latest.some(
          (source) =>
            !(editing?.kind === 'zlib' && source.id === editing.id) &&
            isSameZlibSource(source, normalizedURL, values.email),
        )
      ) {
        setZlibError(_('This Z-Library source has already been added'));
        return;
      }
      if (token !== validationTokenRef.current) return;

      if (editing?.kind === 'zlib') {
        const updated = latest.map((source) =>
          source.id === editing.id
            ? {
                ...source,
                displayName,
                values,
              }
            : source,
        );
        await saveBookSources(updated);
        resetForm();
        return;
      }

      const record: BookSourceRecord = {
        id: makeZlibSourceId(latest),
        displayName,
        providerId: 'zlib',
        enabled: true,
        values,
      };
      await saveBookSources([record, ...latest]);
      resetForm();
    } finally {
      if (token === validationTokenRef.current) setIsValidating(false);
    }
  };

  const handleToggleSource = (kind: SourceKind, id: string) => {
    if (isValidating) return;
    if (kind === 'opds') {
      const latest = useSettingsStore.getState().settings.opdsCatalogs ?? [];
      void saveCatalogs(
        latest.map((catalog) =>
          catalog.id === id ? { ...catalog, disabled: !catalog.disabled } : catalog,
        ),
      );
      return;
    }
    const latest = useSettingsStore.getState().settings.bookSources ?? [];
    void saveBookSources(
      latest.map((source) =>
        source.id === id ? { ...source, enabled: !source.enabled } : source,
      ),
    );
  };

  const handleRemoveSource = (kind: SourceKind, id: string) => {
    if (isValidating) return;
    setConfirmDeleteId(null);
    if (editing?.kind === kind && editing.id === id) resetForm();
    if (kind === 'opds') {
      const latest = useSettingsStore.getState().settings.opdsCatalogs ?? [];
      void saveCatalogs(latest.filter((catalog) => catalog.id !== id));
      return;
    }
    const latest = useSettingsStore.getState().settings.bookSources ?? [];
    void saveBookSources(latest.filter((source) => source.id !== id));
  };

  const handleRequestRemoveSource = (kind: SourceKind, id: string, key: string) => {
    if (isValidating || removingKey) return;
    setConfirmDeleteId(null);
    setRemovingKey(key);
    removalTimerRef.current = window.setTimeout(() => {
      handleRemoveSource(kind, id);
      setRemovingKey(null);
      removalTimerRef.current = null;
    }, 300);
  };

  const enabledCount = allSources.filter((source) => source.enabled).length;
  const authValueKey = jsonValues['auth.valueFrom']?.trim() || 'apiKey';

  const updateJsonValue = (key: string, value: string) => {
    setJsonValues((prev) => ({ ...prev, [key]: value }));
    setJsonError('');
  };

  const updateZlibValue = (key: keyof typeof zlibValues, value: string) => {
    setZlibValues((prev) => ({ ...prev, [key]: value }));
    setZlibError('');
  };

  const handleZlibURLChange = (baseUrl: string) => {
    const previousDerivedName = catalogNameFromURL(zlibValues.baseUrl);
    const nextDerivedName = catalogNameFromURL(baseUrl);
    setZlibName((prev) =>
      !prev.trim() || prev === previousDerivedName ? nextDerivedName : prev,
    );
    updateZlibValue('baseUrl', baseUrl);
  };

  return (
    <div className='flex h-full min-h-0 flex-col sm:flex-row'>
      {/* Source list */}
      <div
        className={clsx(
          'flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-4 pb-4 pt-2 transition-all duration-300 ease-out source-manager-scroll sm:flex-none sm:px-4 sm:pb-5 sm:pt-3',
          editing ? 'sm:w-1/4' : 'sm:w-3/5',
          isMobileFormOpen && 'hidden sm:flex',
        )}
      >
        <div className='mb-3 flex items-baseline justify-between gap-3'>
          <h2 className='text-base font-semibold sm:text-sm'>{_('My Sources')}</h2>
          {!editing && (
            <span className='text-base-content/50 flex-none text-[13px] sm:text-xs'>
              {_('{{total}} sources · {{enabled}} enabled', {
                total: allSources.length,
                enabled: enabledCount,
              })}
            </span>
          )}
        </div>

        {allSources.length === 0 ? (
          <div className='border-base-300 my-4 rounded-lg border border-dashed px-6 py-10 text-center'>
            <IoBook className='text-base-content/30 mx-auto mb-3 h-9 w-9' />
            <p className='text-sm font-medium'>{_('No sources yet')}</p>
            <p className='text-base-content/60 mx-auto mt-1 max-w-[260px] text-xs leading-relaxed'>
              {_(
                'Add an OPDS catalog, a Z-Library account, or a JSON source to search from your library.',
              )}
            </p>
            <button
              type='button'
              onClick={handleShowAddForm}
              className='btn btn-primary btn-sm mt-4'
            >
              <IoAdd className='h-4 w-4' />
              {_('Add Source')}
            </button>
          </div>
        ) : (
          <ul className='flex flex-col'>
            {allSources.map((source) => {
              const enabled = source.enabled;
              const catalog = source.catalog;
              const confirmKey = `${source.kind}:${source.id}`;
              const isEditing = editing?.kind === source.kind && editing.id === source.id;
              const isRemoving = removingKey === confirmKey;
              const actionsDisabled = isValidating || isRemoving;
              return (
                <li
                  key={confirmKey}
                  ref={isEditing ? editingRowRef : undefined}
                  style={
                    isRemoving
                      ? {
                          maxHeight: 0,
                          paddingTop: 0,
                          paddingBottom: 0,
                          borderBottomWidth: 0,
                        }
                      : undefined
                  }
                  className={clsx(
                    'border-base-300 relative flex max-h-[150px] flex-wrap items-center gap-x-3 gap-y-3 overflow-hidden border-b py-3.5 transition-all duration-300 ease-out sm:flex-nowrap sm:gap-y-2 sm:py-4',
                    isEditing && 'bg-primary/5 sm:rounded-md',
                    isRemoving && 'pointer-events-none translate-x-[110%] opacity-0',
                  )}
                >
                  <div className='min-w-0 flex-1 basis-full sm:basis-0 max-sm:pr-16'>
                    <div className='flex min-w-0 items-center gap-1.5 text-[15px] font-medium sm:text-sm'>
                      {source.icon && <span className='flex-none'>{source.icon}</span>}
                      <div className='truncate'>
                        {catalog && !editing ? (
                          <button
                            type='button'
                            title={_('Browse')}
                            onClick={() => handleOpenCatalog(catalog)}
                            className='hover:underline'
                          >
                            {source.name}
                          </button>
                        ) : (
                          source.name
                        )}
                      </div>
                    </div>
                    {!editing && (
                      <div className='text-base-content/50 mt-1 truncate text-[13px] sm:mt-0.5 sm:text-xs'>
                        {source.url}
                      </div>
                    )}
                  </div>
                  {editing ? (
                    isEditing && (
                      <button
                        type='button'
                        onClick={resetForm}
                        disabled={isValidating}
                        aria-label={_('Exit edit mode')}
                        title={_('Exit edit mode')}
                        className='btn btn-ghost btn-xs btn-square text-base-content/60 hover:text-base-content min-h-11 w-11 flex-none disabled:opacity-40 sm:min-h-6 sm:w-6'
                      >
                        <IoArrowBack className='h-5 w-5 sm:h-4 sm:w-4' />
                      </button>
                    )
                  ) : (
                    <div className='flex w-full items-center justify-between gap-2 sm:contents'>
                      <div className='flex min-w-0 items-center gap-2 sm:contents'>
                        <span className='bg-base-300/70 text-base-content/70 flex-none rounded px-2 py-1 text-xs sm:px-1.5 sm:py-0.5 sm:text-[11px]'>
                          {source.providerId === 'zlib'
                            ? _('Z-Library')
                            : source.kind === 'json'
                              ? _('JSON')
                              : catalog && isPresetCatalog(catalog)
                                ? _('OPDS')
                                : _('Custom')}
                        </span>
                        <span
                          className={clsx(
                            'flex flex-none items-center gap-1 text-xs sm:w-[58px] sm:text-[11px]',
                            enabled ? 'text-success' : 'text-base-content/40',
                          )}
                        >
                          <span
                            className={clsx(
                              'h-1.5 w-1.5 flex-none rounded-full',
                              enabled ? 'bg-success' : 'bg-base-content/30',
                            )}
                          />
                          {enabled ? _('Enabled') : _('Disabled')}
                        </span>
                      </div>
                      <div className='flex flex-none items-center gap-1 sm:contents'>
                        <button
                          type='button'
                          role='switch'
                          aria-checked={enabled}
                          aria-label={_('Toggle {{name}}', { name: source.name })}
                          disabled={actionsDisabled}
                          onClick={() => handleToggleSource(source.kind, source.id)}
                          className={clsx(
                            'focus-visible:ring-primary/40 relative inline-flex h-7 w-11 flex-none items-center rounded-full px-0.5 transition-colors before:absolute before:-inset-y-2 before:inset-x-0 before:content-[""] focus:outline-none focus-visible:ring-2 disabled:opacity-50 max-sm:absolute max-sm:right-0 max-sm:top-3 max-sm:z-10 sm:h-5 sm:w-9 sm:before:hidden',
                            enabled ? 'bg-primary' : 'bg-base-300',
                          )}
                        >
                          <span
                            className={clsx(
                              'bg-base-100 inline-block h-[22px] w-[22px] rounded-full shadow transition-transform sm:h-4 sm:w-4',
                              enabled ? 'translate-x-[18px] sm:translate-x-4' : 'translate-x-0',
                            )}
                          />
                        </button>
                        <button
                          type='button'
                          aria-label={_('Edit {{name}}', { name: source.name })}
                          title={_('Edit')}
                          disabled={actionsDisabled}
                          onClick={() => {
                            if (catalog) {
                              handleEditCatalog(catalog);
                            } else if (source.bookSource?.providerId === 'zlib') {
                              handleEditZlibSource(source.bookSource);
                            } else if (source.bookSource) {
                              handleEditJsonSource(source.bookSource);
                            }
                          }}
                          className='btn btn-ghost btn-xs btn-square text-base-content/50 min-h-11 w-11 flex-none bg-base-200/60 active:bg-base-300/70 disabled:opacity-40 sm:min-h-6 sm:w-6 sm:bg-transparent'
                        >
                          <IoCreateOutline className='h-5 w-5 sm:h-4 sm:w-4' />
                        </button>
                        {(() => {
                          const isConfirming = confirmDeleteId === confirmKey;
                          return (
                            <button
                              type='button'
                              aria-label={_('Delete {{name}}', { name: source.name })}
                              aria-pressed={isConfirming}
                              title={_('Delete')}
                              disabled={actionsDisabled}
                              onBlur={() => {
                                if (isConfirming) setConfirmDeleteId(null);
                              }}
                              onClick={() => {
                                if (isConfirming) {
                                  handleRequestRemoveSource(source.kind, source.id, confirmKey);
                                } else {
                                  setConfirmDeleteId(confirmKey);
                                }
                              }}
                              className={clsx(
                                'btn btn-ghost btn-xs btn-square min-h-11 w-11 flex-none disabled:opacity-40 sm:min-h-6 sm:w-6',
                                isConfirming
                                  ? 'text-error bg-error/15 hover:bg-error/20 sm:bg-error/10'
                                  : 'text-base-content/50 hover:text-error bg-base-200/60 active:bg-base-300/70 sm:bg-transparent',
                              )}
                            >
                              <IoTrash className='h-5 w-5 sm:h-4 sm:w-4' />
                            </button>
                          );
                        })()}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {!editing && (
          <p className='text-base-content/40 mt-3 text-xs leading-relaxed'>
            {_('Only enabled sources are searched in Online Sources mode.')}
          </p>
        )}
      </div>

      {/* Add source panel */}
      <aside
        className={clsx(
          'sm:border-base-300 min-h-0 flex-1 overflow-y-auto px-4 pb-4 pt-2 transition-all duration-300 ease-out source-manager-scroll sm:flex-none sm:overflow-y-auto sm:border-l sm:px-4 sm:py-3',
          'sm:flex sm:flex-col',
          editing ? 'sm:w-3/4' : 'sm:w-2/5',
          isMobileFormOpen ? 'flex flex-col' : 'hidden',
        )}
      >
        <div
          className={clsx(
            'source-form-header source-editing-header -mx-4 -mt-2 mb-3 flex min-h-[64px] items-center gap-3 border-b border-base-content/10 px-4 pb-2 max-sm:hidden sm:mx-0 sm:mt-0 sm:min-h-0 sm:border-0 sm:px-0 sm:pb-0',
            editing ? 'items-center' : 'items-start',
          )}
        >
          {editing ? (
            <button
              type='button'
              onClick={resetForm}
              disabled={isValidating}
              aria-label={_('Exit edit mode')}
              title={_('Exit edit mode')}
              className='btn btn-ghost btn-square min-h-11 w-11 flex-none text-base-content/70 sm:hidden'
            >
              <IoArrowBack className='h-5 w-5' />
            </button>
          ) : (
            <button
              type='button'
              onClick={resetForm}
              disabled={isValidating}
              aria-label={_('Back to sources')}
              title={_('Back to sources')}
              className='btn btn-ghost btn-sm btn-square min-h-11 w-11 flex-none sm:hidden'
            >
              <IoArrowBack className='h-5 w-5' />
            </button>
          )}
          <div className='min-w-0 flex-1'>
            <h2 className='truncate text-lg font-semibold sm:text-sm'>
              {editing ? editingName : _('Add Source')}
            </h2>
            {!editing && (
              <p className='text-base-content/60 mt-1 text-[13px] leading-relaxed sm:text-xs'>
                {sourceKind === 'opds'
                  ? _('Pick a preset, or enter an OPDS URL.')
                  : sourceKind === 'zlib'
                    ? _('Point at a Z-Library mirror and sign in with your account.')
                    : _('Point at a JSON search endpoint and map its fields.')}
              </p>
            )}
          </div>
        </div>

        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (sourceKind === 'json') {
              void handleAddJsonSource();
            } else if (sourceKind === 'zlib') {
              void handleAddZlibSource();
            } else {
              void handleAddCatalog();
            }
          }}
          className='source-manager-form flex min-h-0 flex-1 flex-col gap-3'
        >
          <div className='flex flex-col gap-1'>
            <label className='text-base-content/70 text-xs'>{_('Source type')}</label>
            <SelectMenu
              label={_('Source type')}
              value={sourceKind}
              disabled={isValidating || !!editing}
              options={[
                { value: 'opds', label: _('OPDS') },
                { value: 'zlib', label: _('Z-Library') },
                { value: 'json', label: _('Generic JSON') },
              ]}
              onChange={(value) => {
                setSourceKind(value as SourceKind);
                setUrlError('');
                setJsonError('');
                setZlibError('');
              }}
            />
          </div>

          {sourceKind === 'opds' && popularCatalogs.length > 0 && (
            <div className='flex flex-col gap-1'>
              <label className='text-base-content/70 text-xs'>{_('Source')}</label>
              <SelectMenu
                label={_('Source')}
                value={presetId}
                disabled={isValidating}
                options={[
                  { value: CUSTOM_PRESET_ID, label: _('Custom') },
                  ...popularCatalogs.map((catalog) => ({
                    value: catalog.id,
                    label: `${catalog.name} (${_('Preset')})`,
                  })),
                ]}
                onChange={handlePresetChange}
              />
            </div>
          )}

          {sourceKind === 'opds' && (
            <div className='flex flex-col gap-1'>
              <label htmlFor='opds-source-url' className='text-base-content/70 text-xs'>
                {_('URL')}
              </label>
              <input
                id='opds-source-url'
                ref={urlInputRef}
                type='url'
                value={newCatalog.url}
                onChange={(e) => handleURLChange(e.target.value)}
                placeholder='https://example.com/opds'
                className='input input-bordered input-sm w-full placeholder:text-sm'
                disabled={isValidating}
              />
              <p className='text-base-content/40 text-[11px]'>
                {_('An OPDS address starting with http:// or https://')}
              </p>
              {urlError && <p className='text-error text-xs'>{urlError}</p>}
              <label htmlFor='opds-source-name' className='text-base-content/70 mt-1 text-xs'>
                {_('Display name (optional)')}
              </label>
              <input
                id='opds-source-name'
                type='text'
                value={newCatalog.name}
                onChange={(e) => setNewCatalog((prev) => ({ ...prev, name: e.target.value }))}
                placeholder={
                  popularCatalogs.find((catalog) => catalog.id === presetId)?.name ??
                  catalogNameFromURL(newCatalog.url)
                }
                className='input input-bordered input-sm w-full placeholder:text-sm'
                disabled={isValidating}
              />
            </div>
          )}

          {sourceKind === 'json' && (
            <div className='flex flex-col gap-1'>
              <JsonInput
                id='json-base-url'
                label={_('Base URL')}
                type='url'
                value={jsonValues['baseUrl'] ?? ''}
                placeholder='https://example.com'
                disabled={isValidating}
                onChange={(value) => {
                  setJsonValues((prev) => ({ ...prev, baseUrl: value }));
                  setJsonError('');
                }}
              />
              <JsonInput
                id='json-name'
                label={_('Display name (optional)')}
                value={jsonName}
                placeholder={catalogNameFromURL(jsonValues['baseUrl'] ?? '')}
                disabled={isValidating}
                onChange={setJsonName}
              />
              <p className='text-base-content/40 text-[11px]'>
                {_('A JSON search endpoint starting with http:// or https://')}
              </p>
              {jsonError && <p className='text-error text-xs'>{jsonError}</p>}
            </div>
          )}

          {sourceKind === 'zlib' && (
            <div className='flex flex-col gap-1'>
              <JsonInput
                id='zlib-name'
                label={_('Display name (optional)')}
                value={zlibName}
                placeholder={catalogNameFromURL(zlibValues.baseUrl)}
                disabled={isValidating}
                onChange={setZlibName}
              />
              <JsonInput
                id='zlib-base-url'
                label={_('URL')}
                type='url'
                value={zlibValues.baseUrl}
                placeholder='https://your-mirror.example'
                disabled={isValidating}
                onChange={handleZlibURLChange}
              />
              <JsonInput
                id='zlib-email'
                label={_('Email')}
                type='text'
                value={zlibValues.email}
                placeholder='you@example.com'
                disabled={isValidating}
                onChange={(value) => updateZlibValue('email', value)}
              />
              <JsonInput
                id='zlib-password'
                label={_('Password')}
                type='password'
                value={zlibValues.password}
                disabled={isValidating}
                onChange={(value) => updateZlibValue('password', value)}
              />
              <p className='text-base-content/40 text-[11px]'>
                {_('Your credentials are stored locally and sent only to the mirror you enter.')}
              </p>
              {zlibError && <p className='text-error text-xs'>{zlibError}</p>}
            </div>
          )}

          {sourceKind !== 'zlib' && (
            <div className='border-base-300 border-t pt-3'>
              <button
                type='button'
                onClick={() => setShowAdvanced((show) => !show)}
                aria-expanded={showAdvanced}
                className='text-base-content/60 hover:text-base-content flex min-h-11 w-full items-center gap-2 rounded-xl bg-base-200/40 px-3 text-sm sm:min-h-0 sm:w-auto sm:gap-1.5 sm:rounded-none sm:bg-transparent sm:px-0 sm:text-xs'
              >
                <IoChevronForward
                  className={clsx(
                    'h-4 w-4 shrink-0 transition-transform sm:h-3.5 sm:w-3.5',
                    showAdvanced && 'rotate-90',
                  )}
                />
                <span>{_('Advanced')}</span>
                <span className='text-base-content/50 sm:text-base-content/40'>
                  {sourceKind === 'opds' ? _('Username & Password') : _('Search & Field Mapping')}
                </span>
              </button>
              {showAdvanced && sourceKind === 'opds' ? (
                <div className='mt-3 flex flex-col gap-3'>
                  <div className='flex flex-col gap-1'>
                    <label htmlFor='opds-source-username' className='text-base-content/70 text-xs'>
                      {_('Username (optional)')}
                    </label>
                    <input
                      id='opds-source-username'
                      type='text'
                      value={newCatalog.username}
                      onChange={(e) =>
                        setNewCatalog((prev) => ({ ...prev, username: e.target.value }))
                      }
                      placeholder={_('Username')}
                      className='input input-bordered input-sm w-full placeholder:text-sm'
                      disabled={isValidating}
                      autoComplete='username'
                    />
                  </div>
                  <div className='flex flex-col gap-1'>
                    <label htmlFor='opds-source-password' className='text-base-content/70 text-xs'>
                      {_('Password (optional)')}
                    </label>
                    <div className='relative'>
                      <input
                        id='opds-source-password'
                        type={showPassword ? 'text' : 'password'}
                        value={newCatalog.password}
                        onChange={(e) =>
                          setNewCatalog((prev) => ({ ...prev, password: e.target.value }))
                        }
                        placeholder={_('Password')}
                        className='input input-bordered input-sm w-full pr-10 placeholder:text-sm'
                        disabled={isValidating}
                        autoComplete='current-password'
                      />
                      <button
                        type='button'
                        onClick={() => setShowPassword((show) => !show)}
                        className='btn btn-ghost btn-xs btn-square absolute right-1 top-1/2 min-h-6 w-6 -translate-y-1/2'
                        tabIndex={-1}
                        aria-label={showPassword ? _('Hide password') : _('Show password')}
                      >
                        {showPassword ? (
                          <IoEyeOff className='h-4 w-4' />
                        ) : (
                          <IoEye className='h-4 w-4' />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              ) : showAdvanced && sourceKind === 'json' ? (
                <div className='mt-3 flex flex-col gap-3'>
                  <JsonInput
                    id='json-search-path'
                    label={_('Search path')}
                    value={jsonValues['search.path'] ?? ''}
                    placeholder='/search?q={query}&page={page}'
                    disabled={isValidating}
                    onChange={(value) => updateJsonValue('search.path', value)}
                  />
                  <div className='flex flex-col gap-1'>
                    <label className='text-base-content/70 text-xs'>{_('Search method')}</label>
                    <SelectMenu
                      label={_('Search method')}
                      value={jsonValues['search.method'] ?? 'GET'}
                      disabled={isValidating}
                      options={[
                        { value: 'GET', label: 'GET' },
                        { value: 'POST', label: 'POST' },
                      ]}
                      onChange={(value) => updateJsonValue('search.method', value)}
                    />
                  </div>
                  <JsonInput
                    id='json-items-path'
                    label={_('Items path')}
                    value={jsonValues['search.itemsPath'] ?? ''}
                    placeholder='data.items'
                    disabled={isValidating}
                    onChange={(value) => updateJsonValue('search.itemsPath', value)}
                  />
                  <JsonInput
                    id='json-hasmore-path'
                    label={_('Has more path (optional)')}
                    value={jsonValues['search.hasMorePath'] ?? ''}
                    placeholder='data.hasMore'
                    disabled={isValidating}
                    onChange={(value) => updateJsonValue('search.hasMorePath', value)}
                  />
                  <div className='text-base-content/50 text-[11px]'>{_('Field mapping')}</div>
                  <div className='grid grid-cols-2 gap-2'>
                    <JsonInput
                      id='json-map-id'
                      label={_('ID')}
                      value={jsonValues['mapping.id'] ?? ''}
                      disabled={isValidating}
                      onChange={(value) => updateJsonValue('mapping.id', value)}
                    />
                    <JsonInput
                      id='json-map-title'
                      label={_('Title')}
                      value={jsonValues['mapping.title'] ?? ''}
                      disabled={isValidating}
                      onChange={(value) => updateJsonValue('mapping.title', value)}
                    />
                    <JsonInput
                      id='json-map-author'
                      label={_('Authors')}
                      value={jsonValues['mapping.author'] ?? ''}
                      disabled={isValidating}
                      onChange={(value) => updateJsonValue('mapping.author', value)}
                    />
                    <JsonInput
                      id='json-map-cover'
                      label={_('Cover')}
                      value={jsonValues['mapping.cover'] ?? ''}
                      disabled={isValidating}
                      onChange={(value) => updateJsonValue('mapping.cover', value)}
                    />
                    <JsonInput
                      id='json-map-format'
                      label={_('Format')}
                      value={jsonValues['mapping.format'] ?? ''}
                      disabled={isValidating}
                      onChange={(value) => updateJsonValue('mapping.format', value)}
                    />
                    <JsonInput
                      id='json-map-size'
                      label={_('Size')}
                      value={jsonValues['mapping.size'] ?? ''}
                      disabled={isValidating}
                      onChange={(value) => updateJsonValue('mapping.size', value)}
                    />
                    <JsonInput
                      id='json-map-download'
                      label={_('Download')}
                      value={jsonValues['mapping.download'] ?? ''}
                      disabled={isValidating}
                      onChange={(value) => updateJsonValue('mapping.download', value)}
                    />
                  </div>
                  <div className='text-base-content/50 text-[11px]'>{_('Authentication')}</div>
                  <div className='flex flex-col gap-1'>
                    <label className='text-base-content/70 text-xs'>{_('Auth type')}</label>
                    <SelectMenu
                      label={_('Auth type')}
                      value={jsonValues['auth.type'] ?? 'none'}
                      disabled={isValidating}
                      options={[
                        { value: 'none', label: _('None') },
                        { value: 'header', label: _('Header') },
                        { value: 'query', label: _('Query parameter') },
                      ]}
                      onChange={(value) => updateJsonValue('auth.type', value)}
                    />
                  </div>
                  {jsonValues['auth.type'] !== 'none' && (
                    <>
                      <JsonInput
                        id='json-auth-name'
                        label={_('Auth name')}
                        value={jsonValues['auth.name'] ?? ''}
                        placeholder='X-API-Key'
                        disabled={isValidating}
                        onChange={(value) => updateJsonValue('auth.name', value)}
                      />
                      <JsonInput
                        id='json-auth-value-field'
                        label={_('Auth value field')}
                        value={jsonValues['auth.valueFrom'] ?? ''}
                        placeholder='apiKey'
                        disabled={isValidating}
                        onChange={(value) => updateJsonValue('auth.valueFrom', value)}
                      />
                      <JsonInput
                        id='json-auth-secret'
                        label={_('Auth secret')}
                        type='password'
                        value={jsonValues[authValueKey] ?? ''}
                        disabled={isValidating}
                        onChange={(value) => updateJsonValue(authValueKey, value)}
                      />
                    </>
                  )}
                </div>
              ) : (
                <p className='text-base-content/40 mt-1.5 text-[11px]'>
                  {sourceKind === 'opds'
                    ? _('Only needed for private catalogs.')
                    : _('Defaults work for most JSON APIs.')}
                </p>
              )}
            </div>
          )}

          <div
            className='mt-auto flex justify-end gap-2 pt-2 pb-4'
            style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
          >
            <button
              type='button'
              onClick={resetForm}
              className='btn btn-sm min-h-11 min-w-0 flex-1 rounded-full sm:min-h-8 sm:min-w-[88px] sm:flex-none sm:rounded-lg'
              disabled={isValidating}
            >
              {_('Cancel')}
            </button>
            <button
              type='submit'
              className='btn btn-primary btn-sm min-h-11 min-w-0 flex-1 rounded-full sm:min-h-8 sm:min-w-[88px] sm:flex-none sm:rounded-lg'
              disabled={isValidating}
            >
              {isValidating ? (
                <>
                  <span className='loading loading-spinner loading-xs'></span>
                  {_('Validating...')}
                </>
              ) : (
                editing ? _('Save Changes') : _('Add Source')
              )}
            </button>
          </div>
        </form>
      </aside>

      {/* Mobile add button */}
      {!isMobileFormOpen && (
        <div className='border-base-300 flex-none border-t px-4 py-3 sm:hidden'>
          <button
            type='button'
            onClick={handleShowAddForm}
            className='btn btn-primary btn-sm min-h-11 w-full rounded-full'
          >
            <IoAdd className='h-4 w-4' />
            {_('Add Source')}
          </button>
        </div>
      )}
    </div>
  );
}
