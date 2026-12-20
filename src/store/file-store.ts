import { mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from './memory-store';
import { StoreState, type Snapshot } from './state';

export interface FileStoreOptions {
  file: string;
  latencyMs?: number;
}

/**
 * MemoryStore that saves the whole state to a JSON file after every write. The data set is small
 * (one record per booking), so rewriting the file each time is simpler than any partial format.
 *
 * One process per file. Two processes on the same file would each save their own copy and overwrite
 * the other's bookings. Running more than one instance needs a real database (see README, NOT BUILT).
 */
export class FileStore extends MemoryStore {
  private readonly file: string;

  private constructor(options: FileStoreOptions) {
    super({ latencyMs: options.latencyMs });
    this.file = options.file;
  }

  /** Loads the file if it exists. A missing file is an empty store; a broken file is an error. */
  static async open(options: FileStoreOptions): Promise<FileStore> {
    const store = new FileStore(options);
    const snapshot = await readSnapshot(options.file);
    if (snapshot) store.load(StoreState.fromSnapshot(snapshot));
    return store;
  }

  protected override async commit(next: StoreState): Promise<void> {
    const json = JSON.stringify(next.toSnapshot());
    const tmp = `${this.file}.tmp`;
    await mkdir(path.dirname(this.file), { recursive: true });
    const handle = await open(tmp, 'w');
    try {
      await handle.writeFile(json, 'utf8');
      // Flush before the rename, so a crash cannot leave a renamed but empty file.
      await handle.sync();
    } finally {
      await handle.close();
    }
    // rename replaces the target in one step: a reader sees the old file or the new one, never half.
    await rename(tmp, this.file);
  }
}

async function readSnapshot(file: string): Promise<Snapshot | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  // Starting empty on a broken file would overwrite the real data on the next write, so fail loudly.
  const data = JSON.parse(text) as Partial<Snapshot>;
  if (data.version !== 1 || !Array.isArray(data.bookings) || !Array.isArray(data.deliveries)) {
    throw new Error(`${file} is not a version 1 store file`);
  }
  return data as Snapshot;
}
