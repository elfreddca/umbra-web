import { createPrivateKey, randomInt, randomUUID, sign } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as pause } from 'node:timers/promises';

const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const scope = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.readonly';
const driveFiles = 'https://www.googleapis.com/drive/v3/files';
const validId = /^[A-Za-z0-9_-]{1,256}$/;
const maxFile = 10 * 1024 * 1024;
const timeout = 8000;
const lockMs = 180000;
const lock = {metadataId: 0x434c4950, metadataKey: 'clip.sync.v1', visibility: 'DOCUMENT'};
const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');

function config(env) {
  try {
    const account = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
    const sheet = env.CLIP_SHEET_ID.trim(), folder = env.CLIP_REPORTS_FOLDER.trim();
    if (!validId.test(sheet) || !validId.test(folder) || account.type !== 'service_account' ||
        !/^[^\s@]+@[^\s@]+$/.test(account.client_email) || typeof account.private_key !== 'string') return null;
    const key = createPrivateKey(account.private_key);
    if (key.asymmetricKeyType === 'rsa') return {sheet, folder, key, issuer: account.client_email};
  } catch { /* Never include service-account input in an error. */ }
  return null;
}

export function googleReady(env = process.env) {
  return !!config(env);
}

async function request(url, options, binary = false) {
  let response;
  try {
    response = await fetch(url, {...options, redirect: 'error', signal: AbortSignal.timeout(timeout)});
  } catch { throw new Error('google-network'); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error('google-http-' + response.status), {status: response.status});
  }
  if (binary) return response;
  try { return await response.json(); } catch { throw new Error('google-response'); }
}

async function authorize({issuer, key}) {
  const iat = Math.floor(Date.now()/1000);
  const claims = encode({iss: issuer, aud: tokenEndpoint, scope, iat, exp: iat + 3600});
  const input = encode({alg:'RS256',typ:'JWT'}) + '.' + claims;
  const signature = sign('RSA-SHA256', Buffer.from(input), key).toString('base64url');
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: input + '.' + signature
  });
  const token = await request(tokenEndpoint, {method:'POST', body});
  if (typeof token?.access_token !== 'string' || !token.access_token.trim()) throw new Error('google-auth');
  return 'Bearer ' + token.access_token;
}

