import {AppError} from './store.mjs';
import {addCopyEditor} from './chapter-editors.mjs';

export function migrateBranchComposition(db) {
  const branchColumns=new Set(db.prepare('PRAGMA table_info(branches)').all().map(c=>c.name));
  if(!branchColumns.has('path_revision'))db.exec('ALTER TABLE branches ADD COLUMN path_revision INTEGER NOT NULL DEFAULT 1');
  const chapterColumns=new Set(db.prepare('PRAGMA table_info(chapters)').all().map(c=>c.name));
  for(const [name,type] of Object.entries({source_chapter_id:'INTEGER',source_revision:'INTEGER',source_author_id:'INTEGER',copied_by:'INTEGER REFERENCES users(id)',copied_at:'TEXT'}))
    if(!chapterColumns.has(name))db.exec(`ALTER TABLE chapters ADD COLUMN ${name} ${type}`);
  const existed=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_chapters'").get();
  db.exec(`CREATE TABLE IF NOT EXISTS branch_chapters(branch_id INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,position INTEGER NOT NULL CHECK(position>=0),chapter_id INTEGER NOT NULL REFERENCES chapters(id),PRIMARY KEY(branch_id,position),UNIQUE(branch_id,chapter_id));
    CREATE INDEX IF NOT EXISTS branch_chapters_chapter ON branch_chapters(chapter_id);
    CREATE TABLE IF NOT EXISTS composition_requests(user_id INTEGER NOT NULL REFERENCES users(id),branch_id INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,request_id TEXT NOT NULL,payload TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(user_id,branch_id,request_id));`);
  if(!existed){
    const insert=db.prepare('INSERT INTO branch_chapters(branch_id,position,chapter_id) VALUES(?,?,?)');
    for(const branch of db.prepare('SELECT * FROM branches').all()){
      const path=[],seen=new Set();let id=branch.head_id;
      while(id!==null){
        if(seen.has(id))throw Error('Migration refused: cyclic chapter path');
        seen.add(id);const chapter=db.prepare('SELECT c.*,b.story_id FROM chapters c JOIN branches b ON b.id=c.branch_id WHERE c.id=?').get(id);
        if(!chapter||chapter.story_id!==branch.story_id)throw Error('Migration refused: invalid chapter path');
        path.push(id);id=chapter.parent_id;
      }
      path.reverse().forEach((chapterId,position)=>insert.run(branch.id,position,chapterId));
    }
  }
}
export function pathIds(store,branchId) {
  return store.db.prepare('SELECT chapter_id FROM branch_chapters WHERE branch_id=? ORDER BY position').all(branchId).map(r=>r.chapter_id);
}
// Must be called in the caller's write transaction.
export function replacePath(store,branchId,ids,{bump=true}={}) {
  store.db.prepare('DELETE FROM branch_chapters WHERE branch_id=?').run(branchId);
  const insert=store.db.prepare('INSERT INTO branch_chapters(branch_id,position,chapter_id) VALUES(?,?,?)');
  ids.forEach((id,index)=>insert.run(branchId,index,id));
  store.db.prepare(`UPDATE branches SET head_id=?,path_revision=path_revision+${bump?1:0} WHERE id=?`).run(ids.at(-1)||null,branchId);
}
export function sourcePath(store,chapter,input) {
  let branch;
  if(input.branchId!==undefined){
    if(!Number.isSafeInteger(input.branchId))throw new AppError('経路の指定が不正です。');
    branch=store.db.prepare('SELECT * FROM branches WHERE id=? AND story_id=?').get(input.branchId,chapter.story_id);
    if(!branch||!pathIds(store,branch.id).includes(chapter.id))throw new AppError('この経路に話がありません。',409);
    if(input.expectedPathRevision!==branch.path_revision)throw new AppError('経路が更新されています。最新の目次を確認してください。',409);
  }else{
    branch=store.db.prepare('SELECT b.* FROM branches b JOIN branch_chapters bc ON bc.branch_id=b.id WHERE bc.chapter_id=? ORDER BY (b.id=?) DESC,b.id LIMIT 1').get(chapter.id,chapter.branch_id);
  }
  if(!branch)return [chapter.id];
  const ids=pathIds(store,branch.id);return ids.slice(0,ids.indexOf(chapter.id)+1);
}
export function saveComposition(store,userId,branchId,input) {
  return store.transaction(()=>{
    const branch=store.db.prepare('SELECT * FROM branches WHERE id=?').get(branchId);
    if(!branch)throw new AppError('分岐が見つかりません。',404);
    if(!store.canManageStory(userId,branch.story_id))throw new AppError('構成編集は作品管理者のみ行えます。',403);
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['expectedPathRevision','requestId','entries'].includes(k)))throw new AppError('構成の指定が不正です。');
    if(typeof input.requestId!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.requestId))throw new AppError('保存要求IDが不正です。');
    if(!Number.isSafeInteger(input.expectedPathRevision)||input.expectedPathRevision<1)throw new AppError('構成の版を指定してください。');
    if(!Array.isArray(input.entries)||input.entries.length<1||input.entries.length>1000)throw new AppError('構成は1〜1000話にしてください。');
    const entries=input.entries.map(entry=>{
      if(!entry||typeof entry!=='object'||Array.isArray(entry)||!Number.isSafeInteger(entry.chapterId)||entry.chapterId<1||!['share','copy'].includes(entry.mode)||Object.keys(entry).some(k=>!['chapterId','mode','expectedRevision'].includes(k)))throw new AppError('掲載話の指定が不正です。');
      if(entry.mode==='copy'&&(!Number.isSafeInteger(entry.expectedRevision)||entry.expectedRevision<1))throw new AppError('コピー元の版を指定してください。');
      if(entry.mode==='share'&&entry.expectedRevision!==undefined)throw new AppError('掲載話の指定が不正です。');
      return entry.mode==='copy'?{chapterId:entry.chapterId,mode:'copy',expectedRevision:entry.expectedRevision}:{chapterId:entry.chapterId,mode:'share'};
    });
    const payload=JSON.stringify({expectedPathRevision:input.expectedPathRevision,entries});
    const previous=store.db.prepare('SELECT * FROM composition_requests WHERE user_id=? AND branch_id=? AND request_id=?').get(userId,branchId,input.requestId);
    if(previous){
      if(previous.payload!==payload)throw new AppError('同じ保存要求IDで別の内容は保存できません。',409);
      return {...store.story(branch.story_id,userId),composition_result:JSON.parse(previous.result)};
    }
    if(branch.path_revision!==input.expectedPathRevision)throw new AppError('構成が更新されています。下書きを控え、最新の目次を確認してください。',409);
    const current=pathIds(store,branchId),shared=new Set(),sources=[];
    for(const entry of entries){
      const source=store.db.prepare('SELECT c.*,b.story_id FROM chapters c JOIN branches b ON b.id=c.branch_id WHERE c.id=?').get(entry.chapterId);
      if(!source||source.story_id!==branch.story_id)throw new AppError('この作品の話が見つかりません。',404);
      if(entry.mode==='share'){
        if(!current.includes(source.id)||shared.has(source.id))throw new AppError('現在の掲載話は一度ずつ指定してください。');
        shared.add(source.id);
      }else{
        if(!store.db.prepare('SELECT 1 FROM branch_chapters WHERE chapter_id=? AND branch_id<>? LIMIT 1').get(source.id,branchId))throw new AppError('別の分岐に掲載中の話だけコピーできます。');
        if(source.revision!==entry.expectedRevision)throw new AppError('コピー元の話が更新されています。最新の本文を確認してください。',409);
      }
      sources.push(source);
    }
    const ids=entries.map((entry,index)=>{
      const source=sources[index];if(entry.mode==='share')return source.id;
      const id=store.nextContentId('chapters'),now=new Date().toISOString();
      store.db.prepare('INSERT INTO chapters(id,branch_id,parent_id,title,body,author_id,created_at,updated_at,source_chapter_id,source_revision,source_author_id,copied_by,copied_at) VALUES(?,?,NULL,?,?,?,?,?,?,?,?,?,?)').run(id,branchId,source.title,source.body,source.author_id,now,now,source.id,source.revision,source.author_id,userId,now);
      addCopyEditor(store.db,id,userId);
      return id;
    });
    const changed=JSON.stringify(ids)!==JSON.stringify(current);
    if(changed){replacePath(store,branchId,ids);store.touchStoryMetadata(branch.story_id);}
    const result={branchId,pathRevision:branch.path_revision+(changed?1:0),chapterIds:ids,requestId:input.requestId};
    store.db.prepare('INSERT INTO composition_requests(user_id,branch_id,request_id,payload,result) VALUES(?,?,?,?,?)').run(userId,branchId,input.requestId,payload,JSON.stringify(result));
    return {...store.story(branch.story_id,userId),composition_result:result};
  });
}
