// Presigned links are computed locally, so these run without a store: they check what the link
// says (host, signed headers, lifetime). storage.int-spec.ts checks that SeaweedFS honours it.
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  NoSuchKey,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../config/env.js';
import {
  attachmentDisposition,
  DEFAULT_LINK_TTL_SECONDS,
  MAX_LINK_TTL_SECONDS,
  StorageService,
} from './storage.service.js';

const env: Partial<Env> = {
  S3_ENDPOINT: 'http://seaweedfs:8333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-files',
  S3_ACCESS_KEY_ID: 'unit-access-key',
  S3_SECRET_ACCESS_KEY: 'unit-secret-key',
  S3_FORCE_PATH_STYLE: true,
};

function configOf(values: Partial<Env>): ConfigService<Env, true> {
  return { get: (name: keyof Env) => values[name] } as unknown as ConfigService<Env, true>;
}

const services: StorageService[] = [];

function storage(values: Partial<Env> = env): StorageService {
  const service = new StorageService(configOf(values));
  services.push(service);
  return service;
}

afterEach(() => {
  for (const service of services.splice(0)) service.onModuleDestroy();
});

describe('StorageService.presignPut', () => {
  it('signs for the public endpoint, never the internal one', async () => {
    const url = new URL(
      await storage().presignPut({ key: 'a/b.png', contentType: 'image/png', contentLength: 3 }),
    );
    expect(url.origin).toBe('https://files.example.test');
    expect(url.pathname).toBe('/app-files/a/b.png');
    expect(url.href).not.toContain('seaweedfs');
  });

  it('signs the content type and length as headers, so the store checks them', async () => {
    const url = new URL(
      await storage().presignPut({ key: 'k', contentType: 'image/png', contentLength: 1234 }),
    );
    expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual([
      'content-length',
      'content-type',
      'host',
    ]);
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    // No checksum the browser would have to compute.
    expect([...url.searchParams.keys()].some((name) => /checksum/i.test(name))).toBe(false);
  });

  it('lives 900 s by default and as long as asked otherwise', async () => {
    const service = storage();
    const byDefault = new URL(
      await service.presignPut({ key: 'k', contentType: 'text/plain', contentLength: 1 }),
    );
    expect(byDefault.searchParams.get('X-Amz-Expires')).toBe(String(DEFAULT_LINK_TTL_SECONDS));
    const short = new URL(
      await service.presignPut({
        key: 'k',
        contentType: 'text/plain',
        contentLength: 1,
        expiresIn: 60,
      }),
    );
    expect(short.searchParams.get('X-Amz-Expires')).toBe('60');
  });

  it.each([0, -1, 1.5, MAX_LINK_TTL_SECONDS + 1])('refuses expiresIn %s', (expiresIn) => {
    expect(() =>
      storage().presignPut({ key: 'k', contentType: 'text/plain', contentLength: 1, expiresIn }),
    ).toThrow(RangeError);
  });

  it.each([-1, 0.5, Number.NaN])('refuses contentLength %s', (contentLength) => {
    expect(() =>
      storage().presignPut({ key: 'k', contentType: 'text/plain', contentLength }),
    ).toThrow(RangeError);
  });

  it('keeps a path prefix of the public endpoint', async () => {
    const url = new URL(
      await storage({ ...env, S3_PUBLIC_ENDPOINT: 'https://app.example.test/s3' }).presignPut({
        key: 'k',
        contentType: 'text/plain',
        contentLength: 1,
      }),
    );
    expect(url.origin + url.pathname).toBe('https://app.example.test/s3/app-files/k');
  });

  it('puts the bucket in the host without path style', async () => {
    const url = new URL(
      await storage({
        ...env,
        S3_PUBLIC_ENDPOINT: 'https://s3.example.test',
        S3_FORCE_PATH_STYLE: false,
      }).presignPut({ key: 'k', contentType: 'text/plain', contentLength: 1 }),
    );
    expect(url.host).toBe('app-files.s3.example.test');
    expect(url.pathname).toBe('/k');
  });
});

