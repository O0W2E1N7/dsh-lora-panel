/**
 * Host half of the read-only LoRA panel.
 *
 * The browser cannot read a local file, so this half serves:
 *
 *   GET /lora-panel/meta    D:\CreativeModels\lora_meta.json (LORA_PANEL_META)
 *   GET /lora-panel/covers  Civitai sample lists for the LoRAs the ledger names
 *   GET /lora-panel/cover   one cached/downloaded sample image
 *
 * Every route re-reads the ledger on each request and returns its entries
 * unchanged: the object key is the LoRA file name, the value is the sidecar
 * metadata. Nothing else is reachable.
 *
 * Samples come from `https://civitai.com/api/v1/model-versions/<versionId>`
 * for the versions the ledger already records (civitai_version_id, or the
 * older version_id). Images are mirrored into LORA_PANEL_CACHE so a panel open
 * costs one round trip per version the first time and nothing afterwards.
 *
 * Every route requires an owner Peer, as every browser carrier route does.
 */
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { Agent, request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'lora-panel';

/** The route carrier. */
export const inject = ['webServer'];

/** The single ledger this plugin reads. Override with LORA_PANEL_META. */
const META_PATH =
  process.env.LORA_PANEL_META || 'D:\\CreativeModels\\lora_meta.json';

/** The exact path the browser addresses as the document-relative `lora-panel/meta`. */
const ROUTE_PATH = '/lora-panel/meta';

/**
 * Civitai sample cache. Override the directory with LORA_PANEL_CACHE; set
 * LORA_PANEL_PROXY (for example `http://127.0.0.1:7897`) when the machine
 * reaches Civitai only through a proxy. Without it every request dials direct.
 */
const COVERS = {
  listRoute: '/lora-panel/covers',
  imageRoute: '/lora-panel/cover',
  dir: process.env.LORA_PANEL_CACHE || join(homedir(), '.lora-panel', 'covers'),
  /** A version's sample list stays usable this long before it is fetched again. */
  metaTtlMs: 7 * 24 * 60 * 60 * 1000,
  /** A failed fetch is remembered briefly so one dead version does not stall every open. */
  errorTtlMs: 60 * 60 * 1000,
  /** Sample images kept per version: enough to judge a style, cheap to load. */
  perVersion: 6,
  /** Widths the image route serves: grid thumbnail and lightbox view. */
  widths: [256, 900],
  /** Civitai marks blocked images 16; their URLs usually answer 404. */
  blockedLevel: 16,
  apiBase: 'https://civitai.com/api/v1/model-versions/',
  requestTimeoutMs: 20000,
  maxImageBytes: 16 * 1024 * 1024,
  maxMetaBytes: 8 * 1024 * 1024,
  maxRedirects: 4,
  /** Parallel Civitai requests per panel load. */
  concurrency: 4,
  proxy: parseProxy(process.env.LORA_PANEL_PROXY || ''),
};

const META_DIR = join(COVERS.dir, 'meta');
const IMG_DIR = join(COVERS.dir, 'img');

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  res.end(body);
}

/** Flatten one filesystem or parse error into a short, displayable detail. */
function describe(error) {
  if (error === null || typeof error !== 'object') return String(error);
  const code = typeof error.code === 'string' ? error.code : '';
  const message = typeof error.message === 'string' ? error.message : '';
  if (code !== '' && message !== '') return code + ': ' + message;
  return code !== '' ? code : message !== '' ? message : String(error);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Answer only for the owner Peer, and only for GET. Returns false when it answered already. */
function admit(req, res, peer) {
  if (peer === undefined || peer.principal.kind !== 'owner') {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return false;
  }
  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.setHeader('allow', 'GET');
    res.end();
    return false;
  }
  return true;
}

/**
 * Keep the file's shape: an object map of file name to metadata object.
 * A value that is not a plain object is counted as skipped instead of being
 * reshaped into something the file does not say.
 */
function normalize(parsed) {
  if (!isPlainObject(parsed)) return null;
  const items = [];
  let skipped = 0;
  for (const file of Object.keys(parsed)) {
    const meta = parsed[file];
    if (!isPlainObject(meta)) {
      skipped += 1;
      continue;
    }
    items.push({ file, meta });
  }
  return { items, skipped };
}

