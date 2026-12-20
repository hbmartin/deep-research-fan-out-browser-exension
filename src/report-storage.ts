import {
  deleteReportDirectoryConfig,
  getReportDirectoryConfig,
  putReportDirectoryConfig,
} from './db';
import type { ArtifactSaveFallbackReason, ReportDirectoryConfig } from './types';

const WRITE_PERMISSION = { mode: 'readwrite' } as const;

export function isDirectoryPickerSupported(target: typeof globalThis = globalThis): boolean {
  return typeof (target as typeof globalThis & { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

export async function queryDirectoryPermission(handle: FileSystemDirectoryHandle): Promise<PermissionState> {
  if (!handle || typeof handle.queryPermission !== 'function') return 'denied';
  try { return await handle.queryPermission(WRITE_PERMISSION); }
  catch { return 'denied'; }
}

export async function chooseReportDirectory(target: Window = window): Promise<ReportDirectoryConfig> {
  const handle = await target.showDirectoryPicker({ id: 'deep-research-reports', mode: 'readwrite', startIn: 'documents' });
  const config: ReportDirectoryConfig = {
    handle,
    displayName: handle.name,
    configuredAt: Date.now(),
    needsReconnect: await queryDirectoryPermission(handle) !== 'granted',
  };
  await putReportDirectoryConfig(config);
  return config;
}

export async function reconnectReportDirectory(config: ReportDirectoryConfig): Promise<PermissionState> {
  const permission = typeof config.handle.requestPermission === 'function'
    ? await config.handle.requestPermission(WRITE_PERMISSION)
    : await queryDirectoryPermission(config.handle);
  await putReportDirectoryConfig({
    ...config,
    needsReconnect: permission !== 'granted',
    ...(permission === 'granted' ? { lastWriteFailureAt: undefined } : {}),
  });
  return permission;
}

export async function disconnectReportDirectory(): Promise<void> {
  await deleteReportDirectoryConfig();
}

export async function markReportDirectoryNeedsReconnect(config: ReportDirectoryConfig, needsReconnect: boolean): Promise<void> {
  const current = await getReportDirectoryConfig();
  if (!current || current.configuredAt !== config.configuredAt || current.displayName !== config.displayName) return;
  if (current.needsReconnect === needsReconnect && (needsReconnect || current.lastWriteFailureAt === undefined)) return;
  await putReportDirectoryConfig({
    ...current,
    needsReconnect,
    ...(!needsReconnect ? { lastWriteFailureAt: undefined } : {}),
  });
}

export async function markReportDirectoryWriteFailure(
  config: ReportDirectoryConfig,
  failedAt = Date.now(),
): Promise<void> {
  const current = await getReportDirectoryConfig();
  if (!current || current.configuredAt !== config.configuredAt || current.displayName !== config.displayName) return;
  await putReportDirectoryConfig({ ...current, needsReconnect: false, lastWriteFailureAt: failedAt });
}

export function classifyDirectoryError(error: unknown): ArtifactSaveFallbackReason {
  const name = errorName(error);
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'permission_required';
  if (name === 'InvalidStateError' || name === 'NotFoundError' || name === 'AbortError') return 'directory_unavailable';
  return 'write_failed';
}

/** The folder rejected the final step, and the file may still hold the report. */
export class UnverifiedWriteError extends Error {
  constructor(cause: unknown) {
    super('The folder write could not be verified.', { cause });
    this.name = 'UnverifiedWriteError';
  }
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error && 'name' in error ? String(error.name) : '';
}

function pathParts(relativeFolder: string): string[] {
  const parts = relativeFolder.split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..' || part.includes('\\'))) {
    throw new Error('Invalid report folder path.');
  }
  return parts;
}

export async function createNestedDirectory(
  root: FileSystemDirectoryHandle,
  relativeFolder: string,
): Promise<FileSystemDirectoryHandle> {
  let current = root;
  for (const part of pathParts(relativeFolder)) current = await current.getDirectoryHandle(part, { create: true });
  return current;
}

async function fileExists(directory: FileSystemDirectoryHandle, filename: string): Promise<boolean> {
  try {
    await directory.getFileHandle(filename);
    return true;
  } catch (error) {
    if (errorName(error) === 'NotFoundError') return false;
    throw error;
  }
}

export async function uniqueFilename(directory: FileSystemDirectoryHandle, requestedFilename: string): Promise<string> {
  if (!await fileExists(directory, requestedFilename)) return requestedFilename;
  const match = /^(.*?)(\.[^.]+)?$/.exec(requestedFilename);
  const stem = match?.[1] || requestedFilename;
  const extension = match?.[2] || '';
  for (let index = 1; ; index += 1) {
    const candidate = `${stem} (${index})${extension}`;
    if (!await fileExists(directory, candidate)) return candidate;
  }
}

// Serialize filename selection through creation only. A slow stream must not
// prevent a different version from reserving its own filename.
const reservations = new Map<string, Promise<void>>();

async function isEmpty(file: FileSystemFileHandle): Promise<boolean> {
  try { return (await file.getFile()).size === 0; }
  catch { return false; }
}

/** Whether a file recorded before an earlier write still has no content. Any doubt returns false. */
export async function isReportFileEmpty(root: FileSystemDirectoryHandle, relativePath: string): Promise<boolean> {
  try {
    const parts = pathParts(relativePath);
    const filename = parts.pop()!;
    let directory = root;
    for (const part of parts) directory = await directory.getDirectoryHandle(part);
    return await isEmpty(await directory.getFileHandle(filename));
  } catch { return false; }
}

async function reserveFile(
  directory: FileSystemDirectoryHandle, folder: string, requested: string,
  beforeCreate?: (path: string) => Promise<void>,
) {
  const key = `${folder}/${requested}`;
  const previous = reservations.get(key);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  reservations.set(key, gate);
  await previous;
  try {
    const filename = await uniqueFilename(directory, requested);
    if (beforeCreate) {
      await beforeCreate(`${folder}/${filename}`);
      // A user or another process may have created the name during the DB commit.
      if (await fileExists(directory, filename)) throw new Error('The chosen filename is now occupied.');
    }
    return { filename, file: await directory.getFileHandle(filename, { create: true }) };
  } finally {
    release();
    if (reservations.get(key) === gate) reservations.delete(key);
  }
}

/** Throws `UnverifiedWriteError` if the report may have been saved. After any other error it was not. */
export async function writeUniqueMarkdown(
  root: FileSystemDirectoryHandle,
  relativeFolder: string,
  requestedFilename: string,
  markdown: string,
  beforeCreate?: (path: string) => Promise<void>,
): Promise<{ requestedRelativePath: string; actualRelativePath: string }> {
  const directory = await createNestedDirectory(root, relativeFolder);
  const { filename, file } = await reserveFile(directory, relativeFolder, requestedFilename, beforeCreate);
  let writable: FileSystemWritableFileStream | undefined;
  let closing = false;
  try {
    writable = await file.createWritable();
    await writable.write(markdown);
    // The browser stages the text elsewhere and replaces the file only on close.
    closing = true;
    await writable.close();
  } catch (error) {
    if (writable && typeof writable.abort === 'function') await writable.abort().catch(() => undefined);
    // The target may be shared with outside writers. Leave the directory entry in place.
    if (closing && !await isEmpty(file)) throw new UnverifiedWriteError(error);
    throw error;
  }
  return {
    requestedRelativePath: `${relativeFolder}/${requestedFilename}`,
    actualRelativePath: `${relativeFolder}/${filename}`,
  };
}

export { getReportDirectoryConfig };
