import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../src/store.mjs';
import { createApp } from '../src/server.mjs';
import { editorSettings,updateEditors,editorCandidates,addCopyEditor } from '../src/chapter-editors.mjs';
import { syncNotificationEmail,setNotificationSettings } from '../src/notifications.mjs';
function fixture(){
 const store=new Store(':memory:'),author=store.addUser('author','作者','author-password'),editor=store.addUser('editor','編集者','editor-password'),other=store.addUser('other','別の人','other-password');
 const story=store.createStory(author.id,{title:'作品',chapterTitle:'第一話',body:'元本文'});
 return {store,author,editor,other,...story};
}
test('only chapter author manages editors; editor can edit body with CAS but cannot take ownership, delete or manage',()=>{
 const f=fixture();try {
  const {store,author,editor,other,chapterId,storyId}=f;
  assert.equal(store.chapter(chapterId,editor.id).can_edit,false);
  assert.deepEqual(editorSettings(store,author.id,chapterId),{editors:[],editorRevision:1,canManage:true});
  const settings=updateEditors(store,author.id,chapterId,{username:'editor',grant:true,expectedEditorRevision:1});assert.equal(settings.editorRevision,2);assert.equal(settings.editors[0].id,editor.id);
  let chapter=store.chapter(chapterId,editor.id);assert.equal(chapter.can_edit,true);assert.equal(chapter.can_manage_editors,false);assert.equal(chapter.author_id,author.id);
  const edited=store.edit(editor.id,chapterId,{title:'編集後',body:'編集者の本文',expectedRevision:chapter.revision});assert.equal(edited.author_id,author.id);assert.equal(edited.body,'編集者の本文');
  assert.throws(()=>store.edit(editor.id,chapterId,{title:'不正',body:'不正',expectedRevision:edited.revision,author_id:editor.id}),e=>e.status===400);
  assert.throws(()=>store.edit(editor.id,chapterId,{title:'古い版',body:'本文',expectedRevision:1}),e=>e.status===409);
  assert.throws(()=>store.deleteChapter(editor.id,chapterId,{expectedRevision:edited.revision,expectedStoryRevision:1}),e=>e.status===403);
  assert.throws(()=>updateEditors(store,editor.id,chapterId,{userId:other.id,grant:true,expectedEditorRevision:2}),e=>e.status===403);
  assert.throws(()=>updateEditors(store,other.id,chapterId,{userId:other.id,grant:true,expectedEditorRevision:2}),e=>e.status===403);
  store.assignStoryManager(storyId,other.id,true);
  assert.throws(()=>updateEditors(store,other.id,chapterId,{userId:other.id,grant:true,expectedEditorRevision:2}),e=>e.status===403);
  assert.throws(()=>store.edit(other.id,chapterId,{title:'不正',body:'不正',expectedRevision:edited.revision}),e=>e.status===403);
  assert.throws(()=>store.updateStory(editor.id,storyId,{title:'不正',expectedRevision:1}),e=>e.status===403);
  updateEditors(store,author.id,chapterId,{userId:editor.id,grant:false,expectedEditorRevision:2});
  assert.equal(store.chapter(chapterId,editor.id).can_edit,false);assert.throws(()=>store.edit(editor.id,chapterId,{title:'解除後',body:'本文',expectedRevision:edited.revision}),e=>e.status===403);
 }finally{f.store.close();}
});
test('editor membership CAS and validation preserve original ownership, deduplicate and reject unknown users',()=>{
 const f=fixture();try{
  const {store,author,editor,chapterId}=f;
  assert.throws(()=>updateEditors(store,author.id,chapterId,{userId:author.id,grant:true,expectedEditorRevision:1}),e=>e.status===400);
  for(const input of [{userId:editor.id,grant:true},{userId:editor.id,grant:1,expectedEditorRevision:1},{userId:editor.id,username:'editor',grant:true,expectedEditorRevision:1},{userId:-1,grant:true,expectedEditorRevision:1},{userId:editor.id,grant:true,expectedEditorRevision:1,author_id:editor.id}])assert.throws(()=>updateEditors(store,author.id,chapterId,input),e=>e.status===400);
  assert.throws(()=>updateEditors(store,author.id,chapterId,{username:'missing',grant:true,expectedEditorRevision:1}),e=>e.status===404);
  updateEditors(store,author.id,chapterId,{userId:editor.id,grant:true,expectedEditorRevision:1});
  assert.throws(()=>updateEditors(store,author.id,chapterId,{userId:editor.id,grant:false,expectedEditorRevision:1}),e=>e.status===409);
  assert.equal(updateEditors(store,author.id,chapterId,{userId:editor.id,grant:true,expectedEditorRevision:2}).editorRevision,2);
  assert.equal(store.chapter(chapterId).author_id,author.id);
  assert.equal(store.chapter(chapterId).revision,1);
  assert.deepEqual(store.story(f.storyId,editor.id).chapters[0].editors.map(u=>u.id),[editor.id]);
  assert.throws(()=>editorCandidates(store,editor.id,chapterId,''),e=>e.status===403);
  const candidates=editorCandidates(store,author.id,chapterId,'別の人').users;assert.equal(candidates.length,1);assert.equal(candidates[0].id,f.other.id);assert.equal(candidates[0].email,undefined);assert.equal(candidates[0].password_hash,undefined);
 }finally{f.store.close();}
});
test('copy editor hook adds executor only if distinct from author and never adds notifications',()=>{
 const f=fixture();try{
  syncNotificationEmail(f.store,f.author.id,'author@example.test',true);setNotificationSettings(f.store,f.author.id,{enabled:true});
  addCopyEditor(f.store.db,f.chapterId,f.author.id);assert.equal(editorSettings(f.store,f.author.id,f.chapterId).editors.length,0);
  addCopyEditor(f.store.db,f.chapterId,f.editor.id);addCopyEditor(f.store.db,f.chapterId,f.editor.id);assert.equal(editorSettings(f.store,f.author.id,f.chapterId).editors.length,1);
  f.store.edit(f.editor.id,f.chapterId,{title:'編集',body:'本文',expectedRevision:1});
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM notification_outbox').get().n,0);
 }finally{f.store.close();}
});
test('editor HTTP APIs bind to authenticated user, reject wrong Origin/session tab, and preserve private user fields',async()=>{
 const f=fixture();const server=createApp({store:f.store,auth:{mode:'local',basePath:''},origin:'http://novels.example.test'});server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const origin=`http://127.0.0.1:${server.address().port}`,author=f.store.createSession(f.author.id).token,editor=f.store.createSession(f.editor.id).token;
  const request=(path,{method='GET',token=author,data,headers={}}={})=>fetch(origin+path,{method,headers:{Cookie:`session=${token}`,...(data?{'Content-Type':'application/json',Origin:'http://novels.example.test'}:{}),...headers},body:data?JSON.stringify(data):undefined});
  const path=`/api/chapters/${f.chapterId}/editors`,data={userId:f.editor.id,grant:true,expectedEditorRevision:1};
  assert.equal((await request(path,{token:''})).status,401);
  assert.equal((await request(path,{method:'PATCH',data,headers:{Origin:'https://evil.example.test'}})).status,403);
  const switched=await request(path,{method:'PATCH',data,headers:{'X-Novel-User':String(f.editor.id)}});assert.equal(switched.status,409);const switchedError=await switched.json();assert.equal(switchedError.code,'session_user_changed');assert.match(switchedError.error,/別のユーザー/);
  assert.equal((await request(path,{method:'PATCH',token:editor,data})).status,403);
  assert.equal((await request(path,{method:'PATCH',data})).status,200);
  let info=await(await request(path,{token:editor})).json();assert.equal(info.canManage,false);assert.equal(info.editors[0].id,f.editor.id);assert.equal(info.editors[0].password_hash,undefined);
  assert.equal((await request(`/api/chapters/${f.chapterId}/editor-candidates`,{token:editor})).status,403);
  assert.equal((await request(`/api/chapters/${f.chapterId}/editor-candidates?q=別の人`)).status,200);
  assert.equal((await request(`/api/chapters/${f.chapterId}`,{method:'PATCH',token:editor,data:{title:'API編集',body:'本文',expectedRevision:1}})).status,200);
  assert.equal((await request(path,{method:'PATCH',data})).status,409);
 }finally{await new Promise(r=>server.close(r));f.store.close();}
});

