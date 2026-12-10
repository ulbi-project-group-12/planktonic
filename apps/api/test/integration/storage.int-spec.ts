// UL-260: the storage module against the real store (SeaweedFS from compose.yaml locally, the
// container of the `integration` job in CI). A presigned PUT stores an object, a presigned GET
// reads it back, and the links name S3_PUBLIC_ENDPOINT: the config gives the same gateway two
// host names (vitest.integration.config.ts), so a link signed for the internal one would fail.
import { randomUUID } from 'node:crypto';
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { ConfigService } from '@nestjs/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateEnv, type Env } from '../../src/core/config/env.js';
import { s3SettingsFrom, StorageService } from '../../src/core/storage/storage.service.js';

const config = new ConfigService<Env, true>(validateEnv(process.env));
const settings = s3SettingsFrom(config);
const storage = new StorageService(config);
const prefix = `int-test/${randomUUID()}`;

/** Creates the test bucket once; the dev stand only has `app-dev`. */
async function ensureBucket(): Promise<void> {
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

function put(url: string, body: string, contentType: string): Promise<Response> {
  return fetch(url, { method: 'PUT', body, headers: { 'content-type': contentType } });
}

beforeAll(async () => {
  expect(new URL(settings.publicEndpoint).host).not.toBe(new URL(settings.endpoint).host);
  await ensureBucket();
});

afterAll(() => {
  storage.onModuleDestroy();
});

describe('presigned links on the real store', () => {
  it('stores an object by presigned PUT and reads it by presigned GET', async () => {
    const key = `${prefix}/hello.txt`;
    const body = 'hello, files';
    const putUrl = await storage.presignPut({
      key,
      contentType: 'text/plain',
      contentLength: Buffer.byteLength(body),
    });
    expect(new URL(putUrl).origin).toBe(new URL(settings.publicEndpoint).origin);

    const stored = await put(putUrl, body, 'text/plain');
    expect(stored.status).toBe(200);

    const getUrl = await storage.presignGet({ key });
    expect(new URL(getUrl).origin).toBe(new URL(settings.publicEndpoint).origin);
    const read = await fetch(getUrl);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe(body);

    expect(await storage.head(key)).toEqual({
      size: Buffer.byteLength(body),
      contentType: 'text/plain',
    });
  });

  it('refuses a body of another length than the signed one', async () => {
    const key = `${prefix}/length.txt`;
    const url = await storage.presignPut({ key, contentType: 'text/plain', contentLength: 5 });
    const response = await put(url, 'longer than five', 'text/plain');
    expect(response.status).toBe(403);
    await response.body?.cancel();
    expect(await storage.head(key)).toBeNull();
  });

  it('refuses another content type than the signed one', async () => {
    const key = `${prefix}/type.txt`;
    const url = await storage.presignPut({ key, contentType: 'image/png', contentLength: 3 });
    const response = await put(url, 'abc', 'text/html');
    expect(response.status).toBe(403);
    await response.body?.cancel();
    expect(await storage.head(key)).toBeNull();
  });

  it('refuses a link whose object name was changed', async () => {
    const url = new URL(
      await storage.presignPut({
        key: `${prefix}/signed.txt`,
        contentType: 'text/plain',
        contentLength: 3,
      }),
    );
    url.pathname = url.pathname.replace('signed.txt', 'other.txt');
    const response = await put(url.href, 'abc', 'text/plain');
    expect(response.status).toBe(403);
    await response.body?.cancel();
    expect(await storage.head(`${prefix}/other.txt`)).toBeNull();
  });

  it('refuses a link signed for the internal address once its host is changed', async () => {
    const url = new URL(await storage.presignGet({ key: `${prefix}/hello.txt` }));
    url.host = new URL(settings.endpoint).host;
    const response = await fetch(url);
    expect(response.status).toBe(403);
    await response.body?.cancel();
  });

  it('sends the download name back as an attachment', async () => {
    const key = `${prefix}/named.bin`;
    await storage.write(key, new Uint8Array([1, 2, 3]), 'application/octet-stream');
    const response = await fetch(await storage.presignGet({ key, downloadName: 'отчёт.pdf' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toContain(
      "filename*=UTF-8''%D0%BE%D1%82%D1%87%D1%91%D1%82.pdf",
    );
    await response.body?.cancel();
  });
});

describe('server-side reads and writes (the worker)', () => {
  it('writes and reads an object back', async () => {
    const key = `${prefix}/preview.webp`;
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252]);
    await storage.write(key, bytes, 'image/webp');
    expect(await storage.head(key)).toEqual({ size: bytes.byteLength, contentType: 'image/webp' });
    expect(new Uint8Array(await storage.read(key))).toEqual(bytes);
  });

  it('answers null for a missing object', async () => {
    expect(await storage.head(`${prefix}/missing`)).toBeNull();
  });
});
