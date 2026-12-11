import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable } from 'stream';
import { assertSafeKey, IStorageProvider, PutOptions, StorageObjectMissing } from './storage.provider';

export interface S3StorageConfig {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle: boolean;
}

// Each upload holds at most queueSize * partSize in memory, however large the file is
const PART_SIZE = 5 * 1024 * 1024;
const QUEUE_SIZE = 2;

// The SDK sets no timeouts of its own, so a store that stops answering would hold a request open for ever.
// Idle time, not total time: a large file on a slow connection keeps moving, and so is never cut.
const CONNECT_TIMEOUT_MS = 3000;
const SOCKET_IDLE_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 2;

/**
 * Any store speaking the S3 API: Silo on our own hardware or a cloud bucket. Only the settings differ.
 * Without explicit keys the SDK uses the pod's identity.
 *
 * The database keeps only the photo's own path in this service (/logistics/photos/...), never the store's address, and photos reach
 * people only through GET /logistics/photos/*, which checks who may see them. So the store can move, and its address is never public.
 */
export class S3StorageProvider implements IStorageProvider {
  readonly name = 's3';
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3StorageConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: config.region,
      endpoint: config.endpoint || undefined,
      forcePathStyle: config.forcePathStyle,
      maxAttempts: MAX_ATTEMPTS,
      requestHandler: { connectionTimeout: CONNECT_TIMEOUT_MS, socketTimeout: SOCKET_IDLE_TIMEOUT_MS },
      credentials:
        config.accessKeyId && config.secretAccessKey
          ? { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey }
          : undefined,
    });
  }

  async put(key: string, body: Readable, options: PutOptions): Promise<void> {
    assertSafeKey(key);
    const upload = new Upload({
      client: this.client,
      params: { Bucket: this.bucket, Key: key, Body: body, ContentType: options.contentType },
      partSize: PART_SIZE,
      queueSize: QUEUE_SIZE,
      leavePartsOnError: false,
    });
    // The SDK only reads the stream; without this a failed read would leave it waiting for ever
    const failed = new Promise<never>((_, reject) => {
      body.once('error', (err) => {
        void upload.abort();
        reject(err);
      });
    });
    await Promise.race([upload.done(), failed]);
  }

  async get(key: string): Promise<Readable> {
    assertSafeKey(key);
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return result.Body as Readable;
    } catch (err: any) {
      if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) throw new StorageObjectMissing(key);
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
