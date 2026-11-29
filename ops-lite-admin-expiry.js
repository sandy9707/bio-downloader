'use strict';
const DAY = 86400000;
const fail = (code, message) => Object.assign(new Error(message), {code});
module.exports = function mount(app, redis, key, adminAuth) {
  const root = '/api/admin/lite/users';
  function route(handler) {
    return async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store');
        const token = (req.headers.authorization || '').slice(7);
        if (!token || !(await redis.get(key('admin_session:' + token)))) throw fail(401,'请重新登录管理后台');
        res.json(await handler(req));
      }
      catch (err) { const code = Number.isInteger(err.code) ? err.code : 503; res.status(code).json({success:false,error:code === 503 ? '暂时无法读取会员信息' : err.message}); }
    };
  }
  async function identities() {
    let cursor = '0'; const users = new Map();
    do {
      const result = await redis.scan(cursor, 'MATCH', key('user:*'), 'COUNT', 200); cursor = result[0];
      if (!result[1].length) continue;
      for (const raw of await redis.mget(...result[1])) {
        if (!raw) continue;
        const {uid,username,createdAt,email} = JSON.parse(raw);
        const registeredAt = typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) ? new Date(createdAt).toISOString() : null;
        if (/^\d{1,16}$/.test(String(uid)) && typeof username === 'string') {
          if (users.has(String(uid)) && users.get(String(uid)).username !== username) throw fail(409,'共享账号 UID 冲突');
          users.set(String(uid),{uid:String(uid),username,registeredAt,email:typeof email==='string' ? email.trim() || null : null});
        }
      }
    } while (cursor !== '0');
    return users;
  }
  function summarize(identity, raw) {
    if (!raw) return {...identity,state:'none',expiresAt:null};
    const rec=JSON.parse(raw);
    if (rec.product !== 'lite' || rec.accountId !== identity.uid || !['trial','permanent','active','expired'].includes(rec.status) || !(rec.expiresAt === null ? ['permanent','expired'].includes(rec.status) : Number.isFinite(Date.parse(rec.expiresAt)))) throw fail(503,'会员记录异常');
    return {...identity,state:rec.expiresAt && Date.parse(rec.expiresAt)<=Date.now() ? 'expired' : rec.status,expiresAt:rec.expiresAt};
  }
  async function identity(uid) {
    if (!/^\d{1,16}$/.test(uid)) throw fail(400,'UID 有误');
    const user=(await identities()).get(uid); if(!user) throw fail(404,'账号未找到'); return user;
  }
  async function list(req, product) {
    const q = String(req.query.q || '').trim().toLowerCase();
    const page = Number(req.query.page || 1), pageSize = 50;
    if (q.length > 100 || !Number.isSafeInteger(page) || page < 1) throw fail(400, '查询参数有误');
    const all = await identities();
    const accounts = [...all.values()].filter(u => u.uid.includes(q) || u.username.toLowerCase().includes(q) || (u.email || '').toLowerCase().includes(q));
    accounts.sort((a,b) => (b.registeredAt || '').localeCompare(a.registeredAt || '') || b.uid.localeCompare(a.uid,'en',{numeric:true}));
    let rows = accounts;
    if (product === 'lite') {
      rows = [];
      for (let i=0; i<accounts.length; i+=200) {
        const batch = accounts.slice(i,i+200);
        const values = await redis.mget(...batch.map(u=>key('lite:entitlement:'+u.uid)));
        rows.push(...batch.map((u,j)=>summarize(u,values[j])));
      }
      if (req.query.status) rows = rows.filter(u=>u.state===req.query.status);
    }
    const total = rows.length, totalPages = Math.ceil(total/pageSize);
    const users = rows.slice((page-1)*pageSize,page*pageSize);
    let stats;
    if (product==='pro') {
      stats={totalUsers:all.size,activeUsers:0,totalConsumedBytes:0};
      const visible=new Map(users.map(u=>[u.uid,u]));
      const accounts=[...all.values()];
      for(let i=0;i<accounts.length;i+=200){
        const batch=accounts.slice(i,i+200);
        const profiles=(await redis.mget(...batch.map(u=>key('user:'+u.username)))).map(v=>JSON.parse(v)||{});
        const records=await redis.mget(...profiles.map(u=>key('token:'+(u.token||''))));
        batch.forEach((account,j)=>{
          const profile=profiles[j], record=JSON.parse(records[j])||{};
          const consumed=Number(record.trafficConsumed)||0, limit=Number(record.trafficLimit)||0;
          stats.totalConsumedBytes+=consumed;
          if(Date.parse(record.expireAt)>Date.now() && consumed<limit) stats.activeUsers++;
          if(visible.has(account.uid)) Object.assign(visible.get(account.uid),{balance:profile.balance||0,clientVersion:profile.clientVersion||'未知',expireAt:record.expireAt||'未激活',trafficLimit:limit,trafficConsumed:consumed});
        });
      }
    }
    return {success:true,page,pageSize,total,totalPages,users,stats};
  }
  app.get(root,adminAuth,route(req=>list(req,'lite')));
  app.get('/api/admin/users',adminAuth,route(req=>list(req,'pro')));
  app.get('/api/admin/users/:uid/subscription',adminAuth,route(async req=>{
    const user=await identity(req.params.uid);
    const profile=JSON.parse(await redis.get(key('user:'+user.username)));
    if(!profile || !profile.token) throw fail(404,'订阅链接不存在');
    return {success:true,token:profile.token};
  }));
  app.get(root+'/:uid',adminAuth,route(async req=>{
    const u=await identity(req.params.uid);return {success:true,user:summarize(u,await redis.get(key('lite:entitlement:'+u.uid)))};
  }));
  app.post(root+'/:uid/expiry',adminAuth,route(async req=>{
    const {deltaDays,requestId,expectedExpiresAt}=req.body||{};
    if (!Number.isSafeInteger(deltaDays)||deltaDays===0||Math.abs(deltaDays)>36500||typeof requestId!=='string'||!/^[-a-zA-Z0-9_]{8,100}$/.test(requestId)||!(expectedExpiresAt===null||typeof expectedExpiresAt==='string'&&Number.isFinite(Date.parse(expectedExpiresAt)))) throw fail(400,'请输入有效的调整天数并刷新账号');
    const u=await identity(req.params.uid);const ent=key('lite:entitlement:'+u.uid), receipt=key('lite:admin:expiry:'+u.uid+':'+requestId);
    const [raw,prior]=await redis.mget(ent,receipt);const current=summarize(u,raw);
    function replay(saved){const audit=JSON.parse(saved);if(audit.deltaDays!==deltaDays||audit.expectedExpiresAt!==expectedExpiresAt) throw fail(409,'请求编号已用于另一项调整');return {success:true,user:current};}
    if(prior) return replay(prior);
    if(current.state==='permanent') throw fail(409,'永久会员无需调整天数');
    if(current.expiresAt!==expectedExpiresAt) throw fail(409,'到期时间已更新，请刷新后重试');
    const now=Date.now(),end=Date.parse(current.expiresAt)||0;
    if(deltaDays<0 && (end<=now||current.state==='expired')) throw fail(409,'没有可扣减的剩余天数');
    const base=current.state==='expired'?now:Math.max(now,end);
    const expiresAt=new Date(Math.max(now,base+deltaDays*DAY)).toISOString();
    const rec={...(raw?JSON.parse(raw):{}),accountId:u.uid,product:'lite',status:Date.parse(expiresAt)<=now?'expired':'active',expiresAt,revision:'admin-'+requestId};
    const audit=JSON.stringify({uid:u.uid,requestId,deltaDays,expectedExpiresAt,expiresAt,at:new Date(now).toISOString()});
    const result=await redis.eval(`local prior=redis.call('get',KEYS[2]); if prior then return prior end; local old=redis.call('get',KEYS[1]) or ''; if old~=ARGV[1] then return 'conflict' end; redis.call('mset',KEYS[1],ARGV[2],KEYS[2],ARGV[3]);return 'ok'`,2,ent,receipt,raw||'',JSON.stringify(rec),audit);
    if(result==='conflict') throw fail(409,'会员状态已变更，请刷新后重试');
    if(result!=='ok'){replay(result);return {success:true,user:summarize(u,await redis.get(ent))};}
    return {success:true,user:summarize(u,JSON.stringify(rec))};
  }));
};
