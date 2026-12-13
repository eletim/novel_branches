import { Store } from '../src/store.mjs';
import { syncNotificationEmail } from '../src/notifications.mjs';
// This administrator-only CLI must target the intended DB_PATH explicitly.
const [command,username]=process.argv.slice(2);
if(!['set-verified','clear'].includes(command)||!username||!process.env.DB_PATH) {
  console.error('Usage: DB_PATH=... node scripts/notification-email.mjs set-verified|clear USERNAME\nset-verified: independently verify ownership, then supply the address on stdin.');process.exit(1);
}
const store=new Store();
try {
  const user=store.db.prepare('SELECT id FROM users WHERE username=?').get(username);
  if(!user)throw Error('User not found');
  if(store.db.prepare('SELECT 1 FROM oidc_identities WHERE user_id=?').get(user.id))throw Error('OIDC email must be managed at the identity provider');
  let email='';
  if(command==='set-verified')for await(const chunk of process.stdin){email+=chunk;if(email.length>256)throw Error('Address too long');}
  store.transaction(()=>{
    const result=syncNotificationEmail(store,user.id,command==='clear'?null:email.trim(),command==='set-verified');
    if(command==='set-verified'&&!result.emailVerified)throw Error('Invalid address');
  });
  console.log('Email registration updated; new/changed addresses require user opt-in.');
} catch(e) {console.error(e.message);process.exitCode=1;}
finally{store.close();}
