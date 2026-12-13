// Branch publication order is independent of a chapter's historical parent/owner.
export function branchPath(story,branchId) {
  const chapters=new Map(story.chapters.map(c=>[c.id,c]));
  const branch=story.branches.find(b=>b.id===Number(branchId));
  if(Array.isArray(branch?.chapter_ids))return branch.chapter_ids.map(id=>{if(!chapters.has(id))throw Error('話のつながりを確認できません。');return chapters.get(id);});
  const path=[],seen=new Set();let id=branch?.head_id;
  while(id){if(seen.has(id)||!chapters.has(id))throw Error('話のつながりを確認できません。');seen.add(id);const c=chapters.get(id);path.push(c);id=c.parent_id;}
  return path.reverse();
}
export function selectReading(story,branchId,chapterId=0) {
  let branch=story.branches.find(b=>b.id===Number(branchId));
  if(!branch||(chapterId&&!branchPath(story,branch.id).some(c=>c.id===chapterId))){
    const chapter=story.chapters.find(c=>c.id===chapterId);
    branch=story.branches.find(b=>b.id===chapter?.branch_id&&branchPath(story,b.id).some(c=>c.id===chapterId))||story.branches.find(b=>chapterId&&branchPath(story,b.id).some(c=>c.id===chapterId))||story.branches.find(b=>b.id===story.main_branch_id)||story.branches[0];
  }
  const path=branchPath(story,branch?.id),chapter=story.chapters.find(c=>c.id===chapterId);
  if(chapter&&!path.some(c=>c.id===chapterId))return {branch,path:[chapter],orphan:true};
  return {branch,path,orphan:false};
}
export function candidatesFor(story,chapter,branchId) {
  if(!story.branches.some(b=>Array.isArray(b.chapter_ids)))return story.chapters.filter(c=>c.parent_id===chapter.parent_id);
  const selected=selectReading(story,branchId,chapter.id);if(selected.orphan)return [chapter];
  const index=selected.path.findIndex(c=>c.id===chapter.id),previous=index>0?selected.path[index-1].id:null,candidates=new Map([[chapter.id,chapter]]);
  for(const branch of story.branches){const path=branchPath(story,branch.id);for(let i=0;i<path.length;i++)if((i?path[i-1].id:null)===previous)candidates.set(path[i].id,path[i]);}
  return [...candidates.values()];
}
export function branchForCandidate(story,candidate,currentBranchId,currentChapter) {
  if(currentChapter&&story.branches.some(b=>Array.isArray(b.chapter_ids))){
    const path=branchPath(story,currentBranchId),index=path.findIndex(c=>c.id===currentChapter.id),previous=index>0?path[index-1].id:null;
    const matching=story.branches.filter(b=>{const p=branchPath(story,b.id),i=p.findIndex(c=>c.id===candidate.id);return i>=0&&(i?p[i-1].id:null)===previous;});
    return matching.find(b=>b.id===Number(currentBranchId))?.id||matching.find(b=>b.id===candidate.branch_id)?.id||matching[0]?.id;
  }
  if(branchPath(story,currentBranchId).some(c=>c.id===candidate.id))return Number(currentBranchId);
  const own=story.branches.find(b=>b.id===candidate.branch_id);
  if(own&&branchPath(story,own.id).some(c=>c.id===candidate.id))return own.id;
  return story.branches.find(b=>branchPath(story,b.id).some(c=>c.id===candidate.id))?.id;
}

// Legacy reorder keeps its unshared suffix restriction; full composition has its own editor.
export function reorderableChapters(story, branchId) {
  const path=branchPath(story,branchId),shared=new Set();
  for(const branch of story.branches)if(branch.id!==Number(branchId)){
    for(const chapter of branchPath(story,branch.id))shared.add(chapter.id);
    if(branch.fork_chapter_id)shared.add(branch.fork_chapter_id);
  }
  let start=path.length;
  while(start>0&&path[start-1].branch_id===Number(branchId)&&!shared.has(path[start-1].id))start--;
  return path.slice(start);
}
