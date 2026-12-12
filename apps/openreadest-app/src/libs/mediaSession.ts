import { isTauriAppPlatform } from '@/services/environment';
import { getOSPlatform } from '@/utils/misc';
import { invoke } from '@tauri-apps/api/core';
import { addPluginListener, PluginListener, PermissionState } from '@tauri-apps/api/core';

export interface MediaMetadata {
  title?: string;
  artist?: string;
  album?: string;
  artwork?: string;
}

export interface PlaybackState {
  playing: boolean;
  position?: number; // in milliseconds
  duration?: number; // in milliseconds
}

export interface MediaSessionState {
  active: boolean;
  keepAppInForeground?: boolean;
  notificationTitle?: string;
  notificationText?: string;
  foregroundServiceTitle?: string;
  foregroundServiceText?: string;
}

interface Permissions {
  postNotification: PermissionState;
}

export class TauriMediaSession {
  private handlers: { [key: string]: (() => void) | ((position: number) => void) } = {};
  private eventListenerInited: boolean = false;
  private eventListeners: PluginListener[] = [];
  // setActive calls run strictly in order, so the last requested state wins natively.
  private activeChain: Promise<void> = Promise.resolve();

  private async requestPostNotificationPermission() {
    const permission = await invoke<Permissions>('plugin:native-tts|checkPermissions');
    if (permission.postNotification.startsWith('prompt')) {
      await invoke<Permissions>('plugin:native-tts|requestPermissions', {
        permissions: ['postNotification'],
      });
    }
  }

  private async initializeListeners() {
    if (this.eventListenerInited) return;
    this.eventListenerInited = true;

    const playListener = await addPluginListener('native-tts', 'media-session-play', () => {
      if (this.handlers['play']) {
        (this.handlers['play'] as () => void)();
      }
    });
    this.eventListeners.push(playListener);

    const pauseListener = await addPluginListener('native-tts', 'media-session-pause', () => {
      if (this.handlers['pause']) {
        (this.handlers['pause'] as () => void)();
      }
    });
    this.eventListeners.push(pauseListener);

    const nextListener = await addPluginListener('native-tts', 'media-session-next', () => {
      if (this.handlers['nexttrack']) {
        (this.handlers['nexttrack'] as () => void)();
      }
    });
    this.eventListeners.push(nextListener);

    const previousListener = await addPluginListener('native-tts', 'media-session-previous', () => {
      if (this.handlers['previoustrack']) {
        (this.handlers['previoustrack'] as () => void)();
      }
    });
    this.eventListeners.push(previousListener);

    const stopListener = await addPluginListener('native-tts', 'media-session-stop', () => {
      if (this.handlers['stop']) {
        (this.handlers['stop'] as () => void)();
      }
    });
    this.eventListeners.push(stopListener);

    const seekListener = await addPluginListener(
      'native-tts',
      'media-session-seek',
      (event: { payload: { position: number } }) => {
        const position = event.payload.position;
        if (this.handlers['seekto']) {
          (this.handlers['seekto'] as (position: number) => void)(position);
        }
      },
    );
    this.eventListeners.push(seekListener);
  }

  private async cleanupListeners() {
    for (const listener of this.eventListeners) {
      await listener.unregister();
    }
    this.eventListeners = [];
    this.eventListenerInited = false;
  }

  async updateMetadata(metadata: MediaMetadata) {
    try {
      await invoke('plugin:native-tts|update_media_session_metadata', { payload: metadata });
    } catch (error) {
      console.error('Failed to update media metadata:', error);
    }
  }

  async updatePlaybackState(state: PlaybackState) {
    try {
      await invoke('plugin:native-tts|update_media_session_state', { payload: state });
    } catch (error) {
      console.error('Failed to update playback state:', error);
    }
  }

  // Serialized: a stop issued while setActive(true) is still registering listeners
  // runs after it, ends with active:false and unregisters every listener it added.
  setActive(sessionState: MediaSessionState): Promise<void> {
    const run = this.activeChain.then(() => this.applyActive(sessionState));
    this.activeChain = run;
    return run;
  }

