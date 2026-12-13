import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {recentActivity} from '../src/activity.mjs';

test('recent activity orders chapter updates, attributes each author, deduplicates shared chapters and respects home visibility',()=>{
  const store=new Store(':memory:');
  try {
    const alice=store.addUser('alice','Alice','alice-password'),bob=store.addUser('bob','Bob','bob-password');
    const story=store.createStory(alice.id,{title:'Story',chapterTitle:'Opening',body:'body'});
    const fork=store.fork(bob.id,story.chapterId,{title:'Continuation',body:'body'});
    const hidden=store.createStory(alice.id,{title:'Hidden',chapterTitle:'Secret',body:'body'});
    store.setStoryVisibility(alice.id,hidden.storyId,{hiddenFromHome:true,expectedRevision:1});
    store.db.prepare('UPDATE chapters SET updated_at=? WHERE id=?').run('2026-01-01T00:00:00Z',story.chapterId);
    store.db.prepare('UPDATE chapters SET updated_at=? WHERE id=?').run('2026-01-02T00:00:00Z',fork.chapterId);
    store.db.prepare('UPDATE chapters SET updated_at=? WHERE id=?').run('2026-01-03T00:00:00Z',hidden.chapterId);
    let activity=recentActivity(store);
    assert.deepEqual(activity.map(c=>c.id),[fork.chapterId,story.chapterId]);
    assert.equal(activity[0].author,'Bob');assert.equal(activity[0].story_title,'Story');assert.equal(activity[0].title,'Continuation');
    assert.equal(recentActivity(store,{includeHidden:true})[0].id,hidden.chapterId);
    assert.deepEqual(recentActivity(store,{limit:1}).map(c=>c.id),[fork.chapterId]);
    store.db.prepare('UPDATE chapters SET updated_at=? WHERE id=?').run('2026-01-04T00:00:00Z',story.chapterId);
    activity=recentActivity(store);assert.equal(activity[0].id,story.chapterId);assert.equal(activity[0].author,'Alice');assert.equal(activity.length,2);
    store.db.prepare('UPDATE chapters SET updated_at=?').run('2026-01-04T00:00:00Z');
    assert.equal(recentActivity(store)[0].id,fork.chapterId);
  } finally {store.close();}
});
