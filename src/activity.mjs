// Latest chapter updates; a shared chapter appears only once, with its own author.
export function recentActivity(store,{includeHidden=false,limit=10}={}) {
  limit=Math.max(1,Math.min(50,Math.trunc(Number(limit))||10));
  return store.db.prepare(`SELECT c.id,c.title,c.updated_at,c.created_at,b.story_id,s.title story_title,u.display_name author
    FROM chapters c JOIN branches b ON b.id=c.branch_id JOIN stories s ON s.id=b.story_id JOIN users u ON u.id=c.author_id
    WHERE (? OR s.hidden_from_home=0)
    ORDER BY COALESCE(c.updated_at,c.created_at) DESC,c.id DESC LIMIT ?`).all(includeHidden?1:0,limit);
}
