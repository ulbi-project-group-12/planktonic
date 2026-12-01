import { describe, expect, it } from 'vitest';
import { withoutLogging } from './smtp.transport.js';

describe('withoutLogging', () => {
  it('drops the parameters that make nodemailer print letters, keeping the rest', () => {
    expect(
      withoutLogging(
        'smtps://user:pass@mail.example.com:465/?debug=true&Logger=1&tls.rejectUnauthorized=false',
      ),
    ).toBe('smtps://user:pass@mail.example.com:465/?tls.rejectUnauthorized=false');
    expect(withoutLogging('smtp://127.0.0.1:1025')).toBe('smtp://127.0.0.1:1025');
  });
});
