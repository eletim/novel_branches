import { randomUUID } from 'node:crypto';
import { AppError } from './store.mjs';

export function migrateNotifications(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS notification_preferences(user_id INTEGER PRIMARY KEY REFERENCES users(id),email TEXT,email_verified INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS notification_outbox(id TEXT PRIMARY KEY,chapter_id INTEGER NOT NULL UNIQUE,recipient_id INTEGER NOT NULL REFERENCES users(id),email TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,claim_token TEXT,last_error TEXT,created_at INTEGER NOT NULL,sent_at INTEGER,first_attempt INTEGER,payload TEXT);
    CREATE INDEX IF NOT EXISTS notification_due ON notification_outbox(status,next_attempt);`);
}
const validEmail = value => typeof value === 'string' && value.length <= 254 && /^[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+$/.test(value);
export function notificationSettings(store,userId) {
  if(!store.user(userId))throw new AppError('ユーザーが見つかりません。',404);
  const row=store.db.prepare('SELECT * FROM notification_preferences WHERE user_id=?').get(userId);
  return {enabled:!!row?.enabled,email:row?.email||null,emailVerified:!!row?.email_verified};
}
// Only trusted OIDC claims or the administrator CLI may call this; no address-setting HTTP API.
export function syncNotificationEmail(store,userId,email,verified) {
  if(!store.user(userId))throw new AppError('ユーザーが見つかりません。',404);
  const address=validEmail(email)?email:null,ok=!!address&&verified===true;
  store.db.prepare(`INSERT INTO notification_preferences(user_id,email,email_verified) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,email_verified=excluded.email_verified,
    enabled=CASE WHEN notification_preferences.email=excluded.email AND excluded.email_verified=1 THEN notification_preferences.enabled ELSE 0 END`).run(userId,address,ok?1:0);
  // Address changes and revocation invalidate queued messages, including later re-verification.
  store.db.prepare("UPDATE notification_outbox SET status='cancelled',claim_token=NULL WHERE recipient_id=? AND status IN ('pending','sending') AND (email<>? OR ?=0)").run(userId,address||'',ok?1:0);
  return notificationSettings(store,userId);
}
export function setNotificationSettings(store,userId,input) {
  if(!input||Object.keys(input).length!==1||typeof input.enabled!=='boolean')throw new AppError('通知設定を真偽値で指定してください。');
  return store.transaction(()=>{
    const current=notificationSettings(store,userId);
    if(input.enabled&&!current.emailVerified)throw new AppError('通知には確認済みの登録メールアドレスが必要です。');
    store.db.prepare('INSERT INTO notification_preferences(user_id,enabled) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled').run(userId,input.enabled?1:0);
    if(!input.enabled)store.db.prepare("UPDATE notification_outbox SET status='cancelled',claim_token=NULL WHERE recipient_id=? AND status IN ('pending','sending')").run(userId);
    return notificationSettings(store,userId);
  });
}
// Called inside the chapter write transaction: outbox failures roll back the post.
export function enqueueContinuation(store,chapterId,parentId,authorId) {
  if(!parentId)return;
  const target=store.db.prepare(`SELECT p.user_id,p.email FROM notification_preferences p JOIN chapters c ON c.author_id=p.user_id WHERE c.id=? AND c.author_id<>? AND p.enabled=1 AND p.email_verified=1 AND p.email IS NOT NULL`).get(parentId,authorId);
  if(target)store.db.prepare('INSERT OR IGNORE INTO notification_outbox(id,chapter_id,recipient_id,email,created_at) VALUES(?,?,?,?,?)').run(randomUUID(),chapterId,target.user_id,target.email,Date.now());
}

export class NotificationWorker {
  constructor(store,{send,origin,basePath='',now=()=>Date.now()}) {
    const url=new URL(origin);
    if(!['http:','https:'].includes(url.protocol)||url.origin!==origin)throw Error('Invalid notification origin');
    if(basePath&&!/^(\/[A-Za-z0-9_-]+)+$/.test(basePath))throw Error('Invalid notification base path');
    this.store=store;this.send=send;this.origin=origin;this.basePath=basePath;this.now=now;this.running=false;
  }
  async drain(limit=20) {
    if(this.running)return;
    this.running=true;
    try { for(let i=0;i<limit;i++) {
      const now=this.now(),token=randomUUID();
      const row=this.store.transaction(()=>{
        const db=this.store.db;
        const r=db.prepare("SELECT * FROM notification_outbox WHERE (status='pending' AND next_attempt<=?) OR (status='sending' AND lease_until<=?) ORDER BY created_at,id LIMIT 1").get(now,now);
        if(!r)return null;
        const p=notificationSettings(this.store,r.recipient_id);
        const chapter=db.prepare('SELECT c.title,c.branch_id,b.story_id FROM chapters c JOIN branches b ON b.id=c.branch_id WHERE c.id=?').get(r.chapter_id);
        if(r.attempts>=8) {db.prepare("UPDATE notification_outbox SET status='failed',last_error='attempt_limit',claim_token=NULL WHERE id=?").run(r.id);return {skip:true};}
        if(r.first_attempt!==null && now-r.first_attempt>=23*3600000) {db.prepare("UPDATE notification_outbox SET status='failed',last_error='retry_window_expired',claim_token=NULL WHERE id=?").run(r.id);return {skip:true};}
        if(!p.enabled||!p.emailVerified||p.email!==r.email||!chapter) {
          db.prepare("UPDATE notification_outbox SET status='cancelled',claim_token=NULL WHERE id=?").run(r.id);return {skip:true};
        }
        const payload=r.payload||JSON.stringify({to:r.email,subject:'あなたの話に続話が投稿されました',text:`あなたの話の直後に、新しい続話「${chapter.title}」が投稿されました。\n${this.origin}${this.basePath}/#chapter/${r.chapter_id}?branch=${chapter.branch_id}\n\n通知設定はサイトの「通知設定」画面から変更できます。`});
        db.prepare("UPDATE notification_outbox SET status='sending',attempts=attempts+1,lease_until=?,claim_token=?,first_attempt=COALESCE(first_attempt,?),payload=? WHERE id=?").run(now+60000,token,now,payload,r.id);
        return {...r,payload};
      });
      if(!row)break;if(row.skip)continue;
      try {
        await this.send({idempotencyKey:row.id,...JSON.parse(row.payload)});
        this.store.db.prepare("UPDATE notification_outbox SET status='sent',sent_at=?,claim_token=NULL,last_error=NULL WHERE id=? AND claim_token=?").run(this.now(),row.id,token);
      } catch(error) {
        const attempts=row.attempts+1;
        // Never persist transport errors: upstream messages can include credentials or addresses.
        this.store.db.prepare("UPDATE notification_outbox SET status=?,next_attempt=?,claim_token=NULL,last_error='delivery_failed' WHERE id=? AND claim_token=?").run(attempts>=8||error?.retryable===false?'failed':'pending',this.now()+Math.min(3600000,30000*2**(attempts-1)),row.id,token);
      }
    }} finally {this.running=false;}
  }
}
// Resend's API retains idempotency keys for 24h; worker stops retries after 23h.
export function resendTransport(env=process.env,fetchImpl=fetch) {
  if(!env.RESEND_API_KEY||!validEmail(env.MAIL_FROM))throw Error('RESEND_API_KEY and valid MAIL_FROM are required');
  return async message=>{
    const response=await fetchImpl('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/json',Authorization:`Bearer ${env.RESEND_API_KEY}`,'Idempotency-Key':message.idempotencyKey},body:JSON.stringify({from:env.MAIL_FROM,to:[message.to],subject:message.subject,text:message.text})});
    if(!response.ok) {
      await response.body?.cancel();
      const error=Error('Mail provider failed');error.retryable=response.status===408||response.status===409||response.status===429||response.status>=500;throw error;
    }
    await response.body?.cancel();
  };
}
export function startNotifications(store,env=process.env) {
  if(!env.MAIL_TRANSPORT||env.MAIL_TRANSPORT==='disabled')return ()=>{};
  if(env.MAIL_TRANSPORT!=='resend')throw Error('MAIL_TRANSPORT must be disabled or resend');
  const worker=new NotificationWorker(store,{send:resendTransport(env),origin:env.APP_ORIGIN,basePath:(env.APP_BASE_PATH||'').replace(/\/$/,'')});
  let active=null,stopped=false;
  const tick=()=>{if(stopped||active)return active;active=worker.drain().catch(()=>console.error('Notification queue unavailable')).finally(()=>{active=null;});return active;};
  const timer=setInterval(tick,15000);timer.unref();tick();
  return async ()=>{stopped=true;clearInterval(timer);await active;};
}
