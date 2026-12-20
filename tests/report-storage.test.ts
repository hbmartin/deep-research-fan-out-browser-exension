// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  classifyDirectoryError,
  createNestedDirectory,
  isDirectoryPickerSupported,
  isReportFileEmpty,
  queryDirectoryPermission,
  uniqueFilename,
  UnverifiedWriteError,
  writeUniqueMarkdown,
} from '../src/report-storage';

function notFound(): Error {
  return Object.assign(new Error('Not found'), { name: 'NotFoundError' });
}

class MemoryDirectory {
  readonly directories = new Map<string, MemoryDirectory>();
  readonly files = new Map<string, string>();
  closeCount = 0;
  abortCount = 0;
  fail?: 'open' | 'write' | 'close' | 'close_after_replace';

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FileSystemDirectoryHandle> {
    let directory = this.directories.get(name);
    if (!directory && options?.create) {
      directory = new MemoryDirectory();
      this.directories.set(name, directory);
    }
    if (!directory) throw notFound();
    return directory as unknown as FileSystemDirectoryHandle;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandle> {
    if (!this.files.has(name) && !options?.create) throw notFound();
    if (options?.create && !this.files.has(name)) this.files.set(name, '');
    const directory = this;
    let pending = this.files.get(name) ?? '';
    return {
      name,
      kind: 'file',
      async getFile() { return { size: directory.files.get(name)!.length } as File; },
      async createWritable() {
        if (directory.fail === 'open') throw new Error('disk full');
        return {
          async write(value: FileSystemWriteChunkType) {
            if (directory.fail === 'write') throw new Error('disk full');
            pending = String(value);
          },
          async close() {
            if (directory.fail === 'close') throw new Error('disk full');
            directory.files.set(name, pending);
            if (directory.fail === 'close_after_replace') throw new Error('disk full');
            directory.closeCount += 1;
          },
          async abort() { directory.abortCount += 1; },
        } as FileSystemWritableFileStream;
      },
    } as FileSystemFileHandle;
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name)) throw notFound();
  }
}