/** Read and normalize the ledger. Returns either `{ ok: true, items, skipped }` or a failure payload. */
async function readLedger() {
  let raw;
  try {
    raw = await readFile(META_PATH, 'utf8');
    // PowerShell 5.1 的 `-Encoding UTF8` 会写 BOM，JSON.parse 见到 \uFEFF 直接失败
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  } catch (error) {
    return { ok: false, error: 'unreadable', path: META_PATH, detail: describe(error) };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: 'parse-failed', path: META_PATH, detail: describe(error) };
  }

  const normalized = normalize(parsed);
  if (normalized === null) {
    return {
      ok: false,
      error: 'shape',
      path: META_PATH,
      detail: 'top-level JSON value is not an object map',
    };
  }

  return { ok: true, items: normalized.items, skipped: normalized.skipped };
}

/* ------------------------------------------------------------------ *
 * Civitai sample images
 * ------------------------------------------------------------------ */

/** `http://host:port` -> `{ host, port }`; anything unusable becomes null. */
function parseProxy(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().toLowerCase() === 'off') return null;
  try {
    const parsed = new URL(value.trim());
    const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host: parsed.hostname, port };
  } catch (error) {
    return null;
  }
}

/** Whether the proxy answered lately; one refusal keeps direct dials for a while. */
const proxyState = { checkedAt: 0, usable: COVERS.proxy !== null };

/** Open a TCP tunnel through the proxy; `null` means "dial directly instead". */
async function tunnel(targetHost, targetPort, timeoutMs) {
  const proxy = COVERS.proxy;
  if (proxy === null) return null;
  if (!proxyState.usable && Date.now() - proxyState.checkedAt < 60000) return null;

  return new Promise((resolve) => {
    const socket = connect({ host: proxy.host, port: proxy.port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      socket.destroy();
      proxyState.checkedAt = Date.now();
      proxyState.usable = false;
      finish(null);
    }, Math.min(timeoutMs, 8000));

    socket.once('error', () => {
      socket.destroy();
      proxyState.checkedAt = Date.now();
      proxyState.usable = false;
      finish(null);
    });

    socket.once('connect', () => {
      const authority = targetHost + ':' + String(targetPort);
      socket.write(
        'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\nProxy-Connection: keep-alive\r\n\r\n',
      );
      let header = '';
      const onData = (chunk) => {
        header += chunk.toString('latin1');
        const end = header.indexOf('\r\n\r\n');
        if (end === -1) {
          if (header.length > 16384) {
            socket.destroy();
            proxyState.checkedAt = Date.now();
            proxyState.usable = false;
            finish(null);
          }
          return;
        }
        socket.removeListener('data', onData);
        socket.removeAllListeners('error');
        const status = Number(header.slice(9, 12));
        if (status !== 200) {
          socket.destroy();
          proxyState.checkedAt = Date.now();
          if (status === 407) proxyState.usable = false;
          finish(null);
          return;
        }
        proxyState.checkedAt = Date.now();
        proxyState.usable = true;
        finish(socket);
      };
      socket.on('data', onData);
    });
  });
}

/** TLS over an existing socket (tunnelled or direct), rejecting on any error. */
function secureSocket(raw, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ socket: raw, servername: host, host, rejectUnauthorized: true });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('tls timeout'));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * One HTTPS GET without following redirects. The socket is dialled by hand so
 * a proxy tunnel and a direct connection share the same request path, and the
 * one-shot agent stops Node from opening a second connection.
 */
async function requestOnce(url, timeoutMs, maxBytes) {
  const target = new URL(url);
  const host = target.hostname;
  const port = target.port === '' ? 443 : Number(target.port);
  const path = target.pathname + target.search;

  const tunnelled = await tunnel(host, port, timeoutMs);
  let raw = tunnelled;
  if (raw === null) {
    raw = await new Promise((resolve, reject) => {
      const socket = connect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('connect timeout'));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  const secure = await secureSocket(raw, host, timeoutMs);
  const agent = new Agent({ keepAlive: false });
  let used = false;
  agent.createConnection = (options, callback) => {
    if (used) {
      const error = new Error('one-shot socket already used');
      if (typeof callback === 'function') {
        callback(error);
        return undefined;
      }
      throw error;
    }
    used = true;
    if (typeof callback === 'function') {
      callback(null, secure);
      return undefined;
    }
    return secure;
  };

  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host,
        port,
        path,
        method: 'GET',
        agent,
        headers: {
          host,
          accept: '*/*',
          'accept-encoding': 'identity',
          'user-agent': 'dsh-lora-panel/1.0',
        },
      },
      (res) => {
        const status = typeof res.statusCode === 'number' ? res.statusCode : 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : null;
        const type = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : '';
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ status, location, type, body: Buffer.alloc(0) });
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy(new Error('response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status, location: null, type, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end();
  });
}

