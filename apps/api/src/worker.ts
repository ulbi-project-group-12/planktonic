// Worker entry point of @app/api (UL-254, STACK §3): runs the BullMQ processors of WorkerModule in
// a process of its own, next to the api replicas. No HTTP listener, so nothing here is reachable
// from outside. Startup and the SIGTERM shutdown are in worker.bootstrap.ts (UL-255).

// First: the error-reporting SDK is set up before any other module is evaluated (UL-176).
import './instrument.js';
import { runWorker } from './worker.bootstrap.js';
import { WorkerModule } from './worker.module.js';

runWorker(WorkerModule);
