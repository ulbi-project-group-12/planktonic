// UL-169: the redact layer is tested with fake values only. Every value is long and unique so
// a leak cannot hide behind a common word, and every assertion checks the logger output itself.
import { Writable } from 'node:stream';
import pino from 'pino';
import { stdSerializers } from 'pino-http';
import { describe, expect, it } from 'vitest';
import { createLogRedaction, createSerializers, REDACTED } from './request-logging.js';

function captureLogger(
  serializers: pino.LoggerOptions['serializers'] = {
    err: stdSerializers.err,
  },
) {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const logger = pino({ level: 'info', redact: createLogRedaction(), serializers }, stream);
  return {
    logger,
    output: () => chunks.join(''),
    line: () => JSON.parse(chunks.join('').trim()) as Record<string, unknown>,
  };
}

describe('createLogRedaction', () => {
  it('redacts credential-bearing request and response headers', () => {
    const secrets = {
      authorization: 'unit-header-access-token-9f31',
      proxyAuthorization: 'unit-header-proxy-token-9f31',
      cookie: 'unit-header-refresh-cookie-9f31',
      responseCookie: 'unit-response-refresh-cookie-9f31',
      hubSignature: 'unit-hub-signature-9f31',
      telegramSecret: 'unit-telegram-secret-9f31',
    };
    const { logger, output, line } = captureLogger();

    logger.info({
      req: {
        headers: {
          authorization: `Bearer ${secrets.authorization}`,
          'proxy-authorization': `Basic ${secrets.proxyAuthorization}`,
          cookie: `refresh_token=${secrets.cookie}`,
          'x-hub-signature-256': secrets.hubSignature,
          'x-telegram-bot-api-secret-token': secrets.telegramSecret,
        },
      },
      res: {
        headers: {
          'set-cookie': `refresh_token=${secrets.responseCookie}; HttpOnly`,
        },
      },
    });

    for (const secret of Object.values(secrets)) {
      expect(output()).not.toContain(secret);
    }
    expect(line()).toMatchObject({
      req: {
        headers: {
          authorization: REDACTED,
          'proxy-authorization': REDACTED,
          cookie: REDACTED,
          'x-hub-signature-256': REDACTED,
          'x-telegram-bot-api-secret-token': REDACTED,
        },
      },
      res: { headers: { 'set-cookie': REDACTED } },
    });
  });

  it('redacts secrets and private content on the log object and inside an error object', () => {
    const secrets = {
      rootToken: 'unit-root-token-7c42',
      rootPassword: 'unit-root-password-7c42',
      rootBody: 'unit-root-message-body-7c42',
      errorToken: 'unit-error-token-7c42',
      errorPassword: 'unit-error-password-7c42',
      errorSecret: 'unit-error-secret-7c42',
      errorApiKey: 'unit-error-api-key-7c42',
      errorBody: 'unit-error-message-body-7c42',
      errorContent: 'unit-error-message-content-7c42',
      errorPrompt: 'unit-error-prompt-7c42',
      errorCompletion: 'unit-error-completion-7c42',
    };
    const error = Object.assign(new Error('integration delivery failed'), {
      token: secrets.errorToken,
      password: secrets.errorPassword,
      secret: secrets.errorSecret,
      apiKey: secrets.errorApiKey,
      body: secrets.errorBody,
      content: secrets.errorContent,
      prompt: secrets.errorPrompt,
      completion: secrets.errorCompletion,
    });
    const { logger, output, line } = captureLogger();

    logger.error({
      err: error,
      token: secrets.rootToken,
      password: secrets.rootPassword,
      body: secrets.rootBody,
    });

    for (const secret of Object.values(secrets)) {
      expect(output()).not.toContain(secret);
    }
    expect(line()).toMatchObject({
      token: REDACTED,
      password: REDACTED,
      body: REDACTED,
      err: {
        token: REDACTED,
        password: REDACTED,
        secret: REDACTED,
        apiKey: REDACTED,
        body: REDACTED,
        content: REDACTED,
        prompt: REDACTED,
        completion: REDACTED,
      },
    });
  });

  it('redacts the conversation of an OpenAI-style chat request and response (UL-382)', () => {
    const secrets = {
      prompt: 'unit-chat-request-prompt-3b90',
      answer: 'unit-chat-response-answer-3b90',
    };
    const { logger, output, line } = captureLogger();

    logger.warn({
      request: { model: 'vendor/model', messages: [{ role: 'user', content: secrets.prompt }] },
      response: { choices: [{ message: { role: 'assistant', content: secrets.answer } }] },
      tokensIn: 12,
    });

    for (const secret of Object.values(secrets)) {
      expect(output()).not.toContain(secret);
    }
    expect(line()).toMatchObject({
      request: { model: 'vendor/model', messages: REDACTED },
      response: { choices: REDACTED },
      tokensIn: 12,
    });
  });

  it('redacts the GitHub App private key and webhook secret of an options object (UL-312)', () => {
    const secrets = {
      privateKey: 'unit-github-app-private-key-5e18',
      webhookSecret: 'unit-github-webhook-secret-5e18',
      nestedWebhookSecret: 'unit-github-nested-webhook-secret-5e18',
      clientSecret: 'unit-github-client-secret-5e18',
    };
    const { logger, output, line } = captureLogger();

    logger.warn({
      app: {
        appId: '123',
        privateKey: secrets.privateKey,
        clientSecret: secrets.clientSecret,
        webhooks: { secret: secrets.nestedWebhookSecret },
      },
      webhooks: { secret: secrets.webhookSecret },
    });

    for (const secret of Object.values(secrets)) {
      expect(output()).not.toContain(secret);
    }
    expect(line()).toMatchObject({
      app: { appId: '123', privateKey: REDACTED, webhooks: { secret: REDACTED } },
      webhooks: { secret: REDACTED },
    });
  });

  it('redacts the camel-case session tokens, a password hash and a socket handshake', () => {
    const secrets = {
      accessToken: 'unit-access-token-3d8e',
      refreshToken: 'unit-refresh-token-3d8e',
      inviteToken: 'unit-invite-token-3d8e',
      sessionAccessToken: 'unit-session-access-token-3d8e',
      sessionRefreshToken: 'unit-session-refresh-token-3d8e',
      passwordHash: 'unit-password-hash-3d8e',
      handshakeToken: 'unit-handshake-auth-token-3d8e',
      handshakeCookie: 'unit-handshake-cookie-3d8e',
      handshakeAuthorization: 'unit-handshake-authorization-3d8e',
      bareAuthorization: 'unit-bare-authorization-3d8e',
      bareCookie: 'unit-bare-cookie-3d8e',
    };
    const { logger, output, line } = captureLogger();

    logger.info(
      {
        accessToken: secrets.accessToken,
        refreshToken: secrets.refreshToken,
        inviteToken: secrets.inviteToken,
        session: {
          userId: 'unit-user-id',
          accessToken: secrets.sessionAccessToken,
          refreshToken: secrets.sessionRefreshToken,
        },
        user: { id: 'unit-user-id', passwordHash: secrets.passwordHash },
        handshake: {
          auth: { token: secrets.handshakeToken },
          headers: {
            cookie: `refresh_token=${secrets.handshakeCookie}`,
            authorization: `Bearer ${secrets.handshakeAuthorization}`,
          },
        },
        headers: {
          authorization: `Bearer ${secrets.bareAuthorization}`,
          cookie: `refresh_token=${secrets.bareCookie}`,
        },
      },
      'session issued',
    );

    for (const secret of Object.values(secrets)) {
      expect(output()).not.toContain(secret);
    }
    // What a debugger needs stays: the message and the ids next to the redacted values.
    expect(line()).toMatchObject({
      msg: 'session issued',
      session: { userId: 'unit-user-id', accessToken: REDACTED },
      user: { id: 'unit-user-id', passwordHash: REDACTED },
      handshake: { auth: REDACTED, headers: { cookie: REDACTED, authorization: REDACTED } },
    });
  });

  it('keeps query credentials and request bodies out of a request record', () => {
    const secrets = {
      queryToken: 'unit-query-token-51ad',
      amzSignature: 'unit-amz-signature-51ad',
      password: 'unit-body-password-51ad',
      messageBody: 'unit-private-message-body-51ad',
    };
    const { logger, output, line } = captureLogger(createSerializers('api-unit-test'));

    logger.info({
      req: {
        id: 'unit-request-id',
        method: 'POST',
        url: `/api/channels/channel-1/messages?token=${secrets.queryToken}&X-Amz-Signature=${secrets.amzSignature}&page=2`,
        headers: { 'content-type': 'application/json' },
        body: {
          password: secrets.password,
          content: secrets.messageBody,
        },
      },
    });

    for (const secret of Object.values(secrets)) {
      expect(output()).not.toContain(secret);
    }
    expect(line()).toMatchObject({
      req: {
        requestId: 'unit-request-id',
        method: 'POST',
        url: '/api/channels/channel-1/messages?page=2',
        instanceId: 'api-unit-test',
      },
    });
  });
});
