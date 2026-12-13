import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {rpc} from '../src/mcp.mjs';
import {recentActivity} from '../src/activity.mjs';
test('composition keeps MCP routes, export, detached URLs and activity consistent',()=>{
 const s=new Store(':memory:');
 try {
  const a=s.addUser('mcp-author','作者','test-password'),b=s.addUser('mcp-writer','投稿者','test-password');
  const r=s.createStory(a.id,{title:'作品',chapterTitle:'A',body:'A本文'});
  const n=s.append(b.id,r.branchId,{title:'B',body:'B本文',expectedHeadId:r.chapterId});
  const f=s.fork(b.id,r.chapterId,{title:'F',body:'F本文'});
  const call=(name,args)=>rpc(s,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}).result;
  const before=s.chapter(n.chapterId);
  const change=(entries,requestId)=>s.saveBranchComposition(a.id,r.branchId,{expectedPathRevision:s.story(r.storyId).branches.find(x=>x.id===r.branchId).path_revision,requestId,entries});
  change([{chapterId:n.chapterId,mode:'share'},{chapterId:r.chapterId,mode:'share'}],'mcp-reorder-request-1');
  assert.deepEqual(call('get_branch_path',{branchId:r.branchId}).structuredContent.chapters.map(x=>x.id),[n.chapterId,r.chapterId]);
  const current=call('get_chapter',{chapterId:n.chapterId,branchId:r.branchId}).structuredContent;
  assert.equal(current.reading_next_id,r.chapterId);assert.equal(current.reading_previous_id,null);
  assert.equal(current.parent_id,before.parent_id);
  assert.match(s.exportBranch(r.branchId).text,/第1話　B/);
  assert.equal(call('get_chapter',{chapterId:r.chapterId,branchId:0}).isError,true);
  assert.equal(call('get_chapter',{chapterId:n.chapterId,branchId:f.branchId}).isError,true);
  const copied=change([{chapterId:r.chapterId,mode:'share'},{chapterId:f.chapterId,mode:'copy',expectedRevision:1}],'mcp-copy-request-001').composition_result.chapterIds.at(-1);
  assert.equal(call('get_chapter',{chapterId:n.chapterId}).structuredContent.body,'B本文');
  assert.deepEqual(s.path(f.branchId).map(x=>x.id),[r.chapterId,f.chapterId]);
  const updated=recentActivity(s,{limit:50});
  assert.equal(updated.length,4);assert.equal(updated.filter(x=>x.id===r.chapterId).length,1);
  assert.equal(updated.find(x=>x.id===copied).author,'投稿者');
  assert.ok(updated.some(x=>x.id===n.chapterId));
  assert.equal(call('get_chapter',{chapterId:copied}).structuredContent.editors[0].id,a.id);
 }finally{s.close();}
});
