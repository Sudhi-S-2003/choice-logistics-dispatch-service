import { createReadStream, createWriteStream, promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { assertSafeKey, IStorageProvider, PutOptions, StorageObjectMissing } from './storage.provider';

/**
 * Local disk or a mounted volume. Writes to a temporary name and renames, so a half-written upload never
 * appears under its real key.
 */
export class LocalStorageProvider implements IStorageProvider {
  readonly name = 'local';
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private resolve(key: string): string {
    assertSafeKey(key);
    const target = path.resolve(this.root, key);
    if (!target.startsWith(this.root + path.sep)) throw new Error('Unsafe storage key');
    return target;
  }

  async put(key: string, body: Readable, _options: PutOptions): Promise<void> {
    const target = this.resolve(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.part`;
    try {
      await pipeline(body, createWriteStream(temporary, { flags: 'wx' }));
      await fs.rename(temporary, target);
    } catch (err) {
      await fs.rm(temporary, { force: true });
      throw err;
    }
  }

  async get(key: string): Promise<Readable> {
    const target = this.resolve(key);
    try {
      await fs.access(target);
    } catch {
      throw new StorageObjectMissing(key);
    }
    return createReadStream(target);
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }
}
