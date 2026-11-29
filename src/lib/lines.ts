import { fromPinoLevel, parseSeverity, type Severity } from './levels.js';
import { uuidv7 } from './uuidv7.js';

/** One event as the ingest API takes it (engine EventIn). */
export interface WireEvent {
  id: string;
  type: 'log';
  service: string;
  environment: string;
  ts: string;
  severity?: Severity;
  trace_id?: string;
  span_id?: string;
  attrs?: Record<string, string>;
  resource?: Record<string, string>;
  body: { message: string; fields?: Record<string, unknown> };
}

export interface LineDefaults {
  service: string;
  environment: string;
  /** --level: for lines that don't say their own. */
  severity?: Severity;
  /** --json-lines=false: never parse, every line is text. */
  parseJson?: boolean;
}

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** ZevSight wants lower-case slugs; "Checkout Service" becomes "checkout-service". */
export function slug(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const s = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64);
  return SLUG.test(s) ? s : fallback;
}

const MESSAGE_KEYS = ['msg', 'message'];
const LEVEL_KEYS = ['level', 'severity', 'lvl', 'log.level'];
const TIME_KEYS = ['time', 'ts', 'timestamp', '@timestamp'];
/** pino's own keys go to resource; never attrs. */
const RESOURCE_KEYS: Record<string, string> = { hostname: 'host.name', pid: 'process.pid' };
const SKIP = new Set(['v']);
/** Objects flattened one level into attrs (`req.method`), as the pino transport does. */
const FLATTEN = new Set(['req', 'res']);

/**
 * One line of input to one event. A JSON object (NDJSON from pino, bunyan,
 * winston and most JSON loggers) is mapped like the Node SDK's pino
 * transport: msg/message → message, level (name or pino number) →
 * severity, time/ts/timestamp → ts, trace_id/span_id, flat values → attrs,
 * objects → fields. Anything else is the message as written. Returns null
 * for a blank line.
 */
export function lineToEvent(line: string, d: LineDefaults, now: Date = new Date()): WireEvent | null {
  const text = line.replace(/\r$/, '');
  if (!text.trim()) return null;
  const ev: WireEvent = {
    id: uuidv7(now.getTime()),
    type: 'log',
    service: d.service,
    environment: d.environment,
    ts: now.toISOString(),
    body: { message: text },
  };
  if (d.severity) ev.severity = d.severity;

  const t = text.trimStart();
  if (d.parseJson === false || !t.startsWith('{')) return ev;
  let obj: unknown;
  try {
    obj = JSON.parse(t);
  } catch {
    return ev;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ev;
  return mapObject(obj as Record<string, unknown>, ev, d);
}

function mapObject(obj: Record<string, unknown>, ev: WireEvent, d: LineDefaults): WireEvent {
  const attrs: Record<string, string> = {};
  const fields: Record<string, unknown> = {};
  const resource: Record<string, string> = {};
  let message: string | undefined;

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || SKIP.has(key)) continue;
    if (message === undefined && MESSAGE_KEYS.includes(key)) {
      message = typeof value === 'string' ? value : safeJson(value);
      continue;
    }
    if (LEVEL_KEYS.includes(key) && (typeof value === 'number' || typeof value === 'string')) {
      const sev =
        typeof value === 'number' ? fromPinoLevel(value) : /^\d+$/.test(value) ? fromPinoLevel(Number(value)) : parseSeverity(value);
      if (sev) ev.severity = sev;
      else attrs[key] = String(value);
      continue;
    }
    if (TIME_KEYS.includes(key) && (typeof value === 'number' || typeof value === 'string')) {
      const ts = toIso(value);
      if (ts) {
        ev.ts = ts;
        continue;
      }
    }
    if (RESOURCE_KEYS[key]) {
      resource[RESOURCE_KEYS[key]!] = String(value);
      continue;
    }
    if (key === 'trace_id' || key === 'traceId') {
      const id = hexId(value, 32);
      if (id) ev.trace_id = id;
      else attrs.trace_id = String(value);
      continue;
    }
    if (key === 'span_id' || key === 'spanId') {
      const id = hexId(value, 16);
      if (id) ev.span_id = id;
      else attrs.span_id = String(value);
      continue;
    }
    if (FLATTEN.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined || v === null) continue;
        if (typeof v === 'object') ((fields[key] ??= {}) as Record<string, unknown>)[k] = v;
        else attrs[`${key}.${k}`] = String(v);
      }
      continue;
    }
    if (value === null || typeof value !== 'object') attrs[key] = String(value);
    else fields[key] = value;
  }

  const err = fields.err ?? fields.error;
  if (message === undefined && err && typeof (err as { message?: unknown }).message === 'string') message = (err as { message: string }).message;
  ev.body = { message: message ?? '' };
  if (Object.keys(fields).length) ev.body.fields = fields;
  if (Object.keys(attrs).length) ev.attrs = attrs;
  if (Object.keys(resource).length) ev.resource = resource;
  if (!ev.severity && d.severity) ev.severity = d.severity;
  return ev;
}

function toIso(v: string | number): string | undefined {
  const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function hexId(v: unknown, len: number): string | undefined {
  const s = String(v).toLowerCase();
  return s.length === len && /^[0-9a-f]+$/.test(s) && /[1-9a-f]/.test(s) ? s : undefined;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}