test('composition HTTP save copies only requested chapter, preserves provenance/rights, retries once, and never sends copy notifications',async()=>{
 const f=fixture();const server=createApp({store:f.store,auth:{mode:'local',basePath:''},origin:'http://novels.example.test'});server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const {store,author,editor,other,chapterId,branchId,storyId}=f;
  const source=store.fork(editor.id,chapterId,{title:'別分岐の話',body:'コピーする本文'});store.like(other.id,source.chapterId,true);store.addComment(other.id,source.chapterId,{body:'元だけのコメント'});
  updateEditors(store,editor.id,source.chapterId,{userId:other.id,grant:true,expectedEditorRevision:1});
  for(const user of [author,editor,other]){syncNotificationEmail(store,user.id,`${user.username}@example.test`,true);setNotificationSettings(store,user.id,{enabled:true});}
  const origin=`http://127.0.0.1:${server.address().port}`,ownerToken=store.createSession(author.id).token,editorToken=store.createSession(editor.id).token;
  const request=(data,token=ownerToken)=>fetch(`${origin}/api/branches/${branchId}/composition`,{method:'PUT',headers:{Cookie:`session=${token}`,'Content-Type':'application/json',Origin:'http://novels.example.test'},body:JSON.stringify(data)});
  const payload={expectedPathRevision:store.story(storyId).branches.find(b=>b.id===branchId).path_revision,requestId:'test-copy-request-001',entries:[{chapterId,mode:'share'},{chapterId:source.chapterId,mode:'copy',expectedRevision:1}]};
  assert.equal((await request(payload,editorToken)).status,403);
  let response=await request(payload);assert.equal(response.status,200);const first=await response.json(),copyId=first.composition_result.chapterIds.at(-1);
  assert.notEqual(copyId,source.chapterId);const copied=store.chapter(copyId,author.id);assert.equal(copied.body,'コピーする本文');assert.equal(copied.author_id,editor.id);assert.equal(copied.can_edit,true);assert.equal(copied.can_manage_editors,false);assert.deepEqual(copied.editors.map(u=>u.id),[author.id]);
  assert.equal(copied.source_chapter_id,source.chapterId);assert.equal(copied.source_revision,1);assert.equal(copied.source_author_id,editor.id);assert.equal(copied.copied_by,author.id);assert.ok(copied.copied_at);assert.equal(copied.likes,0);assert.equal(copied.comment_count,0);
  assert.deepEqual(store.chapter(source.chapterId).editors.map(u=>u.id),[other.id]);
  const count=store.db.prepare('SELECT count(*) n FROM chapters').get().n;response=await request(payload);assert.equal(response.status,200);assert.deepEqual((await response.json()).composition_result,first.composition_result);assert.equal(store.db.prepare('SELECT count(*) n FROM chapters').get().n,count);
  assert.equal((await request({...payload,entries:[{chapterId,mode:'share'}]})).status,409);
  assert.equal((await request({...payload,requestId:'test-copy-stale-001'})).status,409);
  store.edit(author.id,copyId,{title:'独立編集',body:'コピー先のみ',expectedRevision:1});assert.equal(store.chapter(source.chapterId).body,'コピーする本文');
  assert.equal(store.db.prepare('SELECT count(*) n FROM notification_outbox').get().n,0);
  const next=store.append(other.id,branchId,{title:'次の話',body:'通常投稿',expectedHeadId:copyId,expectedPathRevision:first.composition_result.pathRevision});
  const row=store.db.prepare('SELECT * FROM notification_outbox').get();assert.equal(row.chapter_id,next.chapterId);assert.equal(row.recipient_id,editor.id);
  assert.deepEqual(store.path(source.branchId).map(c=>c.id),[chapterId,source.chapterId]);
 }finally{await new Promise(r=>server.close(r));f.store.close();}
});

