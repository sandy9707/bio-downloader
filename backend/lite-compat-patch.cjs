'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Self-contained functions are serialized into the existing server scope.
function liteExistingUid(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  return typeof value === 'string' && /^[1-9][0-9]{0,255}$/.test(value) ? value : null;
}
function registerLiteEntitlement(app, redis, getRedisKey, apiLimiter, redisHealthCheck) {
  app.get('/api/lite/entitlement', apiLimiter, redisHealthCheck, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const reject = () => res.status(401).json({ error: 'LITE_IDENTITY_REJECTED' });
    const unavailable = () => res.status(503).json({ error: 'LITE_ENTITLEMENT_UNAVAILABLE' });
    const auth = req.headers.authorization;
    const match = typeof auth === 'string' && /^Bearer ([\x21-\x7e]{1,8192})$/i.exec(auth);
    const hint = req.headers['x-lite-account-id'];
    if (!match || typeof hint !== 'string' || !liteExistingUid(hint)) return reject();
    const token = match[1];
    try {
      const tokenRaw = await redis.get(getRedisKey(`token:${token}`));
      if (!tokenRaw) return reject();
      const tokenObj = JSON.parse(tokenRaw);
      if (!tokenObj || tokenObj.token !== token || typeof tokenObj.username !== 'string' || !tokenObj.username) return reject();
      const userRaw = await redis.get(getRedisKey(`user:${tokenObj.username}`));
      if (!userRaw) return reject();
      const userObj = JSON.parse(userRaw);
      // user.token is the existing server's current-token pointer. Never trust the hint as identity.
      if (!userObj || userObj.token !== token || userObj.username !== tokenObj.username) return reject();
      const accountId = liteExistingUid(userObj.uid);
      if (!accountId || hint !== accountId) return reject();
      const raw = await redis.get(getRedisKey(`lite:entitlement:${accountId}`));
      const serverNow = new Date().toISOString();
      if (raw === null || raw === undefined) {
        // Authoritative absence, not trial creation, coupon migration, or Pro entitlement inference.
        return res.json({ accountId, product: 'lite', status: 'expired', expiresAt: null,
          serverNow, revision: 'absent-v1', validForMs: 60000 });
      }
      const record = JSON.parse(raw);
      const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
        Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
      if (!record || Array.isArray(record) || record.product !== 'lite' || record.accountId !== accountId ||
          !['trial', 'active', 'permanent', 'expired'].includes(record.status) ||
          typeof record.revision !== 'string' || !record.revision.trim() || record.revision.length > 256 ||
          !Object.prototype.hasOwnProperty.call(record, 'expiresAt')) return unavailable();
      if (record.status === 'permanent' ? record.expiresAt !== null :
          record.status === 'expired' ? !(record.expiresAt === null || timestamp(record.expiresAt)) : !timestamp(record.expiresAt)) return unavailable();
      const status = ['trial', 'active'].includes(record.status) && Date.parse(record.expiresAt) <= Date.parse(serverNow)
        ? 'expired' : record.status;
      return res.json({ accountId, product: 'lite', status, expiresAt: record.expiresAt,
        serverNow, revision: record.revision, validForMs: 60000 });
    } catch (_) { return unavailable(); }
  });
}
const LOGIN_ANCHOR = "      token: userObj.token,\n      expireAt: tokenObj.expireAt,\n      trafficLimit: (Number(tokenObj.trafficLimit) || 0) + (Number(tokenObj.permanentTrafficLimit) || 0),\n      trafficConsumed: (Number(tokenObj.trafficConsumed) || 0) + (Number(tokenObj.permanentTrafficConsumed) || 0),\n      isAdmin: userObj.role === 'admin'";
const ROUTE_ANCHOR = '// ==========================================\n// 【管理员接口：设置用户无限流量和时间】\n// ==========================================';
function replaceOnce(source, anchor, replacement) {
  const index = source.indexOf(anchor);
  if (index < 0 || source.indexOf(anchor, index + anchor.length) >= 0) throw Error('Expected exactly one patch anchor');
  return source.slice(0, index) + replacement + source.slice(index + anchor.length);
}
function patchSource(source) {
  if (typeof source !== 'string' || source.includes('LITE_COMPAT_PATCH_V1') || source.includes("'/api/lite/entitlement'")) throw Error('Invalid or already patched source');
  // Verify the target is the original login response, not an unrelated similar object.
  const loginStart = source.indexOf("app.post('/api/auth/login', authLimiter, redisHealthCheck, async (req, res) => {");
  const loginEnd = source.indexOf(ROUTE_ANCHOR, loginStart);
  const responseIndex = source.indexOf(LOGIN_ANCHOR);
  if (loginStart < 0 || loginEnd < 0 || responseIndex < loginStart || responseIndex >= loginEnd) throw Error('Login scope anchor mismatch');
  let output = replaceOnce(source, LOGIN_ANCHOR, LOGIN_ANCHOR.replace('      expireAt:',
    '      ...(liteExistingUid(userObj.uid) ? { uid: liteExistingUid(userObj.uid), accountId: liteExistingUid(userObj.uid) } : {}),\n      expireAt:'));
  const overlay = `// LITE_COMPAT_PATCH_V1: read-only Lite compatibility; no production grants.\n${liteExistingUid.toString()}\n${registerLiteEntitlement.toString()}\nregisterLiteEntitlement(app, redis, getRedisKey, apiLimiter, redisHealthCheck);\n\n`;
  output = replaceOnce(output, ROUTE_ANCHOR, overlay + ROUTE_ANCHOR);
  return output;
}
if (require.main === module) {
  const [input, output, ...extra] = process.argv.slice(2);
  if (!input || !output || extra.length) throw Error('Usage: node lite-compat-patch.cjs INPUT OUTPUT (new file only)');
  const sourcePath = fs.realpathSync(input);
  const outputPath = path.resolve(output);
  if (sourcePath === outputPath || fs.existsSync(outputPath)) throw Error('Output must be new and distinct from input');
  const patched = patchSource(fs.readFileSync(sourcePath, 'utf8'));
  // Syntax check only: does not run the original backend, load credentials, or connect Redis.
  new (require('node:vm').Script)(patched, { filename: outputPath });
  fs.writeFileSync(outputPath, patched, { flag: 'wx', mode: 0o600 });
}
module.exports = { patchSource };
