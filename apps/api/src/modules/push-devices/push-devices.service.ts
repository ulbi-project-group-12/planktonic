import { Injectable } from '@nestjs/common';
import type { MobilePlatform, PushDevice, RegisterPushDeviceRequest } from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';
import type { PushPlatform } from '../../generated/prisma/client.js';
import { PushDevicesRepository, type StoredPushDevice } from './push-devices.repository.js';

const TO_STORED: Record<MobilePlatform, PushPlatform> = { ios: 'IOS', android: 'ANDROID' };
const FROM_STORED: Record<PushPlatform, MobilePlatform> = { IOS: 'ios', ANDROID: 'android' };

function toResponse(device: StoredPushDevice): PushDevice {
  return {
    id: device.id,
    platform: FROM_STORED[device.platform],
    appVersion: device.appVersion,
    registeredAt: device.createdAt.toISOString(),
    lastSeenAt: device.lastSeenAt.toISOString(),
  };
}

/**
 * Push tokens of the native apps (UL-496). A device belongs to the session that sent it and is
 * gone once that session ends (the push_devices_drop_on_session_revoke trigger), so sending
 * (UL-497) only ever reaches a phone that is still signed in.
 */
@Injectable()
export class PushDevicesService {
  constructor(private readonly devices: PushDevicesRepository) {}

  async register(
    userId: string,
    sessionId: string,
    body: RegisterPushDeviceRequest,
  ): Promise<PushDevice> {
    const device = await this.devices.register({
      userId,
      sessionId,
      platform: TO_STORED[body.platform],
      token: body.token,
      appVersion: body.appVersion,
      now: new Date(),
    });
    // The session ended between the access check and the write (a sign-out racing the app), or it
    // is not a session of this app (a web session, or the other platform's), or a newer sign-in on
    // this phone holds the token. The app does not repeat a 403 by itself and stays signed in; it
    // registers again on its next launch or return to the front.
    if (!device) {
      throw apiError(403, 'access.forbidden', {
        message:
          'Only the latest signed-in session of this app can register for push notifications',
      });
    }
    return toResponse(device);
  }

  async remove(userId: string, id: string): Promise<void> {
    if (!(await this.devices.deleteOwned(id, userId))) {
      throw apiError(404, 'push_device.not_found');
    }
  }
}
