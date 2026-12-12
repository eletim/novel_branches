// Isolated real HTTP/browser regression. No production DB, provider or email transport.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chromium} from 'playwright';
import {Store} from '../src/store.mjs';
import {createApp} from '../src/server.mjs';
import {syncNotificationEmail} from '../src/notifications.mjs';
const store=new Store(':memory:');
const alice=store.addUser('issues-alice','Alice','test-alice-password'),bob=store.addUser('issues-bob','Bob','test-bob-password');
syncNotificationEmail(store,alice.id,'alice@example.test',true);
const story=store.createStory(alice.id,{title:'Browser story',chapterTitle:'First chapter',body:'First body'});
const fork=store.fork(bob.id,story.chapterId,{title:'Other continuation',body:'Second body'});
const hidden=store.createStory(alice.id,{title:'Hidden story',chapterTitle:'Hidden chapter',body:'Private home listing'});
store.setStoryVisibility(alice.id,hidden.storyId,{hiddenFromHome:true,expectedRevision:1});
const server=createApp({store,auth:{mode:'local'},basePath:'/novel',secureCookies:false});
server.listen(0,'127.0.0.1');await once(server,'listening');
const home=`http://127.0.0.1:${server.address().port}/novel/`;
const browser=await chromium.launch({...process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}});
const page=await browser.newPage({viewport:{width:390,height:844}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));
async function checkLayouts(name){for(const width of [390,1280]){await page.setViewportSize({width,height:900});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' fits '+width);if(process.env.UI_EVIDENCE_DIR)await page.screenshot({path:process.env.UI_EVIDENCE_DIR+'/issues-'+name+'-'+width+'.png',fullPage:true});}await page.setViewportSize({width:390,height:844});}
async function login(name){await page.goto(home);await page.locator('#username').fill('issues-'+name);await page.locator('#password').fill('test-'+name+'-password');await page.locator('#login button').click();await page.locator('.activity-list').waitFor();}
async function go(hash,selector){await page.goto(home+hash);await page.locator(selector).waitFor();}
try {
 await login('alice');
 assert.equal(await page.locator('.activity-list li').count(),2);
 assert.match(await page.locator('.activity-list').textContent(),/Bob/);
 assert.equal(await page.locator('.activity-list a[href="#chapter/'+fork.chapterId+'"]').count(),1);
 assert.equal(await page.locator('.activity-list').locator('a').filter({hasText:'Hidden chapter'}).count(),0);
 await page.locator('#search [name=view]').selectOption('all');
 await page.waitForFunction(()=>document.querySelectorAll('.activity-list li').length===3);
 assert.equal(await page.locator('.activity-list').locator('a').filter({hasText:'Hidden chapter'}).count(),1);
 await checkLayouts('activity');
 await page.getByRole('link',{name:'通知設定',exact:true}).click();await page.locator('#notification-form').waitFor();
 assert.match(await page.locator('.account-settings').textContent(),/alice@example.test/);await checkLayouts('notifications');
 await page.locator('[name=enabled]').check();await page.locator('#notification-form button').click();
 await page.waitForFunction(()=>document.querySelector('#notification-status')?.textContent.includes('保存'));
 await page.reload();await page.locator('#notification-form').waitFor();assert.equal(await page.locator('[name=enabled]').isChecked(),true);
 await page.locator('[name=enabled]').uncheck();await page.locator('#notification-form button').click();
 await page.waitForFunction(()=>document.querySelector('#notification-status')?.textContent.includes('保存'));
 await go('#story/'+story.storyId,'.toc-list');await page.getByRole('link',{name:'ブランチ一覧',exact:true}).click();await page.locator('.branch-cards').waitFor();
 assert.equal(await page.locator('.branch-cards li').count(),2);await checkLayouts('branches');
 assert.equal(await page.locator('[data-rename="'+story.branchId+'"]').count(),1);
 await page.locator('[data-rename="'+story.branchId+'"]').click();await page.locator('#branch-title').fill('<New route>');await page.locator('#branch-name-form button[type=submit]').click();
 await page.waitForFunction(()=>document.querySelector('.branch-cards')?.textContent.includes('<New route>'));
 assert.equal(await page.locator('.branch-cards new').count(),0);
 page.once('dialog',d=>d.accept());await page.locator('[data-main="'+fork.branchId+'"]').click();
 await page.waitForFunction(id=>!document.querySelector('[data-main="'+id+'"]'),fork.branchId);
 assert.equal(store.story(story.storyId).main_branch_id,fork.branchId);
 await go('#story/'+story.storyId,'.toc-list');assert.equal(await page.locator('.reading-branch').inputValue(),String(fork.branchId));
 await go('#story/'+story.storyId+'?branch='+story.branchId,'.toc-list');assert.equal(await page.locator('.reading-branch').inputValue(),String(story.branchId));
 assert.equal(await page.locator('.toc-list li').count(),1);
 await page.locator('#logout').click();await page.locator('#login').waitFor();await login('bob');
 await go('#notifications','#notification-form');assert.equal(await page.locator('[name=enabled]').isDisabled(),true);
 await go('#branches/'+story.storyId,'.branch-cards');assert.equal(await page.locator('[data-main]').count(),0);assert.equal(await page.locator('[data-rename]').count(),0);
 store.assignStoryManager(story.storyId,bob.id,true);await page.reload();await page.locator('.branch-cards').waitFor();
 assert.equal(await page.locator('[data-rename]').count(),2);assert.equal(await page.locator('[data-main]').count(),1);
 store.assignStoryManager(story.storyId,bob.id,false);await page.reload();await page.locator('.branch-cards').waitFor();
 assert.equal(await page.locator('[data-rename]').count(),0);assert.equal(await page.locator('[data-main]').count(),0);
 assert.deepEqual(errors,[]);
 console.log('PASS: mobile activity, hidden/all views, persisted notifications, branch rename/main switch, preserved route, unauthorized UI');
} finally {await browser.close();await new Promise(r=>server.close(r));store.close();}
