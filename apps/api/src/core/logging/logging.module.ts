import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import type { Env } from '../config/env.js';
import { InstanceModule } from '../instance/instance.module.js';
import { INSTANCE_ID } from '../instance/instance-id.provider.js';
import {
  completionLogLevel,
  createLogRedaction,
  createSerializers,
  generateRequestId,
  isLivenessProbe,
  resolveLogLevel,
  type LoggingRequest,
} from './request-logging.js';

/**
 * JSON logging for the api (UL-168, STACK §13): pino writes one object per line to stdout,
 * every request record carries requestId and instanceId, and the client reads its requestId
 * back from the response header. Tests run silent unless API_LOG_LEVEL says otherwise: the
 * logging e2e test sets it to capture real output, every other test stays quiet.
 */
@Module({
  imports: [
    LoggerModule.forRootAsync({
      imports: [InstanceModule],
      inject: [ConfigService, INSTANCE_ID],
      useFactory: (config: ConfigService<Env, true>, instanceId: string) => {
        const serializers = createSerializers(instanceId);
        // pino serializes child bindings when the child is created — at request start, before
        // the auth guard runs. The completion log instead re-serializes the raw request at
        // finish time, the only moment userId can be correct; quietResLogger drops the stale
        // binding copy of req from that line, so the key is not written twice.
        const withCompletionReq = <T extends object>(
          req: LoggingRequest,
          value: T,
        ): T & object => ({
          ...value,
          req,
        });
        return {
          pinoHttp: {
            // On every line, not only inside `req`: lines written outside a request (startup,
            // the socket gateway, Redis errors) must name their replica too. It replaces
            // pino's `hostname`, which is the same value under another name.
            base: { pid: process.pid, instanceId },
            level: resolveLogLevel(
              config.get('API_LOG_LEVEL', { infer: true }),
              config.get('NODE_ENV', { infer: true }),
            ),
            // wrapSerializers: false — the serializers read the raw request: the wrapped input
            // is the std-serialized copy, which has no user the auth guard attached.
            wrapSerializers: false,
            quietResLogger: true,
            genReqId: generateRequestId,
            autoLogging: { ignore: isLivenessProbe },
            customLogLevel: completionLogLevel,
            serializers,
            redact: createLogRedaction(),
            customSuccessObject: (req: LoggingRequest, _res: unknown, value: object) =>
              withCompletionReq(req, value),
            customErrorObject: (req: LoggingRequest, _res: unknown, _err: unknown, value: object) =>
              withCompletionReq(req, value),
          },
        };
      },
    }),
  ],
})
export class LoggingModule {}