test('reordered path alternate/fork notify selected predecessor author and never old parent lineage',()=>{
 const f=fixture();try {
  const {store,author,editor,other,chapterId,branchId,storyId}=f;
  const second=store.append(editor.id,branchId,{title:'二話',body:'二話',expectedHeadId:chapterId});
  const third=store.append(other.id,branchId,{title:'三話',body:'三話',expectedHeadId:second.chapterId});
  for(const user of [author,editor,other]){syncNotificationEmail(store,user.id,`${user.username}@example.test`,true);setNotificationSettings(store,user.id,{enabled:true});}
  const branch=()=>store.story(storyId).branches.find(b=>b.id===branchId);
  store.saveBranchComposition(author.id,branchId,{expectedPathRevision:branch().path_revision,requestId:'reorder-notification-001',entries:[third.chapterId,chapterId,second.chapterId].map(chapterId=>({chapterId,mode:'share'}))});
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM notification_outbox').get().n,0);
  const alternate=store.alternate(editor.id,chapterId,{title:'並替後の別案',body:'本文',branchId,expectedPathRevision:branch().path_revision});
  assert.deepEqual(store.path(alternate.branchId).map(c=>c.id),[third.chapterId,alternate.chapterId]);
  const alternateNotice=store.db.prepare('SELECT recipient_id FROM notification_outbox WHERE chapter_id=?').get(alternate.chapterId);assert.equal(alternateNotice.recipient_id,other.id);
  const fork=store.fork(editor.id,chapterId,{title:'並替後の分岐',body:'本文',branchId,expectedPathRevision:branch().path_revision});
  assert.deepEqual(store.path(fork.branchId).map(c=>c.id),[third.chapterId,chapterId,fork.chapterId]);
  assert.equal(store.db.prepare('SELECT recipient_id FROM notification_outbox WHERE chapter_id=?').get(fork.chapterId).recipient_id,author.id);
  const firstAlternate=store.alternate(editor.id,third.chapterId,{title:'並替後の一話別案',body:'本文',branchId,expectedPathRevision:branch().path_revision});
  assert.equal(store.db.prepare('SELECT 1 FROM notification_outbox WHERE chapter_id=?').get(firstAlternate.chapterId),undefined);
  assert.equal(store.chapter(chapterId).parent_id,null);assert.equal(store.chapter(third.chapterId).parent_id,second.chapterId);
 }finally{f.store.close();}
});

