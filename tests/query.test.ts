import { describe, expect, it } from 'vitest';
import type { WorkspaceEntry } from '../src/lib/config.js';
import { buildQuery, eventMessage, levelTerm, resolveProjects, termValue } from '../src/lib/query.js';

const entry = { projects: [{ id: 'prj_shop', name: 'Shop' }, { id: 'prj_blog', name: 'Blog' }] } as WorkspaceEntry;

describe('search expression from flags', () => {
  it('turns --service and --level into terms, keeps the typed query', () => {
    expect(buildQuery({ service: 'api' }, ['"connection reset"'])).toBe('service:api "connection reset"');
    expect(buildQuery({ service: 'auth, api', level: 'warn' }, ['attrs.route:/v1/*'])).toBe('service:auth,api level:>=warn attrs.route:/v1/*');
    expect(buildQuery({ level: 'error,fatal' })).toBe('level:error,fatal');
    expect(buildQuery({ level: 'WARNING' })).toBe('level:>=warn');
    expect(buildQuery({})).toBe('');
  });
  it('quotes odd values and refuses unknown levels', () => {
    expect(termValue('checkout-api')).toBe('checkout-api');
    expect(termValue('a b')).toBe('"a b"');
    expect(termValue('say "hi"')).toBe('"say \\"hi\\""');
    expect(() => levelTerm('loud')).toThrow(/isn't a level/);
  });
});

describe('projects', () => {
  it('defaults to all, maps names to ids, passes ids through', () => {
    expect(resolveProjects(undefined, entry)).toEqual(['all']);
    expect(resolveProjects('shop', entry)).toEqual(['prj_shop']);
    expect(resolveProjects('Shop,prj_other', entry)).toEqual(['prj_shop', 'prj_other']);
    expect(resolveProjects('blog,all', entry)).toEqual(['all']);
    expect(resolveProjects(undefined, { ...entry, defaultProject: 'prj_blog' })).toEqual(['prj_blog']);
  });
  it('says which projects exist when a name is unknown', () => {
    expect(() => resolveProjects('nope', entry)).toThrow(/No project called "nope"/);
  });
});

describe('event text', () => {
  it('shows logs, heartbeats and check results on one line', () => {
    expect(eventMessage({ id: '1', ts: '', body: { message: 'hi' } })).toBe('hi');
    expect(eventMessage({ id: '1', ts: '', type: 'heartbeat', body: { status: 'fail', note: 'exit 7\n\nboom' } })).toBe('heartbeat fail · exit 7 …');
    expect(eventMessage({ id: '1', ts: '', type: 'check_result', body: { check_id: 'chk_1', status: 'down', latency_ms: 31, region: 'eu', error: 'timeout' } })).toBe('check chk_1 down 31 ms eu · timeout');
  });
});