/** GET with a bounded redirect chain (Civitai's width variants redirect to a blob host). */
async function httpGet(url, timeoutMs, maxBytes) {
  let current = url;
  for (let hop = 0; hop <= COVERS.maxRedirects; hop += 1) {
    const response = await requestOnce(current, timeoutMs, maxBytes);
    if (response.status >= 300 && response.status < 400) {
      if (response.location === null) throw new Error('HTTP ' + String(response.status) + ' without location');
      current = new URL(response.location, current).toString();
      continue;
    }
    if (response.status !== 200) throw new Error('HTTP ' + String(response.status));
    return response;
  }
  throw new Error('too many redirects');
}

/** Civitai's original-resolution form -> a width-limited form the route serves. */
function sizedUrl(raw, width) {
  return raw.replace(/\/(?:original=true|width=\d+)\//, '/width=' + String(width) + '/');
}

function metaFile(versionId) {
  return join(META_DIR, String(versionId) + '.json');
}

function imageFile(versionId, index, width) {
  return join(IMG_DIR, String(versionId) + '-' + String(index) + '-w' + String(width) + '.jpg');
}

/** Read one cached sample list; `null` when absent or unusable. */
async function readCoverMeta(versionId) {
  let raw;
  try {
    raw = await readFile(metaFile(versionId), 'utf8');
  } catch (error) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.images)) return null;
  return parsed;
}

/** A cached list is usable while young enough, or when it records a recent failure. */
function coverMetaFresh(meta) {
  if (meta === null) return false;
  const at = Date.parse(typeof meta.fetchedAt === 'string' ? meta.fetchedAt : '');
  if (Number.isNaN(at)) return false;
  const ttl = typeof meta.error === 'string' && meta.error !== '' ? COVERS.errorTtlMs : COVERS.metaTtlMs;
  return Date.now() - at < ttl;
}

/** Write one sample list atomically; a failed write only costs a refetch. */
async function writeCoverMeta(versionId, payload) {
  await mkdir(META_DIR, { recursive: true });
  const target = metaFile(versionId);
  const temporary = target + '.' + String(process.pid) + '.tmp';
  await writeFile(temporary, JSON.stringify(payload), 'utf8');
  await rename(temporary, target);
}

/** In-flight Civitai version fetches, so a burst of requests fetches once. */
const versionInFlight = new Map();

/**
 * Fetch one model version's sample list. Only still images are kept: a video
 * sample has no thumbnail in this panel, and a blocked image usually 404s.
 */
