// Live static entry: patch window.fetch before public/app.js starts.
import { createLiveFetch } from "./browser-session.ts";

const originalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = createLiveFetch(originalFetch) as typeof fetch;
(globalThis as any).__LIPAT_LIVE__ = true;
