import { HttpException, Inject, Injectable, Logger, NotFoundException, PayloadTooLargeException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { IStorageProvider, STORAGE_PROVIDER, StorageKeys, StorageObjectMissing } from './storage.provider';

const DATA_URL = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/;
const HTTP_URL = /^https?:\/\/\S+$/;
/** A stored photo's file name, as store() makes it: never a path. */
export const PHOTO_FILE = /^[A-Za-z0-9_-]{1,120}\.(jpeg|png|webp)$/;
const CONTENT_TYPE: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** The store refused or could not be reached (12 Dec 2026): 503 STORAGE_UNAVAILABLE, as document-scan and support answer; nothing was recorded. */
const unavailable = () => new ServiceUnavailableException({ error: ERROR_CODES.STORAGE_UNAVAILABLE, message: 'The photo store is unavailable; nothing was recorded, so try again' });
const why = (err: unknown) => (err as { name?: string; Code?: string; code?: string })?.Code ?? (err as { code?: string })?.code ?? (err as { name?: string })?.name ?? 'unknown';

/** The bytes decide what a photo is: the data URL's type comes from the client. */
function sniffImage(bytes: Buffer): 'jpeg' | 'png' | 'webp' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * POD and cheque photos (0.2.0 F4). A base64 data URL from the driver app is stored through the storage provider (Silo, the S3
 * store in this cluster, in production; local disk outside it) under a key this service makes, and replaced by the photo's own
 * path here, `/logistics/photos/<tripId>/<file>`, which only GET /logistics/photos reads, with its permission and book checked.
 * An http(s) URL from an upload service is kept as it is.
 */
@Injectable()
export class MediaStorageService {
  private readonly logger = new Logger(MediaStorageService.name);
  private readonly publicBase: string;
  private readonly maxBytes: number;
  private readonly urlHosts: string[];

  constructor(
    config: ConfigService,
    @Inject(STORAGE_PROVIDER) private readonly storage: IStorageProvider,
  ) {
    this.publicBase = config.get<string>('MEDIA_PUBLIC_BASE_URL', '/logistics/photos').replace(/\/$/, '');
    this.maxBytes = Number(config.get<string>('MEDIA_MAX_BYTES', String(8 * 1024 * 1024)));
    this.urlHosts = (config.get<string>('MEDIA_ALLOWED_URL_HOSTS') ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  }

  isImageReference(value: string | undefined | null): boolean {
    const v = value?.trim() ?? '';
    return DATA_URL.test(v) || this.isAllowedUrl(v);
  }

  /** A stored URL is later opened by supervisors. In production it must be https on a host the deployment names. */
  private isAllowedUrl(value: string): boolean {
    if (!HTTP_URL.test(value)) return false;
    if (process.env.NODE_ENV !== 'production') return true;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && this.urlHosts.includes(url.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  /**
   * Persists an image reference for a trip and returns what to store on the row. `errorCode` is raised when the value is not
   * an image (POD_PHOTO_MANDATORY, CHEQUE_PHOTO_MANDATORY).
   */
  async store(value: string | undefined | null, tripId: string, name: string, errorCode: string): Promise<string> {
    const v = value?.trim() ?? '';
    if (this.isAllowedUrl(v)) return v;

    const match = DATA_URL.exec(v);
    if (!match) {
      throw new UnprocessableEntityException({
        error: errorCode,
        message: 'An image (camera photo or image URL) is mandatory',
      });
    }

    const buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
    if (buffer.length > this.maxBytes) {
      throw new PayloadTooLargeException({
        error: ERROR_CODES.MEDIA_TOO_LARGE,
        message: `Image is ${(buffer.length / 1024 / 1024).toFixed(1)} MB; the limit is ${(this.maxBytes / 1024 / 1024).toFixed(1)} MB`,
      });
    }

    const ext = sniffImage(buffer);
    if (!ext) {
      throw new UnprocessableEntityException({ error: errorCode, message: 'That file is not a JPEG, PNG or WebP photo' });
    }
    // Random: a cheque photo must not be reachable by guessing an order number and a time
    const fileName = `${name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}-${randomUUID()}.${ext}`;
    try {
      await this.storage.put(StorageKeys.photo(tripId, fileName), Readable.from(buffer), { contentType: CONTENT_TYPE[ext] });
    } catch (err) {
      if (err instanceof HttpException) throw err;
      // Never the key's secret or the object's bytes: the store's error code only
      this.logger.error(`Storing a photo of trip ${tripId} failed: ${why(err)}`);
      throw unavailable();
    }
    return `${this.publicBase}/${tripId}/${fileName}`;
  }

  /**
   * Removes photos store() kept for a delivery that was then not recorded (its transaction refused or failed), so none is left with no
   * row pointing at it. Best effort: a photo that cannot be removed is logged and left. A URL that is not one of ours is ignored.
   */
  async discard(urls: string[]): Promise<void> {
    for (const url of urls) {
      const m = url.startsWith(`${this.publicBase}/`) ? /^([A-Za-z0-9-]+)\/([^/]+)$/.exec(url.slice(this.publicBase.length + 1)) : null;
      if (!m || !PHOTO_FILE.test(m[2])) continue;
      await this.storage.delete(StorageKeys.photo(m[1], m[2])).catch((err) => this.logger.warn(`A photo of trip ${m[1]} was kept, not removed: ${why(err)}`));
    }
  }

  /** A stored photo of a trip, for GET /logistics/photos (the caller checked the trip). Missing is 404 PHOTO_NOT_FOUND. */
  async read(tripId: string, fileName: string): Promise<{ body: Readable; contentType: string }> {
    const ext = PHOTO_FILE.exec(fileName)?.[1];
    if (!ext) throw new NotFoundException({ error: ERROR_CODES.PHOTO_NOT_FOUND, message: 'No such photo' });
    try {
      return { body: await this.storage.get(StorageKeys.photo(tripId, fileName)), contentType: CONTENT_TYPE[ext] };
    } catch (err) {
      if (err instanceof StorageObjectMissing) throw new NotFoundException({ error: ERROR_CODES.PHOTO_NOT_FOUND, message: 'No such photo' });
      if (err instanceof HttpException) throw err;
      this.logger.error(`Reading a photo of trip ${tripId} failed: ${why(err)}`);
      throw unavailable();
    }
  }
}