async function fetchCoverMeta(versionId) {
  const running = versionInFlight.get(versionId);
  if (running !== undefined) return running;

  const job = (async () => {
    const response = await httpGet(COVERS.apiBase + String(versionId), COVERS.requestTimeoutMs, COVERS.maxMetaBytes);
    let data;
    try {
      data = JSON.parse(response.body.toString('utf8'));
    } catch (error) {
      throw new Error('response is not JSON');
    }
    if (!isPlainObject(data)) throw new Error('response is not an object');
    const list = Array.isArray(data.images) ? data.images : [];
    const images = [];
    for (const image of list) {
      if (!isPlainObject(image) || typeof image.url !== 'string') continue;
      if (typeof image.type === 'string' && image.type !== 'image') continue;
      const nsfw = typeof image.nsfwLevel === 'number' ? image.nsfwLevel : 0;
      if (nsfw >= COVERS.blockedLevel) continue;
      images.push({
        id: image.id === undefined ? null : String(image.id),
        url: image.url,
        width: typeof image.width === 'number' ? image.width : null,
        height: typeof image.height === 'number' ? image.height : null,
        nsfw,
      });
      if (images.length >= COVERS.perVersion) break;
    }
    return {
      versionId,
      modelId: typeof data.modelId === 'number' ? data.modelId : null,
      name: typeof data.name === 'string' ? data.name : '',
      baseModel: typeof data.baseModel === 'string' ? data.baseModel : '',
      images,
      fetchedAt: new Date().toISOString(),
      error: '',
    };
  })();

  versionInFlight.set(versionId, job);
  try {
    const result = await job;
    try {
      await writeCoverMeta(versionId, result);
    } catch (error) {
      /* A cache miss only costs another fetch. */
    }
    return result;
  } catch (error) {
    const failed = {
      versionId,
      modelId: null,
      name: '',
      baseModel: '',
      images: [],
      fetchedAt: new Date().toISOString(),
      error: describe(error),
    };
    try {
      await writeCoverMeta(versionId, failed);
    } catch (caught) {
      /* The failure is already in the response. */
    }
    return failed;
  } finally {
    versionInFlight.delete(versionId);
  }
}

/** Cached-or-fetched sample list. `allowFetch` false keeps the route offline. */
async function coverMetaFor(versionId, allowFetch) {
  const cached = await readCoverMeta(versionId);
  if (coverMetaFresh(cached)) return cached;
  if (allowFetch !== true) return cached;
  const fetched = await fetchCoverMeta(versionId);
  if (fetched.error !== '' && cached !== null && cached.images.length > 0) return cached;
  return fetched;
}

/** Ledger entries that name a Civitai version, in file order. */
function coverTargets(items) {
  const targets = [];
  for (const item of items) {
    const meta = isPlainObject(item.meta) ? item.meta : {};
    const raw = meta.civitai_version_id ?? meta.version_id;
    const versionId = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(versionId) || versionId <= 0) continue;
    targets.push({
      file: item.file,
      versionId,
      title: typeof meta.civitai_title === 'string' ? meta.civitai_title : '',
    });
  }
  return targets;
}

/** Run at most `limit` jobs at once. */
function createLimiter(limit) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < limit && queue.length > 0) {
      const job = queue.shift();
      active += 1;
      job.task().then(job.resolve, job.reject).finally(() => {
        active -= 1;
        pump();
      });
    }
  };
  return (task) =>
    new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      pump();
    });
}

/** Shape one cached list for the browser: no URLs, only what a grid needs. */
function coverPayload(target, meta) {
  const images = meta !== null && Array.isArray(meta.images) ? meta.images : [];
  return {
    versionId: target.versionId,
    modelId: meta !== null && typeof meta.modelId === 'number' ? meta.modelId : null,
    title: meta !== null && typeof meta.name === 'string' && meta.name !== '' ? meta.name : target.title,
    baseModel: meta !== null && typeof meta.baseModel === 'string' ? meta.baseModel : '',
    metaAt: meta !== null && typeof meta.fetchedAt === 'string' ? meta.fetchedAt : null,
    error: meta !== null && typeof meta.error === 'string' ? meta.error : '',
    images: images.map((image, index) => ({
      i: index,
      width: typeof image.width === 'number' ? image.width : null,
      height: typeof image.height === 'number' ? image.height : null,
      nsfw: typeof image.nsfw === 'number' ? image.nsfw : 0,
    })),
  };
}

/**
 * The covers route. Without `file` it answers from the cache only, so the
 * panel paints immediately and asks for each missing version separately; with
 * `file=<name>` it fetches that one version and answers with its samples.
 */
async function serveCovers(req, res, peer) {
  if (!admit(req, res, peer)) return;

  const ledger = await readLedger();
  if (ledger.ok !== true) {
    sendJson(res, 200, ledger);
    return;
  }

  const query = new URL(req.url || '/', 'http://localhost').searchParams;
  const only = query.get('file');
  const allowFetch = query.get('fetch') === '1';
  const targets = coverTargets(ledger.items).filter((target) => only === null || target.file === only);

  const limiter = createLimiter(COVERS.concurrency);
  const items = {};
  const pending = [];

  await Promise.all(
    targets.map(async (target) => {
      const meta =
        allowFetch === true
          ? await limiter(() => coverMetaFor(target.versionId, true))
          : await coverMetaFor(target.versionId, false);
      if (meta === null) {
        pending.push(target.file);
        return;
      }
      const payload = coverPayload(target, meta);
      if (payload.images.length === 0 && payload.error === '') pending.push(target.file);
      items[target.file] = payload;
    }),
  );

  sendJson(res, 200, {
    ok: true,
    root: COVERS.dir,
    readAt: new Date().toISOString(),
    count: Object.keys(items).length,
    items,
    pending: pending.sort(),
  });
}

