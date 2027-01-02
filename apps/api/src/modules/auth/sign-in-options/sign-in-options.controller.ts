import { Controller, Get, Header } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type SignInOptionsResponse,
  SignInOptionsResponseSchema,
} from '@app/contracts';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import { RegistrationPolicy } from '../registration-policy.js';

@Controller('auth/sign-in-options')
export class SignInOptionsController {
  constructor(private readonly registration: RegistrationPolicy) {}

  @Get()
  @Public()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'What the sign-in and registration screens may offer',
    description:
      'The registration mode, for the screens only: the server checks every registration itself. More fields come later; ignore an unknown one.',
    operationId: 'Auth_signInOptions',
  })
  @ApiZodResponse(200, 'The options', SignInOptionsResponseSchema)
  @ApiZodResponse(503, 'The settings cannot be read now', HttpErrorResponse)
  options(): SignInOptionsResponse {
    return { registration: this.registration.mode() };
  }
}
