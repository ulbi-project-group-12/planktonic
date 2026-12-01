import { describe, expect, it, vi } from 'vitest';
import { MailDeliveryError } from './mail.types.js';
import { ResendMailTransport } from './resend.transport.js';

const message = {
  to: 'ada@example.com',
  subject: 'Subject',
  text: 'Text',
  html: '<p>Html</p>',
  idempotencyKey: 'sign-in-link/1',
};

describe('ResendMailTransport', () => {
  it('posts the letter with the key, the sender and the idempotency key', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 'x' }));
    await new ResendMailTransport('re_key', 'App <a@b.c>', fetchImpl).send(message);

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer re_key',
      'Idempotency-Key': 'sign-in-link/1',
    });
    expect(JSON.parse(init?.body as string)).toEqual({
      from: 'App <a@b.c>',
      to: ['ada@example.com'],
      subject: 'Subject',
      text: 'Text',
      html: '<p>Html</p>',
    });
  });

  it('reports a refusal by status and error name only, never by its message', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { name: 'validation_error', message: 'Invalid `to`: ada@example.com' },
          { status: 422 },
        ),
      );
    const failure = new ResendMailTransport('re_key', 'a@b.c', fetchImpl).send(message);
    await expect(failure).rejects.toBeInstanceOf(MailDeliveryError);
    await expect(failure).rejects.toMatchObject({ reason: 'status 422 validation_error' });
    await expect(failure).rejects.not.toHaveProperty('message', expect.stringContaining('ada@'));
  });

  it('reports a network failure without details', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed'));
    await expect(
      new ResendMailTransport('re_key', 'a@b.c', fetchImpl).send(message),
    ).rejects.toMatchObject({ reason: 'network error' });
  });
});