  // Never rejects, so one failure cannot break the chain.
  private async applyActive(sessionState: MediaSessionState) {
    try {
      if (sessionState.active) {
        if (sessionState.keepAppInForeground) {
          await this.requestPostNotificationPermission();
        }
        await this.initializeListeners();
      } else {
        await this.cleanupListeners();
      }
      await invoke('plugin:native-tts|set_media_session_active', {
        payload: sessionState,
      });
    } catch (error) {
      console.error('Failed to set media session active state:', error);
    }
  }

  setActionHandler(action: string, handler: (() => void) | ((position: number) => void) | null) {
    if (handler) {
      this.handlers[action] = handler;
    } else {
      delete this.handlers[action];
    }
  }
}

export function getMediaSession() {
  if ('mediaSession' in navigator) {
    return navigator.mediaSession;
  } else if (getOSPlatform() === 'android' && isTauriAppPlatform()) {
    return new TauriMediaSession();
  }
  return null;
}

export type TTSMediaSession = MediaSession | TauriMediaSession;

export interface TTSMediaActionHandlers {
  play: () => void;
  pause: () => void;
  stop: () => void;
  next: () => void;
  previous: () => void;
  seekForward: () => void;
  seekBackward: () => void;
}

export interface TTSMediaMetadataInput {
  title: string;
  artist: string;
  album: string;
  artwork?: string;
}

const TTS_MEDIA_ACTIONS: MediaSessionAction[] = [
  'play',
  'pause',
  'stop',
  'nexttrack',
  'previoustrack',
  'seekforward',
  'seekbackward',
];

function setActionHandlerSafe(
  session: TTSMediaSession,
  action: MediaSessionAction,
  handler: (() => void) | null,
) {
  try {
    session.setActionHandler(action, handler);
  } catch {
    // Some engines reject unsupported actions; they are best-effort.
  }
}

/**
 * Bind lock-screen / system media controls to the background TTS player.
 * Rebinding is intentional: the global player takes over from the reader
 * component when the book closes.
 */
export function bindTTSMediaSessionActions(
  session: TTSMediaSession,
  handlers: TTSMediaActionHandlers,
) {
  const mapping: Partial<Record<MediaSessionAction, () => void>> = {
    play: handlers.play,
    pause: handlers.pause,
    stop: handlers.stop,
    nexttrack: handlers.next,
    previoustrack: handlers.previous,
    seekforward: handlers.seekForward,
    seekbackward: handlers.seekBackward,
  };
  for (const action of TTS_MEDIA_ACTIONS) {
    const handler = mapping[action];
    if (handler) setActionHandlerSafe(session, action, handler);
  }
}

export function unbindTTSMediaSessionActions(session: TTSMediaSession) {
  for (const action of TTS_MEDIA_ACTIONS) {
    setActionHandlerSafe(session, action, null);
  }
}

export async function updateTTSMediaSessionMetadata(
  session: TTSMediaSession,
  metadata: TTSMediaMetadataInput,
): Promise<void> {
  try {
    if (session instanceof TauriMediaSession) {
      await session.updateMetadata({
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        artwork: metadata.artwork || '',
      });
    } else if (typeof MediaMetadata !== 'undefined') {
      session.metadata = new MediaMetadata({
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        artwork: metadata.artwork
          ? [{ src: metadata.artwork, sizes: '512x512', type: 'image/png' }]
          : [],
      });
    }
  } catch (error) {
    console.warn('Failed to update TTS media metadata:', error);
  }
}

export async function updateTTSMediaSessionPlaybackState(
  session: TTSMediaSession,
  playing: boolean,
): Promise<void> {
  try {
    if (session instanceof TauriMediaSession) {
      await session.updatePlaybackState({ playing });
    } else {
      session.playbackState = playing ? 'playing' : 'paused';
    }
  } catch (error) {
    console.warn('Failed to update TTS media playback state:', error);
  }
}

/** Clear handlers and release the OS media session. */
export async function deactivateTTSMediaSession(session: TTSMediaSession): Promise<void> {
  unbindTTSMediaSessionActions(session);
  try {
    if (session instanceof TauriMediaSession) {
      await session.setActive({ active: false });
    } else {
      session.metadata = null;
      session.playbackState = 'none';
    }
  } catch (error) {
    console.warn('Failed to deactivate TTS media session:', error);
  }
}
