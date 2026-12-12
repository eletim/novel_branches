import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { NotificationWorker,notificationSettings,setNotificationSettings,syncNotificationEmail,enqueueContinuation,resendTransport,startNotifications } from '../src/notifications.mjs';
function fixture(path=':memory:') {
  const store=new Store(path),a=store.addUser('alice','Alice','alice-password'),b=store.addUser('bob','Bob','bob-password');
  syncNotificationEmail(store,a.id,'alice@example.test',true);setNotificationSettings(store,a.id,{enabled:true});
  const root=store.createStory(a.id,{title:'Novel',chapterTitle:'one',body:'text'});
  const fork=()=>store.fork(b.id,root.chapterId,{title:'two',body:'text'});
  const rows=()=>store.db.prepare('SELECT * FROM notification_outbox ORDER BY created_at,id').all();
  return {store,a,b,root,fork,rows};
}
test('append/fork/alternate notify actual predecessor only; self, edit and root do not; enqueue is deduplicated and transactional',()=>{
 const f=fixture();try {
  assert.equal(f.rows().length,0);
  const second=f.store.append(f.b.id,f.root.branchId,{title:'two',body:'text',expectedHeadId:f.root.chapterId});
  f.fork();f.store.alternate(f.b.id,second.chapterId,{title:'alternate two',body:'text'});
  assert.equal(f.rows().length,3);assert.ok(f.rows().every(r=>r.recipient_id===f.a.id));
  f.store.edit(f.b.id,second.chapterId,{title:'edit',body:'edited',expectedRevision:1});
  f.store.fork(f.a.id,f.root.chapterId,{title:'self',body:'text'});
  f.store.alternate(f.b.id,f.root.chapterId,{title:'root alt',body:'text'});
  assert.equal(f.rows().length,3);
  enqueueContinuation(f.store,second.chapterId,f.root.chapterId,f.b.id);assert.equal(f.rows().length,3);
  const old=f.store.db.prepare('SELECT COUNT(*) n FROM chapters').get().n;
  assert.throws(()=>f.store.transaction(()=>{f.store.insertChapter(f.root.branchId,f.root.chapterId,'rollback','body',f.b.id);throw Error('abort');}));
  assert.equal(f.rows().length,3);assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM chapters').get().n,old);
 }finally{f.store.close();}
});
test('verified email and opt in required; disabling/change/revocation cancel pending; settings reject address injection',()=>{
 const f=fixture();try {
  assert.deepEqual(notificationSettings(f.store,f.b.id),{enabled:false,email:null,emailVerified:false});
  assert.throws(()=>setNotificationSettings(f.store,f.b.id,{enabled:true}),e=>e.status===400);
  assert.throws(()=>setNotificationSettings(f.store,f.a.id,{enabled:true,email:'evil@example.test'}),e=>e.status===400);
  f.fork();syncNotificationEmail(f.store,f.a.id,'alice@example.test',true);assert.equal(notificationSettings(f.store,f.a.id).enabled,true);
  syncNotificationEmail(f.store,f.a.id,'changed@example.test',true);assert.equal(notificationSettings(f.store,f.a.id).enabled,false);assert.equal(f.rows()[0].status,'cancelled');
  setNotificationSettings(f.store,f.a.id,{enabled:true});f.fork();setNotificationSettings(f.store,f.a.id,{enabled:false});assert.ok(f.rows().every(r=>r.status==='cancelled'));
  setNotificationSettings(f.store,f.a.id,{enabled:true});f.fork();syncNotificationEmail(f.store,f.a.id,'changed@example.test',false);assert.ok(f.rows().every(r=>r.status==='cancelled'));assert.equal(notificationSettings(f.store,f.a.id).enabled,false);
  assert.ok(!JSON.stringify(f.store.user(f.a.id)).includes('@'));
 }finally{f.store.close();}
});
test('outbox survives reopen, retries with stable payload/key, honours due time, and sends mounted continuation URL',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'notification-')),path=join(dir,'test.db'),f=fixture(path);let store;
 try {
  const posted=f.fork();f.store.close();store=new Store(path);let now=100000,calls=[];
  const worker=new NotificationWorker(store,{origin:'https://novels.example.test',basePath:'/novel',now:()=>now,send:async m=>{calls.push(m);if(calls.length===1)throw Error('secret upstream detail');}});
  await worker.drain();assert.equal(calls.length,1);
  let row=store.db.prepare('SELECT * FROM notification_outbox').get();assert.equal(row.status,'pending');assert.equal(row.last_error,'delivery_failed');
  store.edit(f.b.id,posted.chapterId,{title:'changed',body:'change',expectedRevision:1});
  await worker.drain();assert.equal(calls.length,1);now+=30000;await worker.drain();assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);
  assert.ok(calls[1].text.includes(`https://novels.example.test/novel/#chapter/${posted.chapterId}?branch=${posted.branchId}`));assert.equal(calls[1].to,'alice@example.test');
  await worker.drain();assert.equal(calls.length,2);assert.equal(store.db.prepare('SELECT status FROM notification_outbox').get().status,'sent');
 }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
});
test('deleted chapters skip; abandoned lease recovers; expired idempotency window and maximum attempts fail closed',async()=>{
 const f=fixture();try {
  const deleted=f.fork();f.store.deleteChapter(f.b.id,deleted.chapterId,{expectedRevision:1});let count=0,now=1000;
  const worker=new NotificationWorker(f.store,{origin:'https://novels.example.test',now:()=>now,send:async()=>{count++;}});
  await worker.drain();assert.equal(count,0);assert.equal(f.rows()[0].status,'cancelled');
  f.fork();f.store.db.prepare("UPDATE notification_outbox SET status='sending',lease_until=2000,first_attempt=1000 WHERE status='pending'").run();await worker.drain();assert.equal(count,0);now=2001;await worker.drain();assert.equal(count,1);
  f.fork();f.store.db.prepare("UPDATE notification_outbox SET first_attempt=0 WHERE status='pending'").run();now=23*3600000;await worker.drain();assert.equal(count,1);assert.ok(f.rows().some(r=>r.last_error==='retry_window_expired'));
  f.fork();f.store.db.prepare("UPDATE notification_outbox SET attempts=7 WHERE status='pending'").run();worker.send=async()=>{throw Error('offline');};await worker.drain();assert.ok(f.rows().some(r=>r.attempts===8&&r.status==='failed'));
 }finally{f.store.close();}
});
test('concurrent workers claim once; changes during send cannot overwrite cancellation',async()=>{
 const f=fixture();try {
  f.fork();let finish,called=0;const send=async()=>{called++;await new Promise(r=>{finish=r;});};
  const a=new NotificationWorker(f.store,{origin:'https://novels.example.test',send}),b=new NotificationWorker(f.store,{origin:'https://novels.example.test',send});
  const pending=a.drain();await b.drain();assert.equal(called,1);setNotificationSettings(f.store,f.a.id,{enabled:false});finish();await pending;assert.equal(f.rows()[0].status,'cancelled');
 }finally{f.store.close();}
});
test('Resend adapter posts fixed HTTPS endpoint with stable idempotency key and classifies failures without real delivery',async()=>{
 const env={RESEND_API_KEY:'test-key',MAIL_FROM:'sender@example.test'};let request;
 const message={idempotencyKey:'event-1',to:'test@example.test',subject:'subject',text:'body'};
 const send=resendTransport(env,async(url,options)=>{request={url,options};return new Response('{"id":"test"}',{status:200});});
 await send(message);assert.equal(request.url,'https://api.resend.com/emails');assert.equal(request.options.headers['Idempotency-Key'],'event-1');assert.deepEqual(JSON.parse(request.options.body),{from:env.MAIL_FROM,to:[message.to],subject:'subject',text:'body'});assert.equal(request.options.redirect,'error');
 for(const status of [400,401,403,422,408,409,429,500,503])await assert.rejects(resendTransport(env,async()=>new Response('',{status}))(message),e=>e.retryable===(status>=500||[408,409,429].includes(status)));
 await assert.rejects(resendTransport(env,async()=>{throw new DOMException('timeout','TimeoutError');})(message));
 assert.throws(()=>resendTransport({...env,MAIL_FROM:'bad\r\nheader'}));
 const f=fixture();try{f.fork();await startNotifications(f.store,{})();assert.equal(f.rows()[0].status,'pending');}finally{f.store.close();}
});

test('a continuation to B after A notifies only B, including a fork from B',()=>{
 const f=fixture();try {
  const c=f.store.addUser('carol','Carol','carol-password');syncNotificationEmail(f.store,f.b.id,'bob@example.test',true);setNotificationSettings(f.store,f.b.id,{enabled:true});
  const second=f.store.append(f.b.id,f.root.branchId,{title:'B',body:'text',expectedHeadId:f.root.chapterId});
  const third=f.store.append(c.id,f.root.branchId,{title:'C',body:'text',expectedHeadId:second.chapterId});
  const fork=f.store.fork(c.id,second.chapterId,{title:'C fork',body:'text'});
  assert.equal(f.rows().find(r=>r.chapter_id===second.chapterId).recipient_id,f.a.id);
  assert.equal(f.rows().find(r=>r.chapter_id===third.chapterId).recipient_id,f.b.id);
  assert.equal(f.rows().find(r=>r.chapter_id===fork.chapterId).recipient_id,f.b.id);
 }finally{f.store.close();}
});
