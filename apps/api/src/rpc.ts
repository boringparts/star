// Keep relative `./runtime.ts` import so `dist/rpc.d.ts` never leaks `#/*`
// path aliases into Node-24 downstream consumers (`@boringparts/star`, `@boringparts/star-hub`).
import type { HubApp } from "./runtime.ts";

export type HubApi = HubApp;
