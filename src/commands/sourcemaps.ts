import { stat } from 'node:fs/promises';
import { CliError, ctx, currentLogin } from '../lib/context.js';
import { c, printJson, warn } from '../lib/output.js';
import { ingestEndpoint } from '../lib/sender.js';
import { deleteMaps, findMaps, releaseFromEnv, uploadMaps } from '../lib/sourcemaps.js';

export interface SourcemapsUploadOptions {
  release?: string;
  dist?: string;
  urlPrefix?: string;
  delete?: boolean;
  endpoint?: string;
  region?: string;
}

function savedIngestHost(): string | undefined {
  try {
    return currentLogin().entry?.ingestHost;
  } catch {
    return undefined;
  }
}

/**
 * `zevsight sourcemaps upload <dir>`: every .map under dir to ZevSight for
 * one release, so errors from that build show the original source. With
 * --delete the maps are removed afterwards and never deployed.
 */
export async function sourcemapsUploadCommand(dir: string, o: SourcemapsUploadOptions): Promise<void> {
  const key = process.env.ZEVSIGHT_INGEST_KEY?.trim();
  if (!key) {
    throw new CliError('Set ZEVSIGHT_INGEST_KEY to an ingest token (zsi_…).', 'A secret of your CI, never a client key (zsc_…): those ship inside the page.', 4);
  }
  if (!key.startsWith('zsi_')) throw new CliError('ZEVSIGHT_INGEST_KEY must be an ingest token (zsi_…).', undefined, 4);
  const release = o.release?.trim() || releaseFromEnv();
  if (!release) {
    throw new CliError('Which release are these maps for?', 'Pass --release with the value your app sends (e.g. the commit), or set ZEVSIGHT_RELEASE.', 2);
  }
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new CliError(`${dir} isn't a folder.`, 'Point it at your build output, e.g. dist.', 2);

  const maps = await findMaps(dir, o.urlPrefix);
  if (!maps.length) {
    throw new CliError(`No .map files in ${dir}.`, 'Build with source maps on (Vite: build.sourcemap = "hidden").', 3);
  }
  const endpoint = ingestEndpoint(o.endpoint, o.region, savedIngestHost());
  if (!ctx.json) console.error(c.dim(`Uploading ${maps.length} source map${maps.length === 1 ? '' : 's'} for release ${release}…`));
  const results = await uploadMaps(maps, { endpoint, key, release, dist: o.dist?.trim() || undefined }, (r) => {
    if (ctx.json) return;
    if (r.ok) console.error(`  ${c.green('✓')} ${r.file}`);
    else console.error(`  ${c.red('✗')} ${r.file} ${c.dim(r.error ?? '')}`);
  });
  const failed = results.filter((r) => !r.ok);
  const uploaded = results.filter((r) => r.ok);
  if (o.delete) await deleteMaps(maps);

  if (ctx.json) {
    printJson({ release, dist: o.dist ?? null, endpoint, uploaded: uploaded.length, failed: failed.length, deleted: !!o.delete, files: results });
  } else {
    if (!failed.length) console.error(`${c.green('✓')} Uploaded ${uploaded.length} map${uploaded.length === 1 ? '' : 's'} for ${release}${o.delete ? c.dim(' (deleted from the build)') : ''}`);
    else console.error(`${c.red('✗')} ${uploaded.length} of ${maps.length} uploaded; ${failed.length} failed.`);
    if (uploaded.length && uploaded.every((r) => r.sourcesContent === false)) {
      warn('These maps carry no source (sourcesContent), so issues show file and line but not the code around it.');
    }
  }
  const fatal = failed.find((r) => r.fatal);
  if (fatal) throw new CliError(fatal.error ?? 'The ingest token was refused.', 'Check ZEVSIGHT_INGEST_KEY.', 4);
  if (failed.length) process.exitCode = 1;
}
