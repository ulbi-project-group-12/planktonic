import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config.js';

// The voice room scenario (UL-740): `pnpm e2e:voice`, in CI the workflow e2e-voice. The stand is
// playwright.config.ts's own; a LiveKit server and the four LIVEKIT_* variables come from outside.
export default defineConfig({
  ...base,
  projects: [
    {
      name: 'chromium-voice',
      testMatch: /voice-room\.voice\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        permissions: ['microphone'],
        launchOptions: {
          args: [
            ...(base.use?.launchOptions?.args ?? []),
            // A made-up microphone instead of a device, and no permission prompt to answer.
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
          ],
        },
      },
    },
  ],
});
