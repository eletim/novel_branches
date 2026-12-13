import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/store.mjs';
import {notificationSettings} from '../src/notifications.mjs';
test('admin CLI provisions local email only and invalid input preserves prior registration',()=>{
 const dir=mkdtempSync(join(tmpdir(),'notification-cli-')),path=join(dir,'test.db');let store;
 try {
  store=new Store(path);const user=store.addUser('alice','Alice','alice-password'),oidc=store.oidcUser('https://issuer.example.test','subject','OIDC');store.close();store=null;
  const command=(mode,username,input='')=>spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/notification-email.mjs',import.meta.url)),mode,username],{env:{...process.env,DB_PATH:path},input,encoding:'utf8'});
  assert.equal(command('set-verified','alice','alice@example.test\n').status,0);
  assert.equal(command('set-verified','alice','invalid email\n').status,1);
  store=new Store(path);assert.equal(notificationSettings(store,user.id).email,'alice@example.test');store.close();store=null;
  assert.equal(command('set-verified',oidc.username,'oidc@example.test').status,1);
  assert.equal(command('clear','alice').status,0);
  store=new Store(path);assert.deepEqual(notificationSettings(store,user.id),{email:null,emailVerified:false,enabled:false});
 }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
});

test('fresh realm assigns email scope only to web and emits verified property as boolean in ID token',async()=>{
 const {readFileSync}=await import('node:fs');
 const realm=JSON.parse(readFileSync(new URL('../deploy/keycloak/novel-branches-realm.json',import.meta.url),'utf8'));
 assert.ok(realm.clients.find(c=>c.clientId==='novel-web').optionalClientScopes.includes('email'));
 assert.ok(!realm.clients.find(c=>c.clientId==='novel-mcp').optionalClientScopes.includes('email'));
 const scope=realm.clientScopes.find(c=>c.name==='email'),verified=scope.protocolMappers.find(m=>m.config['claim.name']==='email_verified');
 assert.equal(verified.config['user.attribute'],'emailVerified');assert.equal(verified.config['jsonType.label'],'boolean');
 for(const mapper of scope.protocolMappers){assert.equal(mapper.config['id.token.claim'],'true');assert.equal(mapper.config['access.token.claim'],'false');}
});
