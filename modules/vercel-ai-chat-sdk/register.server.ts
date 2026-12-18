/**
 * Boot-time server hook: contributes this module's socket routes.
 *
 * RPC methods need no registration (the loader finds `server/*.server.ts`); a
 * socket route does, because a route is a long-lived handler rather than a
 * request/response method. See src/TRANSPORT.md and server/node/README.md.
 */
import { transcribeLive, transcribeLivePolicy } from './server/realtime-transcription';

export function register(serverApi: any): void {
    // A core without the transport family has no socket routes; the live
    // preview is then unavailable and dictation is unaffected.
    if (typeof serverApi?.registerSocketRoute !== 'function') return;
    serverApi.registerSocketRoute('transcribe-live', (ctx: any, channel: any) => transcribeLive(ctx, channel), transcribeLivePolicy);
}