describe('chosen-folder report storage', () => {
  it('feature-detects the picker without assuming Firefox support', () => {
    expect(isDirectoryPickerSupported({} as typeof globalThis)).toBe(false);
    expect(isDirectoryPickerSupported({ showDirectoryPicker: () => undefined } as unknown as typeof globalThis)).toBe(true);
  });

  it('queries write permission without requesting it', async () => {
    const queryPermission = vi.fn(async () => 'granted' as PermissionState);
    const requestPermission = vi.fn(async () => 'granted' as PermissionState);
    const handle = { queryPermission, requestPermission } as unknown as FileSystemDirectoryHandle;
    await expect(queryDirectoryPermission(handle)).resolves.toBe('granted');
    expect(queryPermission).toHaveBeenCalledWith({ mode: 'readwrite' });
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('creates nested directories, numbers collisions, writes, and closes the stream', async () => {
    const root = new MemoryDirectory();
    const runDirectory = await createNestedDirectory(root as unknown as FileSystemDirectoryHandle, 'year/run-folder') as unknown as MemoryDirectory;
    runDirectory.files.set('chatgpt.md', 'first');
    runDirectory.files.set('chatgpt (1).md', 'second');

    expect(await uniqueFilename(runDirectory as unknown as FileSystemDirectoryHandle, 'chatgpt.md')).toBe('chatgpt (2).md');
    await expect(writeUniqueMarkdown(root as unknown as FileSystemDirectoryHandle, 'year/run-folder', 'chatgpt.md', '# report')).resolves.toEqual({
      requestedRelativePath: 'year/run-folder/chatgpt.md',
      actualRelativePath: 'year/run-folder/chatgpt (2).md',
    });
    expect(runDirectory.files.get('chatgpt (2).md')).toBe('# report');
    expect(runDirectory.closeCount).toBe(1);
  });

  it.each(['open', 'write', 'close'] as const)('leaves the empty file after a failed %s and numbers a later write', async (stage) => {
    const root = new MemoryDirectory();
    const runDirectory = await createNestedDirectory(
      root as unknown as FileSystemDirectoryHandle, 'year/run-folder',
    ) as unknown as MemoryDirectory;
    runDirectory.fail = stage;

    const error = await writeUniqueMarkdown(
      root as unknown as FileSystemDirectoryHandle, 'year/run-folder', 'chatgpt.md', '# report',
    ).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: 'disk full' });
    expect(error).not.toBeInstanceOf(UnverifiedWriteError);
    expect(runDirectory.files.get('chatgpt.md')).toBe('');

    runDirectory.fail = undefined;
    await expect(writeUniqueMarkdown(
      root as unknown as FileSystemDirectoryHandle, 'year/run-folder', 'chatgpt.md', '# report',
    )).resolves.toMatchObject({ actualRelativePath: 'year/run-folder/chatgpt (1).md' });
    expect(runDirectory.files.get('chatgpt.md')).toBe('');
    expect(runDirectory.files.get('chatgpt (1).md')).toBe('# report');
  });

  it.each(['has content', 'cannot be read back'])('reports an unverified write if close fails and the file %s', async (state) => {
    const root = new MemoryDirectory();
    const runDirectory = await createNestedDirectory(
      root as unknown as FileSystemDirectoryHandle, 'run',
    ) as unknown as MemoryDirectory;
    runDirectory.fail = 'close_after_replace';
    if (state === 'cannot be read back') {
      const getFileHandle = runDirectory.getFileHandle.bind(runDirectory);
      runDirectory.getFileHandle = async (name, options) => Object.assign(await getFileHandle(name, options), {
        getFile: async () => { throw notFound(); },
      });
    }
    const error = await writeUniqueMarkdown(
      root as unknown as FileSystemDirectoryHandle, 'run', 'chatgpt.md', '# report',
    ).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(UnverifiedWriteError);
    expect(error).toMatchObject({ cause: { message: 'disk full' } });
    expect(runDirectory.files.get('chatgpt.md')).toBe('# report');
  });

  it.each(['', 'user content'])('keeps a colliding user file containing %j when the write fails', async (content) => {
    const root = new MemoryDirectory();
    const runDirectory = await createNestedDirectory(
      root as unknown as FileSystemDirectoryHandle, 'year/run-folder',
    ) as unknown as MemoryDirectory;
    const getFileHandle = runDirectory.getFileHandle.bind(runDirectory);
    runDirectory.getFileHandle = async (name, options) => {
      if (options?.create) runDirectory.files.set(name, content);
      return getFileHandle(name, options);
    };
    runDirectory.fail = 'write';

    await expect(writeUniqueMarkdown(
      root as unknown as FileSystemDirectoryHandle, 'year/run-folder', 'chatgpt.md', '# report', async () => undefined,
    )).rejects.toThrow('disk full');
    expect(runDirectory.files.get('chatgpt.md')).toBe(content);
  });

  it('keeps content written by someone else after the failed close reads an empty file', async () => {
    const root = new MemoryDirectory() as unknown as FileSystemDirectoryHandle;
    const directory = await createNestedDirectory(root, 'run') as unknown as MemoryDirectory;
    directory.fail = 'close';
    const getFileHandle = directory.getFileHandle.bind(directory);
    directory.getFileHandle = async (name, options) => {
      const handle = await getFileHandle(name, options);
      const read = handle.getFile.bind(handle);
      handle.getFile = async () => {
        const snapshot = await read();
        directory.files.set(name, 'written by another process');
        return snapshot;
      };
      return handle;
    };

    await expect(writeUniqueMarkdown(root, 'run', 'chatgpt.md', '# report')).rejects.toThrow('disk full');
    expect(directory.files.get('chatgpt.md')).toBe('written by another process');
  });

  it.each([
    { state: 'empty', path: 'year/run-folder/empty.md', empty: true },
    { state: 'written', path: 'year/run-folder/written.md', empty: false },
    { state: 'missing', path: 'year/run-folder/missing.md', empty: false },
    { state: 'in a missing folder', path: 'year/other-run/empty.md', empty: false },
    { state: 'outside the folder', path: '../empty.md', empty: false },
  ])('reports whether a file that is $state is empty without creating anything', async ({ path, empty }) => {
    const root = new MemoryDirectory();
    const handle = root as unknown as FileSystemDirectoryHandle;
    const folder = await createNestedDirectory(handle, 'year/run-folder') as unknown as MemoryDirectory;
    folder.files.set('empty.md', '');
    folder.files.set('written.md', '# report');

    await expect(isReportFileEmpty(handle, path)).resolves.toBe(empty);
    expect([...folder.files]).toEqual([['empty.md', ''], ['written.md', '# report']]);
    expect([...root.directories.keys()]).toEqual(['year']);
    expect([...root.directories.get('year')!.directories.keys()]).toEqual(['run-folder']);
  });

  it('does not call a file empty when it cannot be read', async () => {
    const root = new MemoryDirectory() as unknown as FileSystemDirectoryHandle;
    const folder = await createNestedDirectory(root, 'run') as unknown as MemoryDirectory;
    folder.files.set('chatgpt.md', '');
    const getFileHandle = folder.getFileHandle.bind(folder);
    folder.getFileHandle = async (name, options) => Object.assign(await getFileHandle(name, options), {
      getFile: async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); },
    });
    await expect(isReportFileEmpty(root, 'run/chatgpt.md')).resolves.toBe(false);
  });

  it('classifies permission, missing-handle, and general write failures', () => {
    expect(classifyDirectoryError(Object.assign(new Error(), { name: 'NotAllowedError' }))).toBe('permission_required');
    expect(classifyDirectoryError(Object.assign(new Error(), { name: 'InvalidStateError' }))).toBe('directory_unavailable');
    expect(classifyDirectoryError(new Error('disk full'))).toBe('write_failed');
  });
});

