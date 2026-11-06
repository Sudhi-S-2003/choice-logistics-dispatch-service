import { Injectable, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { ERROR_CODES } from '../../common/constants/business.constants';

const DATA_URL = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/;
const HTTP_URL = /^https?:\/\/\S+$/;

/** The bytes decide what a photo is: the data URL's type comes from the client. */
function sniffImage(bytes: Buffer): 'jpeg' | 'png' | 'webp' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * Stores POD and cheque photos. Base64 data URLs from the driver app are written to local disk
 * (MEDIA_STORAGE_DIR) and replaced by a URL; http(s) URLs from an upload service are kept as-is.
 * Swap the disk write for the S3 object store without changing callers.
 */
@Injectable()
export class MediaStorageService {
  private readonly dir: string;
  private readonly publicBase: string;
  private readonly maxBytes: number;
  private readonly urlHosts: string[];

  constructor(config: ConfigService) {
    this.dir = path.resolve(config.get<string>('MEDIA_STORAGE_DIR', './storage/media'));
    this.publicBase = config.get<string>('MEDIA_PUBLIC_BASE_URL', '/media').replace(/\/$/, '');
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
   * Persists an image reference and returns the URL to store. `errorCode` is raised when the
   * value is not an image (e.g. POD_PHOTO_MANDATORY / CHEQUE_PHOTO_MANDATORY).
   */
  async store(value: string | undefined | null, folder: string, name: string, errorCode: string): Promise<string> {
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
    const safeFolder = folder.replace(/[^A-Za-z0-9_-]/g, '_');
    // Random: a cheque photo must not be reachable by guessing an order number and a time
    const fileName = `${name.replace(/[^A-Za-z0-9_-]/g, '_')}-${randomUUID()}.${ext}`;
    const targetDir = path.join(this.dir, safeFolder);
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, fileName), buffer);
    return `${this.publicBase}/${safeFolder}/${fileName}`;
  }
}