// Native Drive documents, shortcuts, unrelated uploads and oversized files are never downloaded.
async function reportBytes(file, remaining, get) {
  const size = Number(file.size);
  const empty = Buffer.alloc(0);
  const type = file.mimeType || 'application/octet-stream';
  const compatible = type === 'application/octet-stream' ||
    (/\.csv$/i.test(file.name) ? ['text/csv','application/csv','text/plain','application/vnd.ms-excel'].includes(type) :
      type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  if (!/\.(csv|xlsx)$/i.test(file.name) || !compatible || typeof file.id !== 'string' || !validId.test(file.id) ||
      !Number.isSafeInteger(size) || size < 1 || size > Math.min(remaining, maxFile)) return empty;
  try {
    const r = await get(driveFiles + '/' + file.id + '?alt=media&supportsAllDrives=true', true);
    if (Number(r.headers.get('content-length')) > size) {
      await r.body.cancel();
      return empty;
    }
    let total = 0;
    const chunks = [];
    for await (const chunk of r.body) {
      total += chunk.length;
      if (total > size) return empty;
      chunks.push(chunk);
    }
    return total === size ? Buffer.concat(chunks, size) : empty;
  } catch { return empty; } // The caller flags invalid reports for review.
}

export async function googleClient(env = process.env) {
  const cfg = config(env);
  if (!cfg) throw new Error('google-disabled');
  const Authorization = await authorize(cfg);
  const api = 'https://sheets.googleapis.com/v4/spreadsheets/' + cfg.sheet;
  const get = (url, binary = false) => request(url, {headers:{Authorization}}, binary);
  const post = (path, body) => request(api + path, {
    method: 'POST', headers:{Authorization, 'Content-Type':'application/json'}, body: JSON.stringify(body)
  });
  const lease = new AsyncLocalStorage();

  async function read(ranges) {
    if (!ranges.length) return [];
    const params = new URLSearchParams({majorDimension:'ROWS',valueRenderOption:'UNFORMATTED_VALUE'});
    for (const range of ranges) params.append('ranges', range);
    const result = await get(api + '/values:batchGet?' + params);
    if (!Array.isArray(result?.valueRanges) || result.valueRanges.length !== ranges.length) throw new Error('google-range-count');
    return result.valueRanges.map(r => r.values ?? []);
  }

  async function write(data) {
    if (!data.length) return;
    // Do not let a slow job start a write after its lease could have been reclaimed.
    if (Date.now() + timeout >= (lease.getStore() ?? Infinity)) throw new Error('google-lock-expired');
    const updates = data.map(({range,values}) => {
      if (!range?.trim() || !Array.isArray(values) || !values.length ||
          !values.every(row => Array.isArray(row) && row.length &&
            row.every(v => typeof v === 'string' || Number.isFinite(v)))) throw new Error('google-invalid-write');
      return {range, values};
    });
    await post('/values:batchUpdate', {valueInputOption:'RAW',data:updates});
  }

  async function reports() {
    const params = new URLSearchParams({
      q:"'" + cfg.folder + "' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'",
      fields:'nextPageToken,incompleteSearch,files(id,name,mimeType,size)', pageSize:'100',
      orderBy:'modifiedTime desc', supportsAllDrives:'true', includeItemsFromAllDrives:'true'
    });
    const out = [], seen = new Set(), deadline = Date.now() + 45000;
    let remaining = 50 * 1024 * 1024;
    for (;;) {
      const page = await get(driveFiles + '?' + params);
      if (page?.incompleteSearch || !Array.isArray(page?.files)) throw new Error('google-drive-incomplete');
      for (const file of page.files) {
        if (out.length >= 500) throw new Error('google-drive-limit');
        const buffer = Date.now() >= deadline ? Buffer.alloc(0) : await reportBytes(file, remaining, get);
        remaining -= buffer.length;
        out.push({name:file.name,buffer});
      }
      const next = page.nextPageToken;
      if (!next) return out;
      if (seen.has(next) || seen.size >= 9) throw new Error('google-drive-pagination');
      seen.add(next);
      params.set('pageToken', next);
    }
  }

  // Google enforces one ID per spreadsheet. Delete by full ownership tuple, never by ID alone.
  const metadata = change => post(':batchUpdate', {requests:[change]});
  function release(metadataValue) {
    const developerMetadataLookup = {...lock,metadataValue,locationType:'SPREADSHEET'};
    return metadata({deleteDeveloperMetadata:{dataFilter:{developerMetadataLookup}}});
  }
  async function acquire() {
    const deadline = Date.now() + 12000;
    for (let n=0; n<6 && Date.now()<deadline; n++) {
      const now = Date.now();
      const metadataValue = new Date(now).toISOString() + '|' + randomUUID();
      const holder = {metadataValue, expires:now + lockMs};
      try {
        await metadata({createDeveloperMetadata:{developerMetadata:{...lock,metadataValue,location:{spreadsheet:true}}}});
        return holder;
      } catch (e) {
        if (e.status && ![400,409,500,502,503,504].includes(e.status)) throw e;
        // The insert may have succeeded despite a lost response.
        let current;
        try { current = await get(api + '/developerMetadata/' + lock.metadataId); }
        catch (err) {
          if (err.status !== 404) throw err;
          continue;
        }
        if (current?.metadataId !== lock.metadataId || current.metadataKey !== lock.metadataKey ||
            current.visibility !== lock.visibility || current.location?.spreadsheet !== true) throw new Error('google-lock-conflict');
        if (current.metadataValue === metadataValue) return holder;
        const [date, uuid, extra] = String(current.metadataValue).split('|');
        const issued = Date.parse(date);
        if (!Number.isFinite(issued) || new Date(issued).toISOString() !== date || extra !== undefined ||
            !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(uuid)) throw new Error('google-lock-invalid');
        if (Date.now() >= issued + lockMs) await release(current.metadataValue);
        else await pause(Math.min(1500, 180 * 2**n) + randomInt(100));
      }
    }
    throw new Error('google-lock-busy');
  }
  async function locked(fn) {
    const holder = await acquire();
    try { return await lease.run(holder.expires, fn); }
    finally {
      // An exact-match release can safely be repeated after an ambiguous response.
      try { await release(holder.metadataValue); }
      catch { await release(holder.metadataValue); }
    }
  }
  return {read,write,reports,locked};
}