it('reserves separate names for simultaneous versions before creating either file', async () => {
  const root = new MemoryDirectory() as unknown as FileSystemDirectoryHandle;
  const paths: string[] = [];
  const write = (text: string) => writeUniqueMarkdown(root, 'run', 'report.md', text, async (path) => {
    paths.push(path);
  });
  await Promise.all([write('one'), write('two')]);
  expect(paths).toEqual(['run/report.md', 'run/report (1).md']);
  const folder = await root.getDirectoryHandle('run') as unknown as MemoryDirectory;
  expect([...folder.files.values()]).toEqual(['one', 'two']);
});

it('does not create a file if recording the destination fails', async () => {
  const root = new MemoryDirectory() as unknown as FileSystemDirectoryHandle;
  await expect(writeUniqueMarkdown(root, 'run', 'report.md', 'one', async () => {
    throw new Error('Could not persist');
  })).rejects.toThrow('Could not persist');
  const folder = await root.getDirectoryHandle('run') as unknown as MemoryDirectory;
  expect(folder.files.size).toBe(0);
});

it('aborts staged contents if recording the close fails', async () => {
  const root = new MemoryDirectory() as unknown as FileSystemDirectoryHandle;
  const folder = await createNestedDirectory(root, 'run') as unknown as MemoryDirectory;
  const authorizeClose = vi.fn(async () => {
    expect(folder.files.get('report.md')).toBe('');
    expect(folder.closeCount).toBe(0);
    throw new Error('Could not record close');
  });

  await expect(writeUniqueMarkdown(root, 'run', 'report.md', '# report', undefined, authorizeClose))
    .rejects.toThrow('Could not record close');
  expect(authorizeClose).toHaveBeenCalledTimes(1);
  expect(folder.abortCount).toBe(1);
  expect(folder.closeCount).toBe(0);
  expect(folder.files.get('report.md')).toBe('');
});

it('preserves a file created while the queue records its destination', async () => {
  const root = new MemoryDirectory() as unknown as FileSystemDirectoryHandle;
  const folder = await createNestedDirectory(root, 'run') as unknown as MemoryDirectory;
  await expect(writeUniqueMarkdown(root, 'run', 'report.md', 'new report', async () => {
    folder.files.set('report.md', 'existing report');
  })).rejects.toThrow('occupied');
  expect(folder.files.get('report.md')).toBe('existing report');
});
