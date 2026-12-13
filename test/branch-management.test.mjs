import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {createApp} from '../src/server.mjs';
const fixture=()=>{
 const store=new Store(':memory:');
 const a=store.addUser('alice','Alice','alice-password'),b=store.addUser('bob','Bob','bob-password'),m=store.addUser('manager','Manager','manager-password');
 const root=store.createStory(a.id,{title:'Story',chapterTitle:'Root',body:'Root body'});
 const fork=store.fork(b.id,root.chapterId,{branchTitle:'Other',title:'Fork',body:'Fork body'});
 store.assignStoryManager(root.storyId,m.id);
 return {store,a,b,m,root,fork};
};
test('branch metadata changes preserve paths, chapter authors and likes; manager authority and stale writes are checked',()=>{
 const {store,a,b,m,root,fork}=fixture();
 try{
  store.like(b.id,root.chapterId,true);
  const snapshot=()=>Object.fromEntries(['chapters','likes'].map(t=>[t,store.db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all()]));
  const original=snapshot(),paths=[store.path(root.branchId),store.path(fork.branchId)];
  assert.equal(store.story(root.storyId,b.id).can_select_main,false);
  assert.equal(store.story(root.storyId,b.id).branches.find(x=>x.id===fork.branchId).can_rename,false);
  assert.equal(store.story(root.storyId,m.id).branches.every(x=>x.can_rename),true);
  assert.throws(()=>store.renameBranch(b.id,fork.branchId,{title:'Mine',expectedRevision:1}),e=>e.status===403);
  assert.throws(()=>store.selectMainBranch(b.id,root.storyId,{branchId:fork.branchId,expectedRevision:1}),e=>e.status===403);
  assert.throws(()=>store.renameBranch(a.id,fork.branchId,{title:' ',expectedRevision:1}),e=>e.status===400);
  assert.throws(()=>store.renameBranch(a.id,fork.branchId,{title:'X',author_id:a.id,expectedRevision:1}),e=>e.status===400);
  const renamed=store.renameBranch(m.id,fork.branchId,{title:'新しい展開',expectedRevision:1});
  assert.equal(renamed.branches.find(x=>x.id===fork.branchId).revision,2);
  assert.equal(renamed.branches.find(x=>x.id===fork.branchId).author_id,b.id);
  assert.throws(()=>store.renameBranch(m.id,fork.branchId,{title:'Stale',expectedRevision:1}),e=>e.status===409);
  assert.throws(()=>store.selectMainBranch(a.id,root.storyId,{branchId:fork.branchId,expectedRevision:1}),e=>e.status===409);
  const switched=store.selectMainBranch(a.id,root.storyId,{branchId:fork.branchId,expectedRevision:renamed.revision});
  assert.equal(switched.main_branch_id,fork.branchId);assert.equal(switched.revision,renamed.revision+1);
  assert.deepEqual(snapshot(),original);assert.deepEqual([store.path(root.branchId),store.path(fork.branchId)],paths);
  assert.equal(switched.branches.find(x=>x.id===root.branchId).title,'本編');
  assert.throws(()=>store.deleteChapter(b.id,fork.chapterId,{expectedRevision:1}),e=>e.status===409);
  assert.equal(store.story(root.storyId).main_branch_id,fork.branchId);
  const other=store.createStory(a.id,{title:'Other story',chapterTitle:'First',body:'Text'});
  assert.throws(()=>store.selectMainBranch(a.id,root.storyId,{branchId:other.branchId,expectedRevision:switched.revision}),e=>e.status===404);
  assert.throws(()=>store.selectMainBranch(a.id,root.storyId,{branchId:999999,expectedRevision:switched.revision}),e=>e.status===404);
  assert.throws(()=>store.selectMainBranch(a.id,root.storyId,{branchId:root.branchId,expectedRevision:switched.revision,author_id:b.id}),e=>e.status===400);
  assert.equal(store.selectMainBranch(m.id,root.storyId,{branchId:fork.branchId,expectedRevision:switched.revision}).revision,switched.revision);
  store.assignStoryManager(root.storyId,m.id,false);
  assert.throws(()=>store.renameBranch(m.id,fork.branchId,{title:'Revoked',expectedRevision:2}),e=>e.status===403);
  assert.throws(()=>store.selectMainBranch(m.id,root.storyId,{branchId:root.branchId,expectedRevision:switched.revision}),e=>e.status===403);
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{store.close();}
});
test('branch management HTTP rejects anonymous and nonmanagers and accepts creator/manager with CAS',async()=>{
 const {store,a,m,root,fork}=fixture(),server=createApp({store,basePath:'/novel',secureCookies:false});server.listen(0,'127.0.0.1');await once(server,'listening');
 const base=`http://127.0.0.1:${server.address().port}/novel/api`;
 const request=(path,method,body,cookie)=>fetch(base+path,{method,headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)});
 try{
  const login=async username=>(await request('/login','POST',{username,password:username+'-password'})).headers.get('set-cookie').split(';')[0];
  const alice=await login('alice'),bob=await login('bob'),manager=await login('manager');
  const path='/branches/'+fork.branchId,input={title:'Renamed via API',expectedRevision:1};
  assert.equal((await request(path,'PATCH',input)).status,401);
  assert.equal((await request(path,'PATCH',input,bob)).status,403);
  assert.equal((await request(path,'PATCH',input,manager)).status,200);
  assert.equal((await request(path,'PATCH',input,manager)).status,409);
  const mainPath='/stories/'+root.storyId+'/main-branch',mainInput={branchId:fork.branchId,expectedRevision:store.story(root.storyId).revision};
  assert.equal((await request(mainPath,'PATCH',mainInput)).status,401);
  assert.equal((await request(mainPath,'PATCH',mainInput,bob)).status,403);
  assert.equal((await request(mainPath,'PATCH',mainInput,alice)).status,200);
  assert.equal((await request(mainPath,'PATCH',mainInput,alice)).status,409);
 }finally{await new Promise(r=>server.close(r));store.close();}
});
test('existing branch migration adds revision without changing identity, names or main selection and is repeatable',()=>{
 const dir=mkdtempSync(join(tmpdir(),'branch-migration-')),file=join(dir,'db');let store=new Store(file);
 try{
  const a=store.addUser('alice','Alice','alice-password'),root=store.createStory(a.id,{title:'Original',chapterTitle:'One',body:'Body'});
  store.renameBranch(a.id,root.branchId,{title:'Custom name',expectedRevision:1});
  store.db.exec('ALTER TABLE branches DROP COLUMN revision');
  const before=store.db.prepare('SELECT * FROM branches').all(),main=store.story(root.storyId).main_branch_id;
  store.close();store=new Store(file);
  const {revision,...row}=store.db.prepare('SELECT * FROM branches').get();assert.equal(revision,1);assert.deepEqual(row,{...before[0]});
  assert.equal(store.story(root.storyId).main_branch_id,main);
  store.close();store=new Store(file);assert.equal(store.db.prepare('SELECT revision FROM branches').get().revision,1);
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
