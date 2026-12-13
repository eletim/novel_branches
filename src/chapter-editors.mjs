import { AppError } from './store.mjs';

export function migrateEditors(db) {
  const columns=new Set(db.prepare('PRAGMA table_info(chapters)').all().map(c=>c.name));
  if(!columns.has('editor_revision'))db.exec('ALTER TABLE chapters ADD COLUMN editor_revision INTEGER NOT NULL DEFAULT 1');
  db.exec(`CREATE TABLE IF NOT EXISTS chapter_editors(chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,user_id INTEGER NOT NULL REFERENCES users(id),PRIMARY KEY(chapter_id,user_id));
    CREATE INDEX IF NOT EXISTS chapter_editors_user ON chapter_editors(user_id,chapter_id);`);
}
export function canEditChapter(store,userId,chapter) {
  return !!userId&&(chapter.author_id===userId||!!store.db.prepare('SELECT 1 FROM chapter_editors WHERE chapter_id=? AND user_id=?').get(chapter.id,userId));
}
export function chapterEditors(store,chapterId) {
  return store.db.prepare('SELECT u.id,u.username,u.display_name FROM chapter_editors e JOIN users u ON u.id=e.user_id JOIN chapters c ON c.id=e.chapter_id WHERE e.chapter_id=? AND e.user_id<>c.author_id ORDER BY u.id').all(chapterId);
}
export function addCopyEditor(db,chapterId,userId) {
  const chapter=db.prepare('SELECT author_id FROM chapters WHERE id=?').get(chapterId);
  if(!chapter)throw new AppError('話が見つかりません。',404);
  if(chapter.author_id!==userId)db.prepare('INSERT OR IGNORE INTO chapter_editors(chapter_id,user_id) VALUES(?,?)').run(chapterId,userId);
}
export function editorSettings(store,userId,chapterId) {
  const chapter=store.db.prepare('SELECT author_id,editor_revision FROM chapters WHERE id=?').get(chapterId);
  if(!chapter)throw new AppError('話が見つかりません。',404);
  return {editors:chapterEditors(store,chapterId),editorRevision:chapter.editor_revision,canManage:chapter.author_id===userId};
}
export function updateEditors(store,userId,chapterId,input) {
  return store.transaction(()=>{
    const chapter=store.db.prepare('SELECT author_id,editor_revision FROM chapters WHERE id=?').get(chapterId);
    if(!chapter)throw new AppError('話が見つかりません。',404);
    if(chapter.author_id!==userId)throw new AppError('編集者を追加・解除できるのは、この話の作者だけです。',403);
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['username','userId','grant','expectedEditorRevision'].includes(k))||typeof input.grant!=='boolean'||('username' in input)===('userId' in input))throw new AppError('編集者の指定が不正です。');
    if(!Number.isSafeInteger(input.expectedEditorRevision)||input.expectedEditorRevision<1)throw new AppError('編集者一覧の版を指定してください。');
    if(input.expectedEditorRevision!==chapter.editor_revision)throw new AppError('編集者一覧が変更されています。最新の一覧を読み直してください。',409);
    let target;
    if('username' in input) {
      if(typeof input.username!=='string'||input.username.length>200||!input.username.trim())throw new AppError('ユーザー名を入力してください。');
      target=store.db.prepare('SELECT id FROM users WHERE username=?').get(input.username.trim());
    } else {
      if(!Number.isSafeInteger(input.userId)||input.userId<1)throw new AppError('ユーザーIDが不正です。');
      target=store.user(input.userId);
    }
    if(!target)throw new AppError('ユーザーが見つかりません。',404);
    if(target.id===chapter.author_id)throw new AppError('作者は常に編集できます。編集者への重複登録や解除はできません。');
    const changed=input.grant?store.db.prepare('INSERT OR IGNORE INTO chapter_editors(chapter_id,user_id) VALUES(?,?)').run(chapterId,target.id):store.db.prepare('DELETE FROM chapter_editors WHERE chapter_id=? AND user_id=?').run(chapterId,target.id);
    if(changed.changes)store.db.prepare('UPDATE chapters SET editor_revision=editor_revision+1 WHERE id=?').run(chapterId);
    return editorSettings(store,userId,chapterId);
  });
}

export function editorCandidates(store,userId,chapterId,query='') {
  const chapter=store.db.prepare('SELECT author_id FROM chapters WHERE id=?').get(chapterId);
  if(!chapter)throw new AppError('話が見つかりません。',404);
  if(chapter.author_id!==userId)throw new AppError('編集者を検索できるのは、この話の作者だけです。',403);
  if(typeof query!=='string'||query.length>200)throw new AppError('検索語は200文字以内で入力してください。');
  const q=query.trim();
  return {users:store.db.prepare(`SELECT u.id,u.username,u.display_name FROM users u WHERE u.id<>? AND NOT EXISTS(SELECT 1 FROM chapter_editors e WHERE e.chapter_id=? AND e.user_id=u.id) AND (instr(u.display_name,?)>0 OR instr(u.username,?)>0) ORDER BY u.display_name,u.id LIMIT 20`).all(chapter.author_id,chapterId,q,q)};
}
