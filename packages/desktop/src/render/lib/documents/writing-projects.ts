export const writingStages = [
  ['draft', '草稿'], ['review', '修订'], ['done', '完成'],
] as const;

export type WritingStage = typeof writingStages[number][0];
export interface WritingChapter {
  documentId: string;
  stage: WritingStage;
}
export interface WritingProject {
  id: string;
  name: string;
  chapters: WritingChapter[];
}

export const writingProjectsKey = (workspace: string): string => `writing-projects-v1:${workspace}`;

function isChapter(value: unknown): value is WritingChapter {
  const chapter = value as Partial<WritingChapter> | null;
  return Boolean(chapter && typeof chapter.documentId === 'string' && chapter.documentId &&
    writingStages.some(([stage]) => chapter.stage === stage));
}

function isProject(value: unknown): value is WritingProject {
  const project = value as Partial<WritingProject> | null;
  return Boolean(project && typeof project.id === 'string' && project.id &&
    typeof project.name === 'string' && project.name.trim() && project.name.length <= 100 &&
    Array.isArray(project.chapters) && project.chapters.every(isChapter));
}

export function readWritingProjects(workspace: string): WritingProject[] {
  const raw = localStorage.getItem(writingProjectsKey(workspace));
  if (raw === null) return [];
  const stored: unknown = JSON.parse(raw);
  if (!Array.isArray(stored) || !stored.every(isProject)) throw new Error('写作项目数据无法读取');
  return stored;
}

export function updateWritingProjects(workspace: string, edit: (projects: WritingProject[]) => WritingProject[]): WritingProject[] {
  const next = edit(readWritingProjects(workspace));
  if (next.length > 120 || next.some((entry) => entry.chapters.length > 600)) {
    throw new Error('当前设备的写作项目数量已达上限');
  }
  localStorage.setItem(writingProjectsKey(workspace), JSON.stringify(next));
  return next;
}
