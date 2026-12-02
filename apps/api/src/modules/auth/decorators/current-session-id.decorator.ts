import { createParamDecorator, UnauthorizedException } from '@nestjs/common';
import type { AuthRequest } from '../auth.request.js';

export const CurrentSessionId = createParamDecorator<undefined, string>((_data, context) => {
  const { sessionId } = context.switchToHttp().getRequest<AuthRequest>();
  if (!sessionId) {
    throw new UnauthorizedException();
  }
  return sessionId;
});
