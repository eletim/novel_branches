// Real HTTP + in-memory database only. Never connects to a deployed site or email transport.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chromium} from 'playwright';
import {Store} from '../src/store.mjs';
import {createApp} from '../src/server.mjs';
const store=new Store(':memory:');
const alice=store.addUser('composition-alice','Alice','test-alice-password'),bob=store.addUser('composition-bob','Bob','test-bob-password'),carol=store.addUser('composition-carol','Carol','test-carol-password');
const original=store.createStory(alice.id,{title:'Composition story',chapterTitle:'First chapter',body:'First body'});
const middle=store.append(bob.id,original.branchId,{title:'Shared contribution',body:'Bob body',expectedHeadId:original.chapterId});
const last=store.append(alice.id,original.branchId,{title:'Last chapter',body:'Last body',expectedHeadId:middle.chapterId});
const alternative=store.fork(bob.id,original.chapterId,{title:'Other route',body:'Original source body'});
store.like(alice.id,alternative.chapterId,true);
const server=createApp({store,auth:{mode:'local'},basePath:'/novel',secureCookies:false});server.listen(0,'127.0.0.1');await once(server,'listening');const home=`http://127.0.0.1:${server.address().port}/novel/`;
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{});
const page=await browser.newPage({viewport:{width:390,height:844}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
async function login(name){await page.goto(home);await page.locator('#username').fill('composition-'+name);await page.locator('#password').fill('test-'+name+'-password');await page.locator('#login button').click();await page.locator('.cards').waitFor();}
async function go(hash,selector){await page.goto(home+hash);await page.locator(selector).waitFor();}
async function logout(){await page.locator('#logout').click();await page.locator('#login').waitFor();}
async function layout(name){for(const width of [390,1280]){await page.setViewportSize({width,height:900});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' fits '+width);if(process.env.UI_EVIDENCE_DIR)await page.screenshot({path:process.env.UI_EVIDENCE_DIR+'/composition-'+name+'-'+width+'.png',fullPage:true});}await page.setViewportSize({width:390,height:844});}
const order=()=>page.locator('.composition-row h2').allTextContents();
try {
 await login('alice');await go('#story/'+original.storyId,'.toc-list');await page.getByRole('link',{name:'ブランチ一覧',exact:true}).click();await page.locator('.branch-cards').waitFor();
 await page.locator('a[href="#branch-edit/'+original.storyId+'/'+original.branchId+'"]').click();await page.locator('#composition-rows').waitFor();
 assert.deepEqual(await order(),['First chapter','Shared contribution','Last chapter']);
 await page.locator('.composition-row').filter({hasText:'Last chapter'}).locator('[data-up]').click();
 await page.reload();await page.locator('#composition-rows').waitFor();assert.deepEqual(await order(),['First chapter','Last chapter','Shared contribution']);
 assert.deepEqual(store.path(original.branchId).map(c=>c.title),['First chapter','Shared contribution','Last chapter']);
 page.once('dialog',d=>d.accept());await page.locator('#cancel-composition').click();await page.locator('.branch-cards').waitFor();
 await go('#branch-edit/'+original.storyId+'/'+original.branchId,'#composition-rows');assert.deepEqual(await order(),['First chapter','Shared contribution','Last chapter']);
 await page.locator('.composition-row').filter({hasText:'Last chapter'}).locator('[data-up]').click();await page.locator('.composition-row').filter({hasText:'Last chapter'}).locator('[data-up]').click();
 await page.locator('.composition-row').filter({hasText:'Shared contribution'}).locator('[data-detach]').click();
 await page.locator('[data-insert="1"]').click();await page.locator('#copy-source-branch').selectOption(String(alternative.branchId));await page.locator('[data-copy-chapter="'+alternative.chapterId+'"]').click();
 assert.deepEqual(await order(),['Last chapter','Other route','First chapter']);await layout('draft');
 let firstRequest;
 await page.route('**/api/branches/'+original.branchId+'/composition',async route=>{firstRequest=route.request().postDataJSON();assert.equal(await page.locator('#composition-rows button:not(:disabled)').count(),0);assert.equal(await page.locator('#cancel-composition').isDisabled(),true);await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Temporary failure for verification'})});});
 await page.locator('#save-composition').click();await page.getByText('Temporary failure for verification',{exact:true}).waitFor();
 await page.unroute('**/api/branches/'+original.branchId+'/composition');
 const requestPromise=page.waitForRequest(r=>r.url().endsWith('/api/branches/'+original.branchId+'/composition')&&r.method()==='PUT');
 await page.locator('#save-composition').click();const retry=(await requestPromise).postDataJSON();assert.equal(retry.requestId,firstRequest.requestId);
 await page.locator('.toc-list').waitFor();const path=store.path(original.branchId),copy=path[1];
 assert.deepEqual(path.map(c=>c.title),['Last chapter','Other route','First chapter']);assert.notEqual(copy.id,alternative.chapterId);assert.equal(copy.author_id,bob.id);
 assert.equal(store.chapter(copy.id,alice.id).likes,0);assert.equal(store.chapter(alternative.chapterId,alice.id).likes,1);
 assert.ok(store.chapter(copy.id,alice.id).editors.some(e=>e.id===alice.id));
 await go('#chapter/'+copy.id+'?branch='+original.branchId,'.reader-body');assert.match(await page.locator('.chapter-creator').textContent(),/作者：Bob.*編集者：Alice/);
 assert.equal(await page.locator('.previous-chapter').getAttribute('href'),'#chapter/'+last.chapterId+'?branch='+original.branchId);assert.equal(await page.locator('.next-chapter').getAttribute('href'),'#chapter/'+original.chapterId+'?branch='+original.branchId);
 await page.locator('#open-editor').click();assert.equal(await page.locator('#chapter-editors').count(),0);assert.equal(await page.locator('#delete-chapter').count(),0);await page.locator('#edit-chapter').click();await page.locator('#edit-body').fill('Independent copy body');await page.locator('#edit-form button[type=submit]').click();await page.locator('.reader-body').filter({hasText:'Independent copy body'}).waitFor();assert.equal(store.chapter(alternative.chapterId).body,'Original source body');
 await go('#chapter/'+middle.chapterId+'?branch='+original.branchId,'.reader-body');assert.match(await page.locator('.reader-heading').textContent(),/ブランチ未掲載/);assert.equal(await page.locator('.previous-chapter,.next-chapter').count(),0);assert.equal(await page.locator('.reader-body').textContent(),'Bob body');await layout('orphan');await page.locator('#open-editor').click();assert.equal(await page.locator('#fork,#alternate,#append').count(),0);assert.match(await page.locator('#editor').textContent(),/未掲載の話からは/);await page.locator('#close-editor').click();
 await go('#branch-edit/'+original.storyId+'/'+alternative.branchId,'#composition-rows');await page.locator('.composition-row').filter({hasText:'First chapter'}).locator('[data-detach]').click();await page.locator('#save-composition').click();await page.locator('.toc-list').waitFor();await go('#chapter/'+original.chapterId+'?branch='+alternative.branchId,'.reader-body');assert.match(await page.locator('.reader-heading').textContent(),/掲載中の別ブランチ/);assert.equal(await page.locator('.reading-branch').inputValue(),String(original.branchId));
 await go('#chapter/'+original.chapterId+'?branch='+original.branchId,'.reader-body');await page.locator('#open-editor').click();await page.locator('#chapter-editors').click();await page.locator('#editor-username').fill('Carol');await page.locator('#add-chapter-editor button').click();await page.locator('[data-add-editor="'+carol.id+'"]').click();await page.locator('[data-remove-editor="'+carol.id+'"]').waitFor();await layout('editors');await page.locator('#close-editors').click();
 await logout();await login('carol');await go('#chapter/'+original.chapterId+'?branch='+original.branchId,'.reader-body');await page.locator('#open-editor').click();assert.equal(await page.locator('#edit-chapter').count(),1);assert.equal(await page.locator('#chapter-editors,#delete-chapter').count(),0);await page.locator('#edit-chapter').click();await page.locator('#edit-body').fill('Carol edited body');await page.locator('#edit-form button[type=submit]').click();await page.locator('.reader-body').filter({hasText:'Carol edited body'}).waitFor();
 await go('#branches/'+original.storyId,'.branch-cards');assert.equal(await page.getByRole('link',{name:'構成を編集',exact:true}).count(),0);
 await logout();await login('alice');await go('#chapter/'+original.chapterId,'.reader-body');await page.locator('#open-editor').click();await page.locator('#chapter-editors').click();await page.locator('[data-remove-editor="'+carol.id+'"]').click();await page.waitForFunction(()=>document.querySelector('.chapter-editors-list')?.textContent.includes('指定された編集者はいません'));await page.locator('#close-editors').click();
 assert.deepEqual(errors,[]);console.log('PASS composition browser: mobile/desktop draft recovery/cancel, reorder/detach/copy, request retry identity, independent author-preserving copy/edit, published navigation/orphan links, author-only editor grant/revoke and editor controls');
} finally {await browser.close();await new Promise(r=>server.close(r));store.close();}
