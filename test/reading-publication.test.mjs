import test from 'node:test';
import assert from 'node:assert/strict';
import {branchPath,selectReading,candidatesFor,branchForCandidate} from '../public/reading.mjs';
test('published order governs navigation, alternatives and their branch context; orphaned URLs remain readable',()=>{
 const story={main_branch_id:10,chapters:[{id:1,parent_id:null,branch_id:10},{id:2,parent_id:1,branch_id:10},{id:3,parent_id:1,branch_id:20},{id:4,parent_id:2,branch_id:10},{id:5,parent_id:3,branch_id:20}],branches:[{id:10,head_id:4,chapter_ids:[4,1,2]},{id:20,head_id:5,chapter_ids:[4,3]},{id:30,head_id:3,chapter_ids:[1,3]}]};
 assert.deepEqual(branchPath(story,10).map(c=>c.id),[4,1,2]);
 assert.deepEqual(candidatesFor(story,story.chapters[1],10).map(c=>c.id),[2,3]);
 // Chapter 3's original branch has different published context; choose branch 30.
 assert.equal(branchForCandidate(story,story.chapters[2],10,story.chapters[1]),30);
 const orphan=selectReading(story,20,5);assert.equal(orphan.orphan,true);assert.deepEqual(orphan.path.map(c=>c.id),[5]);assert.deepEqual(candidatesFor(story,story.chapters[4],20).map(c=>c.id),[5]);
 const moved=selectReading(story,20,2);assert.equal(moved.orphan,false);assert.equal(moved.branch.id,10);
});
