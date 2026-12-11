// The S3 bucket of the integration stand (UL-260). The dev stand only creates `app-dev`, and the CI
// container starts empty, so the specs that store objects create `S3_BUCKET` first.
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { S3Settings } from '../../../src/core/storage/storage.service.js';

/** Creates the bucket of `settings` unless it exists. Safe to call from every spec. */
export async function ensureBucket(settings: S3Settings): Promise<void> {
  const admin = new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    forcePathStyle: settings.forcePathStyle,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
  });
  try {
    await admin.send(new HeadBucketCommand({ Bucket: settings.bucket }));
  } catch {
    await admin.send(new CreateBucketCommand({ Bucket: settings.bucket }));
  } finally {
    admin.destroy();
  }
}
