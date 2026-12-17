import { Module } from '@nestjs/common';
import { PushDevicesController } from './push-devices.controller.js';
import { PushDevicesRepository } from './push-devices.repository.js';
import { PushDevicesService } from './push-devices.service.js';

/** Push tokens of the native apps (UL-496): `POST` and `DELETE /api/me/push-devices`. */
@Module({
  controllers: [PushDevicesController],
  providers: [PushDevicesService, PushDevicesRepository],
})
export class PushDevicesModule {}
