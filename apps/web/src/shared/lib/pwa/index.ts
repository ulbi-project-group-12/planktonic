// The installed-app helpers (UL-360): display mode, platform and the service worker.
export { isAppleMobile, isStandaloneDisplay } from './display-mode';
export {
  activeAppServiceWorker,
  dropBrowserPushSubscription,
  registerServiceWorker,
  SERVICE_WORKER_URL,
} from './service-worker';
