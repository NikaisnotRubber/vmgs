import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import type { HttpEnv } from './context.ts';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['dist/app.js', 'text/javascript']],
]);

type CachedAsset = { body: Uint8Array<ArrayBuffer>; type: string; etag: string };

/** 靜態前端資源：啟動後快取於記憶體，透過 ETag 支援 304。 */
export function createAssetsApp() {
  const assetCache = new Map<string, CachedAsset>();

  async function loadAsset(pathname: string, file: string, type: string): Promise<CachedAsset> {
    const cached = assetCache.get(pathname);
    if (cached) return cached;
    const body = new Uint8Array(await readFile(new URL('../../web/' + file, import.meta.url)));
    const etag = '"' + createHash('sha256').update(body).digest('base64url').slice(0, 16) + '"';
    const item: CachedAsset = { body, type, etag };
    assetCache.set(pathname, item);
    return item;
  }

  const app = new Hono<HttpEnv>();
  for (const [pathname, [file, type]] of assets) {
    app.get(pathname, async c => {
      const asset = await loadAsset(pathname, file, type);
      c.header('Cache-Control', 'no-cache');
      c.header('ETag', asset.etag);
      if (c.req.header('if-none-match') === asset.etag) return c.body(null, 304);
      c.header('Content-Type', asset.type + '; charset=utf-8');
      return c.body(asset.body);
    });
  }
  return app;
}