test('composition replay rechecks revoked management rights and removed copy editor is not re-granted',()=>{
 const f=fixture();try {
  const {store,author,editor,other,chapterId,branchId,storyId}=f;
  const source=store.fork(editor.id,chapterId,{title:'元の話',body:'本文'});store.assignStoryManager(storyId,other.id,true);
  const payload={expectedPathRevision:store.story(storyId).branches.find(b=>b.id===branchId).path_revision,requestId:'permission-replay-001',entries:[{chapterId,mode:'share'},{chapterId:source.chapterId,mode:'copy',expectedRevision:1}]};
  const first=store.saveBranchComposition(other.id,branchId,payload),copyId=first.composition_result.chapterIds.at(-1);
  updateEditors(store,editor.id,copyId,{userId:other.id,grant:false,expectedEditorRevision:1});
  assert.equal(store.chapter(copyId,other.id).can_edit,false);
  store.saveBranchComposition(other.id,branchId,payload);assert.equal(store.chapter(copyId,other.id).can_edit,false);
  store.assignStoryManager(storyId,other.id,false);
  assert.throws(()=>store.saveBranchComposition(other.id,branchId,payload),e=>e.status===403);
  assert.deepEqual(store.path(source.branchId).map(c=>c.id),[chapterId,source.chapterId]);
 }finally{f.store.close();}
});
