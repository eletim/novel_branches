import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {syncNotificationEmail,setNotificationSettings} from '../src/notifications.mjs';
const fixture=(file=':memory:')=>{
 const s=new Store(file),a=s.addUser('alice','Alice','alice-password'),b=s.addUser('bob','Bob','bob-password'),m=s.addUser('manager','Manager','manager-password');
 const r=s.createStory(a.id,{title:'Story',chapterTitle:'One',body:'A text'}),two=s.append(b.id,r.branchId,{expectedHeadId:r.chapterId,title:'Two',body:'B text'}),fork=s.fork(b.id,r.chapterId,{title:'Fork',body:'Fork text'});
 s.assignStoryManager(r.storyId,m.id);return {s,a,b,m,r,two,fork};
};
const ids=(s,id)=>s.path(id).map(c=>c.id);
const revision=(s,id)=>s.db.prepare('SELECT path_revision FROM branches WHERE id=?').get(id).path_revision;
const share=chapterId=>({chapterId,mode:'share'});
const copy=(s,chapterId)=>({chapterId,mode:'copy',expectedRevision:s.chapter(chapterId).revision});
const request=(s,branchId,entries,requestId='request_0000000001')=>({expectedPathRevision:revision(s,branchId),requestId,entries});
test('composition changes only selected publication order, preserves orphan URLs and forbids unauthorized/cross-story/empty/duplicate/stale writes',()=>{
 const {s,a,b,m,r,two,fork}=fixture();try{
  const original=s.db.prepare('SELECT * FROM chapters ORDER BY id').all(),other=ids(s,fork.branchId),before=revision(s,r.branchId);
  const input=request(s,r.branchId,[share(two.chapterId),share(r.chapterId)]);
  assert.throws(()=>s.saveBranchComposition(b.id,r.branchId,input),e=>e.status===403);
  s.saveBranchComposition(m.id,r.branchId,input);assert.deepEqual(ids(s,r.branchId),[two.chapterId,r.chapterId]);assert.deepEqual(ids(s,fork.branchId),other);
  assert.deepEqual(s.db.prepare('SELECT * FROM chapters ORDER BY id').all(),original);assert.equal(revision(s,r.branchId),before+1);
  assert.equal(s.chapter(two.chapterId,a.id,r.branchId).reading_next_id,r.chapterId);
  assert.equal(s.chapter(r.chapterId,a.id,r.branchId).reading_previous_id,two.chapterId);
  assert.throws(()=>s.saveBranchComposition(a.id,r.branchId,{...input,requestId:'request_0000000002'}),e=>e.status===409);
  for(const entries of [[],[share(two.chapterId),share(two.chapterId)],[share(fork.chapterId)]])assert.throws(()=>s.saveBranchComposition(a.id,r.branchId,request(s,r.branchId,entries)),e=>e.status===400||e.status===409);
  s.saveBranchComposition(a.id,r.branchId,request(s,r.branchId,[share(r.chapterId)],'request_0000000003'));
  assert.equal(s.chapter(two.chapterId).body,'B text');assert.equal(s.chapter(two.chapterId).children.length,0);
  assert.throws(()=>s.chapter(two.chapterId,a.id,r.branchId),e=>e.status===404);
  assert.throws(()=>s.deleteChapter(a.id,r.chapterId,{expectedRevision:1}),e=>e.status===409);
  assert.deepEqual(ids(s,fork.branchId),other);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{s.close();}
});
test('independent copy preserves source author/provenance, grants editor, copies no likes/comments, emits no notifications, and replay creates no duplicates',()=>{
 const {s,a,b,m,r,two,fork}=fixture();try{
  syncNotificationEmail(s,b.id,'bob@example.test',true);setNotificationSettings(s,b.id,{enabled:true});
  s.like(a.id,fork.chapterId,true);s.addComment(a.id,fork.chapterId,{body:'source comment'});
  const input=request(s,r.branchId,[share(r.chapterId),copy(s,fork.chapterId),share(two.chapterId)]);
  const result=s.saveBranchComposition(m.id,r.branchId,input),newId=result.composition_result.chapterIds[1],chapter=s.chapter(newId,m.id);
  assert.notEqual(newId,fork.chapterId);assert.equal(chapter.body,'Fork text');assert.equal(chapter.author_id,b.id);
  assert.equal(chapter.source_chapter_id,fork.chapterId);assert.equal(chapter.source_revision,1);assert.equal(chapter.source_author_id,b.id);assert.equal(chapter.copied_by,m.id);assert.ok(chapter.copied_at);
  assert.equal(chapter.can_edit,true);assert.equal(chapter.can_manage_editors,false);assert.equal(chapter.likes,0);assert.equal(chapter.comment_count,0);
  assert.deepEqual(chapter.editors.map(e=>e.id),[m.id]);assert.equal(s.chapter(fork.chapterId).editors.length,0);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM notification_outbox').get().n,0);
  s.edit(m.id,newId,{title:'Independent',body:'Changed copy',expectedRevision:1});assert.equal(s.chapter(fork.chapterId).body,'Fork text');
  const count=s.db.prepare('SELECT COUNT(*) n FROM chapters').get().n;
  assert.deepEqual(s.saveBranchComposition(m.id,r.branchId,input).composition_result,result.composition_result);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM chapters').get().n,count);
  assert.throws(()=>s.saveBranchComposition(m.id,r.branchId,{...input,entries:[share(r.chapterId)]}),e=>e.status===409);
  assert.match(s.exportBranch(r.branchId).text,/Changed copy/);assert.doesNotMatch(s.exportBranch(fork.branchId).text,/Changed copy/);
  // The creator copying their own authored chapter need not appear twice as author/editor.
  s.assignStoryManager(r.storyId,b.id);
  const own=s.saveBranchComposition(b.id,fork.branchId,request(s,fork.branchId,[share(r.chapterId),share(fork.chapterId),copy(s,two.chapterId)],'request_0000000002'));
  assert.equal(s.chapter(own.composition_result.chapterIds.at(-1)).editors.length,0);
 }finally{s.close();}
});
test('copy validation rolls back all writes; append and fork use selected publication predecessors and invalidate path CAS',()=>{
 const {s,a,b,m,r,two,fork}=fixture();try{
  s.assignStoryManager(r.storyId,b.id);
  const other=s.createStory(a.id,{title:'Other',chapterTitle:'Other',body:'Other'});
  const snapshot=()=>s.db.prepare('SELECT COUNT(*) n FROM chapters').get().n,n=snapshot();
  assert.throws(()=>s.saveBranchComposition(m.id,r.branchId,request(s,r.branchId,[copy(s,fork.chapterId),copy(s,other.chapterId)])),e=>e.status===404);assert.equal(snapshot(),n);
  assert.throws(()=>s.saveBranchComposition(m.id,r.branchId,request(s,r.branchId,[copy(s,two.chapterId)])),e=>e.status===400);
  const stale=copy(s,fork.chapterId);s.edit(b.id,fork.chapterId,{title:'Edited',body:'Edited',expectedRevision:1});
  assert.throws(()=>s.saveBranchComposition(m.id,r.branchId,request(s,r.branchId,[stale])),e=>e.status===409);
  syncNotificationEmail(s,b.id,'bob@example.test',true);setNotificationSettings(s,b.id,{enabled:true});
  s.saveBranchComposition(m.id,r.branchId,request(s,r.branchId,[share(two.chapterId),share(r.chapterId)]));
  const rev=revision(s,r.branchId);
  const added=s.fork(a.id,r.chapterId,{title:'Fork new order',body:'New',branchId:r.branchId,expectedPathRevision:rev});
  assert.deepEqual(ids(s,added.branchId),[two.chapterId,r.chapterId,added.chapterId]);
  const alt=s.alternate(a.id,r.chapterId,{title:'Alternative',body:'Alternate',branchId:r.branchId,expectedPathRevision:rev});
  assert.deepEqual(ids(s,alt.branchId),[two.chapterId,alt.chapterId]);
  assert.equal(s.db.prepare('SELECT recipient_id FROM notification_outbox WHERE chapter_id=?').get(alt.chapterId).recipient_id,b.id);
  const staleRequest=request(s,r.branchId,[share(r.chapterId)],'request_0000000002');
  const next=s.append(a.id,r.branchId,{title:'Append',body:'Next',expectedHeadId:r.chapterId,expectedPathRevision:rev});
  assert.deepEqual(ids(s,r.branchId),[two.chapterId,r.chapterId,next.chapterId]);
  assert.throws(()=>s.saveBranchComposition(a.id,r.branchId,staleRequest),e=>e.status===409);
  assert.throws(()=>s.fork(a.id,r.chapterId,{title:'Stale',body:'Stale',branchId:r.branchId,expectedPathRevision:rev}),e=>e.status===409);
 }finally{s.close();}
});
test('v9 path migration is additive and repeatable, preserving old columns, paths, likes and comments',()=>{
 const dir=mkdtempSync(join(tmpdir(),'composition-migration-')),file=join(dir,'db');let {s,a,b,r,two,fork}=fixture(file);
 try{
  s.like(a.id,two.chapterId,true);s.addComment(b.id,r.chapterId,{body:'Existing'});
  const paths=[ids(s,r.branchId),ids(s,fork.branchId)],before=s.db.prepare('SELECT id,branch_id,parent_id,title,body,author_id,revision FROM chapters ORDER BY id').all();
  s.db.exec('DROP TABLE composition_requests;DROP TABLE branch_chapters;ALTER TABLE branches DROP COLUMN path_revision;PRAGMA user_version=9');s.close();s=new Store(file);
  assert.deepEqual([ids(s,r.branchId),ids(s,fork.branchId)],paths);assert.deepEqual(s.db.prepare('SELECT id,branch_id,parent_id,title,body,author_id,revision FROM chapters ORDER BY id').all(),before);
  assert.equal(s.chapter(two.chapterId).likes,1);assert.equal(s.chapter(r.chapterId).comment_count,1);
  s.saveBranchComposition(a.id,r.branchId,request(s,r.branchId,[share(two.chapterId)]));s.close();s=new Store(file);
  assert.deepEqual(ids(s,r.branchId),[two.chapterId]);assert.deepEqual(ids(s,fork.branchId),paths[1]);assert.equal(s.chapter(r.chapterId).body,'A text');
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(),[]);assert.equal(s.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test('path revision detects a changed middle with the same head and replay survives reopening',()=>{
 const dir=mkdtempSync(join(tmpdir(),'composition-replay-')),file=join(dir,'db');let {s,a,m,r,two,fork}=fixture(file);
 try{
  const originalRevision=revision(s,r.branchId),input=request(s,r.branchId,[copy(s,fork.chapterId),share(two.chapterId)]);
  const result=s.saveBranchComposition(m.id,r.branchId,input).composition_result,count=s.db.prepare('SELECT COUNT(*) n FROM chapters').get().n;
  assert.throws(()=>s.append(a.id,r.branchId,{title:'Old draft',body:'Stale',expectedHeadId:two.chapterId,expectedPathRevision:originalRevision}),e=>e.status===409);
  s.close();s=new Store(file);
  assert.deepEqual(s.saveBranchComposition(m.id,r.branchId,input).composition_result,result);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM chapters').get().n,count);
  assert.deepEqual(ids(s,r.branchId),result.chapterIds);
 }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test('composition HTTP enforces authentication, manager scope and request replay',async()=>{
 const {createApp}=await import('../src/server.mjs'),{once}=await import('node:events');
 const {s,a,b,m,r,two,fork}=fixture(),server=createApp({store:s,basePath:'/novel'});server.listen(0,'127.0.0.1');await once(server,'listening');
 const base=`http://127.0.0.1:${server.address().port}/novel/api`,input=request(s,r.branchId,[share(r.chapterId),copy(s,fork.chapterId)]);
 const send=(cookie,body=input,extra={})=>fetch(base+'/branches/'+r.branchId+'/composition',{method:'PUT',headers:{'Content-Type':'application/json',...(cookie?{Cookie:'session='+cookie}:{}),...extra},body:JSON.stringify(body)});
 try{
  const manager=s.createSession(m.id).token,bob=s.createSession(b.id).token;
  assert.equal((await send()).status,401);assert.equal((await send(bob)).status,403);
  assert.equal((await send(manager,input,{Origin:'https://wrong.example'})).status,403);
  const first=await send(manager);assert.equal(first.status,200);const result=await first.json();
  assert.deepEqual((await(await send(manager)).json()).composition_result,result.composition_result);
  assert.equal((await send(manager,{...input,requestId:'request_0000000002'})).status,409);
  s.assignStoryManager(r.storyId,m.id,false);assert.equal((await send(manager)).status,403);
 }finally{await new Promise(resolve=>server.close(resolve));s.close();}
});