/** In-flight image downloads, keyed by cache file, so a grid row downloads once. */
const imageInFlight = new Map();

function sendImage(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'image/jpeg');
  res.setHeader('cache-control', 'private, max-age=604800, immutable');
  res.setHeader('content-length', String(body.length));
  res.end(body);
}

/** Read one cached image, or download it once and hand the bytes back. */
async function coverImage(versionId, index, width, res) {
  const file = imageFile(versionId, index, width);

  try {
    const info = await stat(file);
    if (info.size > 0) {
      sendImage(res, 200, await readFile(file));
      return;
    }
  } catch (error) {
    /* Not cached yet: fall through to the download. */
  }

  const key = String(versionId) + '-' + String(index) + '-w' + String(width);
  let running = imageInFlight.get(key);
  if (running === undefined) {
    running = (async () => {
      const meta = await coverMetaFor(versionId, true);
      if (meta === null || !Array.isArray(meta.images) || meta.images[index] === undefined) {
        throw new Error('no sample at that index');
      }
      const response = await httpGet(
        sizedUrl(meta.images[index].url, width),
        COVERS.requestTimeoutMs,
        COVERS.maxImageBytes,
      );
      if (response.body.length === 0) throw new Error('empty image');
      if (!response.type.startsWith('image/')) throw new Error('not an image: ' + response.type);
      await mkdir(IMG_DIR, { recursive: true });
      const temporary = file + '.' + String(process.pid) + '.tmp';
      await writeFile(temporary, response.body);
      await rename(temporary, file);
      return response.body;
    })();
    imageInFlight.set(key, running);
    running.finally(() => imageInFlight.delete(key)).catch(() => undefined);
  }

  try {
    sendImage(res, 200, await running);
  } catch (error) {
    sendJson(res, 404, { ok: false, error: 'image-unavailable', detail: describe(error) });
  }
}

/** The image route: `?version=&i=&w=` with every part checked against a whitelist. */
async function serveCover(req, res, peer) {
  if (!admit(req, res, peer)) return;

  const query = new URL(req.url || '/', 'http://localhost').searchParams;
  const versionId = Number(query.get('version'));
  const index = Number(query.get('i'));
  const width = Number(query.get('w'));

  if (!Number.isInteger(versionId) || versionId <= 0) {
    sendJson(res, 400, { ok: false, error: 'bad-version' });
    return;
  }
  if (!Number.isInteger(index) || index < 0 || index >= COVERS.perVersion) {
    sendJson(res, 400, { ok: false, error: 'bad-index' });
    return;
  }
  if (!COVERS.widths.includes(width)) {
    sendJson(res, 400, { ok: false, error: 'bad-width', allowed: COVERS.widths });
    return;
  }

  await coverImage(versionId, index, width, res);
}

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!admit(req, res, peer)) return;
          const ledger = await readLedger();
          if (ledger.ok !== true) {
            sendJson(res, 200, ledger);
            return;
          }
          sendJson(res, 200, {
            ok: true,
            path: META_PATH,
            readAt: new Date().toISOString(),
            count: ledger.items.length,
            skipped: ledger.skipped,
            items: ledger.items,
          });
        },
      }),
    'lora-panel: GET ' + ROUTE_PATH,
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: COVERS.listRoute,
        auth: 'required',
        handler: (req, res, peer) => serveCovers(req, res, peer),
      }),
    'lora-panel: GET ' + COVERS.listRoute,
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: COVERS.imageRoute,
        auth: 'required',
        handler: (req, res, peer) => serveCover(req, res, peer),
      }),
    'lora-panel: GET ' + COVERS.imageRoute,
  );
}
