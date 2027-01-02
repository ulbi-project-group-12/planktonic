import { Body, Controller, Headers, Ip, Post } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  RegisterConflictResponseSchema,
  type RegisterRequest,
  RegisterRequestSchema,
  type RegisterResponse,
  RegisterResponseSchema,
  RegistrationRefusedResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { requestLocale } from '../../../core/i18n/request-locale.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import { RegisterService } from './register.service.js';

@Controller('auth')
export class RegisterController {
  constructor(private readonly registerService: RegisterService) {}

  @Post('register')
  @Public()
  @ApiOperation({ summary: 'Register a user', operationId: 'Auth_register' })
  @ApiZodResponse(201, 'User registered', RegisterResponseSchema)
  @ApiZodResponse(400, 'Invalid registration fields', ValidationErrorResponse)
  @ApiZodResponse(
    403,
    'Registration is closed, needs a live invitation, or refuses this email domain',
    RegistrationRefusedResponseSchema,
  )
  @ApiZodResponse(409, 'Email is already in use', RegisterConflictResponseSchema)
  @ApiZodResponse(503, 'The registration settings cannot be read now', HttpErrorResponse)
  register(
    @Body({ schema: RegisterRequestSchema }) body: RegisterRequest,
    @Ip() ip: string,
    @Headers('accept-language') acceptLanguage?: string,
  ): Promise<RegisterResponse> {
    // The account keeps the language it was created in (UL-451); the web sends its interface
    // language as Accept-Language.
    return this.registerService.register(body, requestLocale(acceptLanguage), {
      ip,
      acceptLanguage,
    });
  }
}
