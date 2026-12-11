import { Global, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LocalStorageProvider } from './local-storage.provider';
import { MediaStorageService } from './media-storage.service';
import { S3StorageProvider } from './s3-storage.provider';
import { IStorageProvider, STORAGE_PROVIDER } from './storage.provider';

/**
 * STORAGE_PROVIDER for delivery photos (0.2.0 F4): s3 (Silo in this cluster, or a cloud bucket) or local (the default outside
 * production). Production refuses local unless STORAGE_LOCAL_ALLOW_IN_PROD=true, because a pod's own disk is one disk: losing it
 * loses the proofs of delivery, and it pins the service to one pod. The same settings as support-service's.
 */
export function createStorageProvider(config: ConfigService): IStorageProvider {
  const logger = new Logger('StorageModule');
  const provider = config.get<string>('STORAGE_PROVIDER', 'local');

  if (provider === 's3') {
    const bucket = config.get<string>('S3_BUCKET');
    if (!bucket) throw new Error('S3_BUCKET is required with STORAGE_PROVIDER=s3');
    const endpoint = config.get<string>('S3_ENDPOINT') || undefined;
    const accessKeyId = config.get<string>('S3_ACCESS_KEY_ID') || undefined;
    const secretAccessKey = config.get<string>('S3_SECRET_ACCESS_KEY') || undefined;
    // Refused here, because otherwise the first sign is a failed upload, long after the service looked healthy
    if (!accessKeyId !== !secretAccessKey) {
      throw new Error('S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together');
    }
    if (endpoint && !accessKeyId) {
      throw new Error('S3_ENDPOINT needs S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY: only a cloud bucket can use a pod identity');
    }
    // Silo and MinIO need the bucket in the path. A cloud bucket uses its own host name, so path style follows the endpoint
    const pathStyle = config.get<string>('S3_FORCE_PATH_STYLE') || undefined;
    logger.log(`Storing delivery photos in S3 bucket ${bucket}`);
    return new S3StorageProvider({
      bucket,
      region: config.get<string>('S3_REGION') || 'us-east-1',
      endpoint,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: pathStyle === undefined ? !!endpoint : pathStyle !== 'false',
    });
  }

  if (provider !== 'local') throw new Error(`Unknown STORAGE_PROVIDER ${provider}; use local or s3`);
  if (process.env.NODE_ENV === 'production' && config.get<string>('STORAGE_LOCAL_ALLOW_IN_PROD') !== 'true') {
    throw new Error('STORAGE_PROVIDER=local refused in production: set s3, or STORAGE_LOCAL_ALLOW_IN_PROD=true with a shared volume');
  }
  return new LocalStorageProvider(config.get<string>('MEDIA_STORAGE_DIR', './storage/media'));
}

@Global()
@Module({
  providers: [{ provide: STORAGE_PROVIDER, useFactory: createStorageProvider, inject: [ConfigService] }, MediaStorageService],
  exports: [MediaStorageService],
})
export class StorageModule {}