describe('StorageService.presignGet', () => {
  it('signs for the public endpoint', async () => {
    const url = new URL(await storage().presignGet({ key: 'a/b.png' }));
    expect(url.origin).toBe('https://files.example.test');
    expect(url.pathname).toBe('/app-files/a/b.png');
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String(DEFAULT_LINK_TTL_SECONDS));
    expect(url.searchParams.has('response-content-disposition')).toBe(false);
  });

  it('counts the life from the given signing date, not from the call (UL-894)', async () => {
    const signingDate = new Date('2026-12-10T10:00:00.000Z');
    const url = new URL(await storage().presignGet({ key: 'k', expiresIn: 30, signingDate }));
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261210T100000Z');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('30');
  });

  it('asks for an attachment with the download name', async () => {
    const url = new URL(await storage().presignGet({ key: 'k', downloadName: 'отчёт "Q4".pdf' }));
    expect(url.searchParams.get('response-content-disposition')).toBe(
      attachmentDisposition('отчёт "Q4".pdf'),
    );
  });

  it('can ask for an inline file with the checked content type (UL-264)', async () => {
    const url = new URL(
      await storage().presignGet({
        key: 'k',
        downloadName: 'cat.png',
        disposition: 'inline',
        contentType: 'image/png',
        expiresIn: 120,
      }),
    );
    expect(url.searchParams.get('response-content-disposition')).toBe(
      `inline; filename="cat.png"; filename*=UTF-8''cat.png`,
    );
    expect(url.searchParams.get('response-content-type')).toBe('image/png');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('120');
  });
});

describe('attachmentDisposition', () => {
  it('gives an ASCII fallback and the UTF-8 name', () => {
    expect(attachmentDisposition('отчёт "Q4".pdf')).toBe(
      `attachment; filename="_____ _Q4_.pdf"; filename*=UTF-8''%D0%BE%D1%82%D1%87%D1%91%D1%82%20%22Q4%22.pdf`,
    );
  });

  it("encodes the characters RFC 5987 does not allow raw: ' ( ) *", () => {
    expect(attachmentDisposition("it's (a)*.txt")).toBe(
      `attachment; filename="it's (a)*.txt"; filename*=UTF-8''it%27s%20%28a%29%2A.txt`,
    );
  });
});

describe('StorageService.copy and remove', () => {
  function sent(service: StorageService) {
    const internal = (service as unknown as { internal: S3Client }).internal;
    return vi.spyOn(internal, 'send');
  }

  it('copies inside the store, naming the source as bucket/key with each segment encoded', async () => {
    const service = storage();
    const send = sent(service).mockResolvedValue({} as never);

    await expect(service.copy('uploads/ws/a b/c', 'ws/a b/c')).resolves.toBe(true);

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(CopyObjectCommand);
    expect(command?.input).toEqual({
      Bucket: 'app-files',
      Key: 'ws/a b/c',
      CopySource: 'app-files/uploads/ws/a%20b/c',
    });
  });

  it('answers false when there is nothing to copy, and rethrows anything else', async () => {
    const service = storage();
    const send = sent(service);
    send.mockRejectedValueOnce(
      new NoSuchKey({ message: 'missing', $metadata: { httpStatusCode: 404 } }),
    );
    await expect(service.copy('uploads/x', 'x')).resolves.toBe(false);

    send.mockRejectedValueOnce(new Error('S3 down'));
    await expect(service.copy('uploads/x', 'x')).rejects.toThrow('S3 down');
  });

  it('deletes by key', async () => {
    const service = storage();
    const send = sent(service).mockResolvedValue({} as never);
    await service.remove('uploads/x');
    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(DeleteObjectCommand);
    expect(command?.input).toEqual({ Bucket: 'app-files', Key: 'uploads/x' });
  });
});
