import express from 'express'
import pg from 'pg'
import { randomInt, timingSafeEqual, createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const products = { qa: 'QA助手', mini: '迷你传奇', pohuaishen: '破坏神' }
const validProduct = p => typeof p === 'string' && Object.hasOwn(products, p)
const versions = ['assistant', 'violence']
const now = () => Math.floor(Date.now() / 1000)
const digest = s => createHash('sha256').update(s).digest()

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS licenses (
 code varchar(32) PRIMARY KEY, machine_id varchar(64), duration_days integer NOT NULL DEFAULT 30,
 bind_time bigint, expire_time bigint, last_verify_time bigint, is_banned integer DEFAULT 0,
 remark varchar(255), created_time bigint NOT NULL
);
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS module varchar(20) DEFAULT 'assistant',
 ADD COLUMN IF NOT EXISTS duration_hours integer DEFAULT 0,
 ADD COLUMN IF NOT EXISTS first_bind_time bigint DEFAULT 0,
 ADD COLUMN IF NOT EXISTS product varchar(32), ADD COLUMN IF NOT EXISTS classified boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS unauthorized_logs(id serial PRIMARY KEY,machine_id varchar(64),code varchar(32),reason varchar(64),attempt_time bigint NOT NULL);
ALTER TABLE unauthorized_logs ADD COLUMN IF NOT EXISTS module varchar(20) DEFAULT 'assistant', ADD COLUMN IF NOT EXISTS product varchar(32);
WITH old AS (SELECT code,lower(regexp_replace(remark,'[[:space:]]','','g')) AS r FROM licenses WHERE NOT classified AND product IS NULL)
UPDATE licenses l SET classified=true, product=CASE
 WHEN r ~ '^qa(助手|卡密|脱机|后面要换的)?$' THEN 'qa'
 WHEN r IN ('迷你','迷你传奇') THEN 'mini'
 WHEN r='观星' THEN 'pohuaishen'
 WHEN r ~ '^破坏神(助手永久|助手|暴力|脱机|后门要换)?$' THEN 'pohuaishen'
 WHEN r ~ '^新游戏(暴力|测试|脱机|后面要换的|后续需要更换)?$' THEN 'qa'
 ELSE NULL END FROM old WHERE l.code=old.code;
UPDATE licenses SET classified=true, product=CASE product WHEN 'guanxing' THEN 'pohuaishen' WHEN 'newgame' THEN 'qa' ELSE NULL END WHERE product IN ('guanxing','newgame','dps');
CREATE INDEX IF NOT EXISTS deskrawl_product_created ON licenses(product, module, created_time);
CREATE INDEX IF NOT EXISTS deskrawl_attempt ON unauthorized_logs(attempt_time);
`

function generateLicenseCode() {
 const part = () => Array.from({ length: 4 }, () => '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'[randomInt(32)]).join('')
 return `GEN-${part()}-${part()}-${part()}`
}

export async function cleanup(db, product = '') {
 const r = await db.query(
  "DELETE FROM licenses WHERE machine_id IS NOT NULL AND duration_days<99999 AND expire_time>0 AND expire_time<$1 AND ($2='' OR coalesce(product,'empty')=$2)",
  [now() - 2592000, product]
 )
 if (!product) await db.query('DELETE FROM unauthorized_logs WHERE attempt_time<$1', [now() - 604800])
 return r.rowCount
}

export function createApp(db, password) {
 if (!password?.trim()) throw Error('请设置 ADMIN_PASSWORD')
 const app = express()
 const admin = express.Router()
 const query = (sql, args) => db.query(sql, args)
 const fail = (res, message, status = 400) => res.status(status).json({ status: 'error', message })
 const ok = (res, data = {}) => res.json({ status: 'success', ...data })

 app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next() }, express.json({ limit: '128kb' }))
 app.get('/', (req, res) => res.send('Deskrawl License Server OK'))
 app.get('/health', async (req, res) => { await query('SELECT 1'); res.json({ status: 'ok', db: 'connected' }) })
 app.get('/master-control-serein-8899', (req, res) => res.sendFile(fileURLToPath(new URL('./admin.html', import.meta.url))))
 app.post(['/api/license/bind', '/api/license/verify'], (req, res) => fail(res, '请更新客户端，使用对应软件接口', 410))

 app.post(['/api/license/:product/bind', '/api/license/:product/verify'], async (req, res) => {
  const { product } = req.params
  const { module = 'assistant', code, machineId } = req.body || {}
  const split = product === 'pohuaishen'
  const bind = req.path.toLowerCase().replace(/\/$/, '').endsWith('/bind')
  const t = now()
  const machine = typeof machineId === 'string' ? machineId.replace(/[^a-zA-Z0-9_-]/g, '').toUpperCase() : ''
  const key = typeof code === 'string' ? code.trim().toUpperCase() : ''
  if (!validProduct(product) || !versions.includes(module) || !/^[A-Z0-9_-]{8,64}$/.test(machine)) return fail(res, '软件、版本或机器码无效')
  if ((bind || key) && !/^GEN(-[A-Z0-9]{4}){3}$/.test(key)) return fail(res, '卡密格式错误')
  if (code != null && typeof code !== 'string') return fail(res, '卡密格式错误')

  const selector = key ? '$1' : `(SELECT code FROM licenses WHERE machine_id=$5 AND product=$2 AND ($2::varchar<>'pohuaishen' OR module=$3)
   AND coalesce(is_banned,0)=0 AND (duration_days>=99999 OR expire_time>$4::bigint)
   ORDER BY duration_days>=99999 DESC,expire_time DESC NULLS LAST,code LIMIT 1)`
  const expiry = `CASE WHEN duration_days>=99999 THEN 4102444800
   WHEN expire_time>0 THEN expire_time ELSE COALESCE(NULLIF(first_bind_time,0),NULLIF(bind_time,0),$4::bigint)+duration_days::bigint*86400+coalesce(duration_hours,0)::bigint*3600 END`
  const set = bind ? `,machine_id=$5,bind_time=coalesce(nullif(bind_time,0),$4),first_bind_time=coalesce(nullif(first_bind_time,0),nullif(bind_time,0),$4),expire_time=${expiry}` : ''
  const condition = bind ? `(machine_id IS NULL OR machine_id=$5) AND (${expiry})>$4` : `machine_id=$5 AND (duration_days>=99999 OR expire_time>$4)`
  const { rows: [lic] } = await query(`UPDATE licenses SET last_verify_time=$4::bigint ${set}
    WHERE $1::text IS NOT NULL AND code=${selector} AND product=$2 AND ($2::varchar<>'pohuaishen' OR module=$3) AND coalesce(is_banned,0)=0 AND ${condition} RETURNING duration_days,expire_time`, [key, product, module, t, machine])
  if (!lic) {
   await query('INSERT INTO unauthorized_logs(machine_id,code,reason,module,product,attempt_time) VALUES($1,$2,$3,$4,$5,$6)', [machine, key ? '***' + key.slice(-4) : '', bind ? '绑定失败' : '验证失败', module, product, t])
   return fail(res, '授权不匹配、未绑定、已冻结或过期', 403)
  }
  const permanent = lic.duration_days >= 99999
  const expireTime = permanent ? 4102444800 : Number(lic.expire_time)
  const daysLeft = permanent ? 99999 : Math.ceil((expireTime - t) / 86400)
  ok(res, { product, module: split || req.body?.module ? module : undefined, code: key || undefined, expireTime, daysLeft, permanent, message: permanent ? '永久有效' : `剩余 ${daysLeft} 天` })
 })

 app.use('/api/master-serein-8899', admin)
 admin.use((req, res, next) => timingSafeEqual(digest(req.get('Authorization') || ''), digest('Bearer ' + password)) ? next() : fail(res, '管理员认证失败', 401))

 admin.get('/list', async (req, res) => {
  const { product = '', module = '', search = '', page = '1' } = req.query
  const offset = (Number(page) - 1) * 200
  if (!Number.isSafeInteger(offset) || offset < 0) return fail(res, '页码错误')
  const { rows } = await query(`SELECT *,count(*) OVER() AS matches FROM licenses WHERE ($1='' OR coalesce(product,'empty')=$1) AND ($2='' OR (product='pohuaishen' AND module=$2)) AND concat_ws(' ',code,remark,machine_id) ILIKE $3 ORDER BY created_time DESC,code LIMIT 200 OFFSET $4`, [product, module, '%' + search + '%', offset])
  ok(res, { products, data: rows, total: Number(rows[0]?.matches || 0) })
 })

 admin.get('/online', async (req, res) => {
  const t = now(), p = req.query.product || ''
  const scope = "($1='' OR coalesce(product,'empty')=$1)"
  const stats = await query(`SELECT CASE WHEN product='pohuaishen' THEN module END AS version,count(*) total,count(*) FILTER(WHERE last_verify_time>=$2) recent FROM licenses WHERE ${scope} GROUP BY 1`, [p, t - 3600])
  const online = await query(`SELECT product,module,code,machine_id,remark,last_verify_time FROM licenses WHERE ${scope} AND last_verify_time>=$2 AND machine_id IS NOT NULL AND coalesce(is_banned,0)=0 AND (duration_days>=99999 OR expire_time>$3) ORDER BY last_verify_time DESC`, [p, t - 600, t])
  const logs = await query(`SELECT product,module,machine_id,code,reason,attempt_time FROM unauthorized_logs WHERE ${scope} AND attempt_time>=$2 ORDER BY attempt_time DESC LIMIT 50`, [p, t - 3600])
  const result = { online_count: online.rows.length, online_list: online.rows, unauthorized_list: logs.rows, total: 0, recent_count: 0 }
  for (const m of versions) {
   result['online_' + m] = online.rows.filter(x => x.product === 'pohuaishen' && x.module === m).length
   result['total_' + m] = Number(stats.rows.find(x => x.version === m)?.total || 0)
  }
  for (const x of stats.rows) { result.total += Number(x.total); result.recent_count += Number(x.recent) }
  ok(res, result)
 })

 admin.post('/generate', async (req, res) => {
  const { product, module: requested, count, duration, remark = '' } = req.body || {}, n = Number(count), d = String(duration)
  const module = product === 'pohuaishen' ? (requested ?? 'assistant') : 'standard'
  if (!validProduct(product) || (product === 'pohuaishen' && !versions.includes(module)) || !Number.isInteger(n) || n < 1 || n > 100 || !['1', '7', '30', '90', '365', '99999', 'h1', 'h6', 'h24'].includes(d) || typeof remark !== 'string' || remark.length > 255) return fail(res, '请选择软件并检查参数')
  const generated = Array.from({ length: n }, generateLicenseCode), trial = d.startsWith('h')
  await query('INSERT INTO licenses(code,product,module,duration_days,duration_hours,remark,created_time,classified) SELECT unnest($1::text[]),$2,$3,$4,$5,$6,$7,true', [generated, product, module, trial ? 0 : Number(d), trial ? Number(d.slice(1)) : 0, remark.trim(), now()])
  ok(res, { generated })
 })

 admin.post('/cleanup', async (req, res) => ok(res, { affected: await cleanup(db, req.body?.product) }))
 admin.post('/:action', async (req, res) => {
  const { code, codes = [code], product, banned, days } = req.body || {}, action = req.params.action
  if (!Array.isArray(codes) || !codes.length || codes.length > 1000 || !codes.every(c => typeof c === 'string' && c)) return fail(res, '请选择卡密')
  const args = [codes], where = ' WHERE code=ANY($1::text[])'
  let sql
  if (action === 'classify' && validProduct(product)) {
   sql = `UPDATE licenses SET product=$2::varchar,module=CASE WHEN $2::varchar='pohuaishen' THEN CASE WHEN product=$2 THEN module ELSE 'assistant' END ELSE 'standard' END,classified=true,last_verify_time=NULL` + where
   args.push(product)
  }
  else if (action === 'ban' && [0, 1].includes(banned)) { sql = 'UPDATE licenses SET is_banned=$2,last_verify_time=NULL' + where; args.push(banned) }
  else if (['unbind', 'batch-unbind'].includes(action)) sql = 'UPDATE licenses SET machine_id=NULL,bind_time=NULL,last_verify_time=NULL' + where
  else if (['delete', 'batch-delete'].includes(action)) sql = 'DELETE FROM licenses' + where
  else if (action === 'extend' && Number.isInteger(days) && days !== 0 && Math.abs(days) <= 36500) {
   sql = 'UPDATE licenses SET expire_time=expire_time+$2::bigint' + where + ' AND duration_days<99999 AND expire_time>0 AND expire_time+$2>0'
   args.push(days * 86400)
  } else return fail(res, '操作或参数无效')
  ok(res, { affected: (await query(sql, args)).rowCount })
 })

 app.use((err, req, res, next) => { console.error(err.code || err.name); fail(res, '请求处理失败', err.status || 500) })
 return app
}

async function main() {
 const { DATABASE_URL, ADMIN_PASSWORD, PORT = 3000 } = process.env
 if (!DATABASE_URL) throw Error('请设置 DATABASE_URL')
 const db = new pg.Pool({ connectionString: DATABASE_URL, max: 5, connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000 })
 const app = createApp(db, ADMIN_PASSWORD)
 const client = await db.connect()
 try {
  await client.query('BEGIN')
  await client.query(SCHEMA)
  console.table((await client.query('SELECT product,module,count(*) FROM licenses GROUP BY product,module')).rows)
  await client.query(process.argv.includes('--preview') ? 'ROLLBACK' : 'COMMIT')
 } finally { client.release() }
 if (process.argv.includes('--preview')) await db.end()
 else {
  app.listen(Number(PORT), '0.0.0.0', () => console.log('Deskrawl 已启动，端口 ' + PORT))
  setInterval(() => cleanup(db).catch(e => console.error('清理失败', e.code)), 3600000)
 }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
 await main()
}
