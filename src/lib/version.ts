import { createRequire } from 'node:module';

/** From package.json, so a release bump is the only place it changes. */
export const VERSION = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;
