// Fault injection uses only an ephemeral local server, in-memory DB and test accounts.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chromium} from 'playwright';
import {Store} from '../src/store.mjs';
import {createApp} from '../src/server.mjs';
const store=new Store(':memory:'),alice=store.addUser('recovery-alice','Alice','recovery-password'),bob=store.addUser('recovery-bob','Bob','recovery-password');
const server=createApp({store,auth:{mode:'local'},basePath:'/novel',secureCookies:false});server.listen(0,'127.0.0.1');await once(server,'listening');const home=`http://127.0.0.1:${server.address().port}/novel/`;
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}),errors=[];
function fixture(title,owner=alice){const x=store.createStory(owner.id,{title,chapterTitle:title+' first',body:'first'}),y=store.fork(bob.id,x.chapterId,{title:title+' source',body:'original'});return {x,y};}
async function context(){const ctx=await browser.newContext({viewport:{width:390,height:844}});ctx.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));const page=await ctx.newPage();await login(page,'alice');return {ctx,page};}
async function login(page,name){await page.goto(home);if(await page.locator('#logout').count()){await page.locator('#logout').click();await page.locator('#login').waitFor();}await page.locator('#username').fill('recovery-'+name);await page.locator('#password').fill('recovery-password');await page.locator('#login button').click();await page.locator('.cards').waitFor();}
async function compose(page,x){await page.goto(home+`#branch-edit/${x.storyId}/${x.branchId}`);await page.locator('#composition-rows').waitFor();}
async function add(page,y){await page.locator('[data-insert="1"]').click();await page.locator('#copy-source-branch').selectOption(String(y.branchId));await page.locator(`[data-copy-chapter="${y.chapterId}"]`).click();}
async function saveError(page){await page.locator('#save-composition').click();await page.waitForFunction(()=>document.querySelector('#composition-error')?.textContent.length>0);return page.locator('#composition-error').textContent();}
async function pending(page){assert.match(await page.locator('#composition-status').textContent(),/保存結果は未確認/);assert.equal(await page.locator('#cancel-composition').isDisabled(),true);assert.equal(await page.locator('#composition-rows button:not(:disabled)').count(),0);}
const routeFor=x=>`**/api/branches/${x.branchId}/composition`;
async function loseAcceptedResponse(page,x){let body;await page.route(routeFor(x),async route=>{body=route.request().postDataJSON();const res=await route.fetch();assert.equal(res.status(),200);await route.abort('failed');});await saveError(page);await page.unroute(routeFor(x));return body;}
async function save(page){await page.locator('#save-composition').click();await page.locator('.toc-list').waitFor();}
try{
 {
  const {ctx,page}=await context(),{x,y}=fixture('receipt');await compose(page,x);await add(page,y);const first=await loseAcceptedResponse(page,x);await pending(page);assert.equal(store.path(x.branchId).length,2);
  await page.locator('.composition-editor .back').click();await page.locator('.branch-cards').waitFor();await page.goBack();await page.locator('#composition-rows').waitFor();await page.reload();await page.locator('#composition-rows').waitFor();await pending(page);
  const retry=page.waitForRequest(r=>r.url().endsWith(`/branches/${x.branchId}/composition`)&&r.method()==='PUT');await save(page);assert.deepEqual((await retry).postDataJSON(),first);assert.equal(store.path(x.branchId).length,2);assert.equal(store.db.prepare('SELECT COUNT(*) n FROM chapters WHERE source_chapter_id=?').get(y.chapterId).n,1);await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('source');await compose(page,x);await add(page,y);store.edit(bob.id,y.chapterId,{title:'changed source',body:'new source body',expectedRevision:1});assert.match(await saveError(page),/コピー元の話が更新/);assert.equal(await page.locator('#cancel-composition').isEnabled(),true);
  await page.locator('[data-reselect="1"]').click();await page.locator('#copy-source-chapters').getByText('第2版',{exact:false}).waitFor();assert.equal(await page.locator('#copy-source-chapters a[target="_blank"]').count(),2);await page.locator(`[data-copy-chapter="${y.chapterId}"]`).click();await save(page);assert.equal(store.chapter(store.path(x.branchId)[1].id).body,'new source body');await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('rejected retry');await compose(page,x);await add(page,y);await page.route(routeFor(x),route=>route.fulfill({status:503,contentType:'application/json',body:'{"error":"temporary failure"}'}));await saveError(page);await page.unroute(routeFor(x));await pending(page);store.edit(bob.id,y.chapterId,{title:'changed after failure',body:'fresh after failure',expectedRevision:1});assert.match(await saveError(page),/コピー元の話が更新/);assert.equal(await page.locator('#cancel-composition').isEnabled(),true);await page.locator('[data-reselect="1"]').click();await page.locator(`[data-copy-chapter="${y.chapterId}"]`).click();await save(page);assert.equal(store.path(x.branchId).length,2);await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('late');await compose(page,x);await add(page,y);await page.locator('[data-up="1"]').click();let release,entered;const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);await page.route(routeFor(x),async route=>{entered();await gate;await route.fulfill({status:503,contentType:'application/json',body:'{"error":"old request failure"}'});});await page.locator('#save-composition').click();await started;
  await page.locator('.composition-editor .back').click();await page.locator(`a[href="#branch-edit/${x.storyId}/${y.branchId}"]`).click();await page.locator('#composition-rows').waitFor();const before=await page.locator('.composition-row h2').allTextContents();const response=page.waitForResponse(r=>r.url().endsWith(`/branches/${x.branchId}/composition`));release();await response;await page.waitForTimeout(50);assert.deepEqual(await page.locator('.composition-row h2').allTextContents(),before);assert.equal(await page.locator('#composition-error').textContent(),'');await page.unroute(routeFor(x));await compose(page,x);await pending(page);await save(page);await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('expired');await compose(page,x);await add(page,y);await page.evaluate(()=>fetch('/novel/api/logout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}));assert.match(await saveError(page),/ログイン/);await pending(page);assert.equal(await page.locator('#save-composition').isDisabled(),true);await page.locator('#composition-login a').click();await page.locator('#login').waitFor();await page.locator('#username').fill('recovery-alice');await page.locator('#password').fill('recovery-password');await page.locator('#login button').click();await page.locator('.cards').waitFor();await compose(page,x);await pending(page);await save(page);await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('identity');await compose(page,x);await add(page,y);const original=await loseAcceptedResponse(page,x);const other=await ctx.newPage();await login(other,'bob');assert.match(await saveError(page),/アカウント|ユーザー|ログイン/);await pending(page);await login(other,'alice');const retry=page.waitForRequest(r=>r.url().endsWith(`/branches/${x.branchId}/composition`)&&r.method()==='PUT');await save(page);assert.deepEqual((await retry).postDataJSON(),original);assert.equal(store.path(x.branchId).length,2);await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('revoked',bob);store.assignStoryManager(x.storyId,alice.id,true);await compose(page,x);await add(page,y);await loseAcceptedResponse(page,x);store.assignStoryManager(x.storyId,alice.id,false);assert.match(await saveError(page),/保存結果を確認できません/);await pending(page);store.assignStoryManager(x.storyId,alice.id,true);await save(page);assert.equal(store.path(x.branchId).length,2);await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('tabs');await compose(page,x);await add(page,y);const other=await ctx.newPage();await compose(other,x);await other.locator('[data-up="1"]').click();const intended=await other.locator('.composition-row h2').allTextContents();await save(page);await other.reload();await other.locator('#composition-rows').waitFor();assert.deepEqual(await other.locator('.composition-row h2').allTextContents(),intended);
  const opened=other.waitForEvent('popup');await other.evaluate(url=>window.open(url,'_blank'),home+`#branch-edit/${x.storyId}/${x.branchId}`);const duplicate=await opened;await duplicate.locator('#composition-rows').waitFor();duplicate.once('dialog',d=>d.accept());await duplicate.locator('#cancel-composition').click();await duplicate.locator('.branch-cards').waitFor();await other.reload();await other.locator('#composition-rows').waitFor();assert.deepEqual(await other.locator('.composition-row h2').allTextContents(),intended);
  store.assignStoryManager(x.storyId,bob.id,true);await login(duplicate,'bob');await other.reload();await other.locator('#composition-rows').waitFor();assert.deepEqual(await other.locator('.composition-row h2').allTextContents(),store.path(x.branchId).map(c=>c.title));await login(duplicate,'alice');await other.reload();await other.locator('#composition-rows').waitFor();assert.deepEqual(await other.locator('.composition-row h2').allTextContents(),intended);await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('late identity');await compose(page,x);await add(page,y);let release,entered;const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);await page.route(routeFor(x),async route=>{entered();await gate;await route.fulfill({status:401,contentType:'application/json',body:'{"error":"expired old request"}'});});await page.locator('#save-composition').click();await started;
  await page.locator('.composition-editor .back').click();await page.locator('#logout').click();await page.locator('#login').waitFor();await page.evaluate(()=>{location.hash='';});await page.locator('#username').fill('recovery-bob');await page.locator('#password').fill('recovery-password');await page.locator('#login button').click();await page.locator('.cards').waitFor();const response=page.waitForResponse(r=>r.url().endsWith(`/branches/${x.branchId}/composition`));release();await response;await page.waitForTimeout(50);assert.equal(await page.locator('#nav .username').textContent(),'Bob');assert.equal(await page.locator('#logout').count(),1);await ctx.close();
 }
 {
  const {ctx,page}=await context(),{x,y}=fixture('path conflict');await compose(page,x);await add(page,y);store.append(alice.id,x.branchId,{title:'concurrent chapter',body:'concurrent body',expectedHeadId:x.chapterId});assert.match(await saveError(page),/構成が更新/);assert.equal(await page.locator('#cancel-composition').isEnabled(),true);page.once('dialog',d=>d.accept());await page.locator('#cancel-composition').click();await page.locator('.branch-cards').waitFor();await compose(page,x);assert.deepEqual(await page.locator('.composition-row h2').allTextContents(),store.path(x.branchId).map(c=>c.title));await ctx.close();
 }
 assert.deepEqual(errors,[]);console.log('PASS composition recovery: accepted-response loss, navigation/reload and identical retry, 409 source refresh, unaccepted retry recovery, delayed responses, expiry/relogin, user change, revoked access, independent/duplicated tab drafts and late 401 actor guard');
}finally{await browser.close();await new Promise(r=>server.close(r));store.close();}
