import { invoke, Channel } from '@tauri-apps/api/core';

export type UploadMethod = 'POST' | 'PUT';

export const enum UploadFileError {
  Unauthorized = 'Unauthorized access',
  DownloadFailed = 'File download failed',
}

export interface ProgressPayload {
  progress: number;
  total: number;
  transferSpeed: number;
}

export type ProgressHandler = (progress: ProgressPayload) => void;

const nativeTransferIds = new WeakMap<ProgressHandler, number>();

/**
 * Carries the native (Rust) transfer id on the progress handler for this
 * transfer. `libs/storage.ts` forwards the handler unchanged to
 * `tauriUpload`/`tauriDownload`, so it is the only handle that reaches the
 * `invoke` call; `cancel_transfer` needs the same numeric id.
 */
export const bindTransferId = <T extends ProgressHandler>(handler: T, transferId?: number): T => {
  if (transferId !== undefined) {
    nativeTransferIds.set(handler, transferId);
  }
  return handler;
};

const randomTransferId = (): number => {
  const ids = new Uint32Array(1);
  window.crypto.getRandomValues(ids);
  return ids[0] ?? 0;
};

/** Error message produced by `transfer_file::Error::Cancelled` in Rust. */
export const TRANSFER_CANCELLED_MESSAGE = 'transfer cancelled';

/**
 * `invoke` rejects with the serialized Rust error (a string, not an `Error`),
 * and callers further up the stack may re-wrap it, so match on the message.
 */
export const isTransferCancelled = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(TRANSFER_CANCELLED_MESSAGE);
};

export const webUpload = (file: File, uploadUrl: string, onProgress?: ProgressHandler) => {
  return new Promise<void>((resolve, reject) => {
    const startTime = Date.now();
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);

    xhr.upload.onprogress = (event) => {
      if (onProgress && event.lengthComputable) {
        onProgress({
          progress: event.loaded,
          total: event.total,
          transferSpeed: event.loaded / ((Date.now() - startTime) / 1000),
        });
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`Upload failed with status ${xhr.status}`));
      }
    };

    xhr.onerror = () => reject(new Error('Upload failed'));

    xhr.send(file);
  });
};

export const webDownload = async (
  downloadUrl: string,
  onProgress?: ProgressHandler,
  headers?: Record<string, string>,
) => {
  const response = await fetch(downloadUrl, {
    method: 'GET',
    headers: headers ? headers : undefined,
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(UploadFileError.Unauthorized);
    }
    throw new Error(UploadFileError.DownloadFailed);
  }

  const responseHeaders = Object.fromEntries(response.headers.entries());
  const contentLength =
    response.headers.get('Content-Length') || response.headers.get('X-Content-Length');
  if (!contentLength) throw new Error('Cannot track progress: Content-Length missing');

  const totalSize = parseInt(contentLength, 10);
  let receivedSize = 0;
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];

  const startTime = Date.now();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    chunks.push(value);
    receivedSize += value.length;

    if (onProgress) {
      onProgress({
        progress: receivedSize,
        total: totalSize,
        transferSpeed: receivedSize / ((Date.now() - startTime) / 1000),
      });
    }
  }

  return { headers: responseHeaders, blob: new Blob(chunks as BlobPart[]) };
};

export const tauriUpload = async (
  url: string,
  filePath: string,
  method: UploadMethod,
  progressHandler?: ProgressHandler,
  headers?: Record<string, string>,
  skipSslVerification?: boolean,
  transferId?: number,
): Promise<string> => {
  const id =
    transferId ??
    (progressHandler ? nativeTransferIds.get(progressHandler) : undefined) ??
    randomTransferId();

  const onProgress = new Channel<ProgressPayload>();
  if (progressHandler) {
    onProgress.onmessage = progressHandler;
  }

  return await invoke('upload_file', {
    id,
    url,
    filePath,
    method,
    headers: headers ?? {},
    onProgress,
    skipSslVerification,
  });
};

export const tauriDownload = async (
  url: string,
  filePath: string,
  progressHandler?: ProgressHandler,
  headers?: Record<string, string>,
  body?: string,
  singleThreaded?: boolean,
  skipSslVerification?: boolean,
  transferId?: number,
): Promise<Record<string, string>> => {
  const id =
    transferId ??
    (progressHandler ? nativeTransferIds.get(progressHandler) : undefined) ??
    randomTransferId();

  const onProgress = new Channel<ProgressPayload>();
  if (progressHandler) {
    onProgress.onmessage = progressHandler;
  }

  const responseHeaders = await invoke<Record<string, string>>('download_file', {
    id,
    url,
    filePath,
    headers: headers ?? {},
    onProgress,
    body,
    singleThreaded,
    skipSslVerification,
  });
  return responseHeaders;
};
