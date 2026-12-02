import type { AiBlocks } from '@/lib/aiRawNotes';
import { formatClock } from '@/lib/format';

export interface LiveNote {
  id: string;
  timestampSeconds: number;
  text: string;
  important: boolean;
}

export interface LiveNotesDocument {
  version: number;
  meetingStartedAtMs: number;
  updatedAt: string;
  notes: LiveNote[];
  rawMarkdown?: string;
  editorBlocks?: unknown[];
  /** Lines the AI wrote into the notes ("Write live notes into my notes"),
   * by block id. Editing one makes it the user's. */
  aiBlocks?: AiBlocks;
  /** Live notes already written into the notes, so a deleted one stays gone. */
  aiEntries?: string[];
}

export const LIVE_NOTES_FALLBACK_KEY = 'meetily.liveNotes.current';
export const LIVE_NOTES_FALLBACK_FOLDER_KEY = 'meetily.liveNotes.currentFolder';

export function createEmptyLiveNotesDocument(meetingStartedAtMs = Date.now()): LiveNotesDocument {
  return {
    version: 1,
    // Callers pass `Date.now() - duration * 1000` with a fractional
    // duration; the backend stores whole milliseconds.
    meetingStartedAtMs: Math.round(meetingStartedAtMs),
    updatedAt: new Date().toISOString(),
    notes: [createLiveNote(0)],
  };
}

export function formatNoteTimestamp(seconds: number): string {
  return formatClock(seconds);
}

export function createLiveNote(timestampSeconds: number): LiveNote {
  const randomId = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { id: randomId, timestampSeconds, text: '', important: false };
}

type EditorBlock = { id?: unknown; children?: unknown[] };

function blocksOf(document: LiveNotesDocument): EditorBlock[] {
  if (Array.isArray(document.editorBlocks) && document.editorBlocks.length > 0) {
    return document.editorBlocks as EditorBlock[];
  }
  // What the editor shows for a document without blocks (BlockNotesEditor).
  return document.notes
    .filter((note) => note.text.trim())
    .map((note) => ({ id: note.id, type: 'bulletListItem', content: note.text }));
}

function markdownOf(notes: LiveNote[]): string {
  return notes.filter((note) => note.text.trim()).map((note) => `- ${note.text}`).join('\n');
}

/**
 * The meeting's notes when the live notes are attached at the end of a
 * recording and the meeting's own document is newer than them. A document
 * that already holds the live notes (it was edited after they were attached)
 * is kept as it is. One that does not was typed into while the meeting was
 * finishing, before the live notes reached it: keeping it alone would drop
 * every note taken during the meeting, so both are kept, live notes first.
 */
export function notesKeptAtHandoff(meeting: LiveNotesDocument, live: LiveNotesDocument): LiveNotesDocument {
  const meetingIds = new Set(meeting.notes.map((note) => note.id));
  if (!live.notes.some((note) => note.text.trim() && !meetingIds.has(note.id))) return meeting;

  const liveIds = new Set([
    ...live.notes.map((note) => note.id),
    ...blocksOf(live).map((block) => block.id).filter((id): id is string => typeof id === 'string'),
  ]);
  const overlaps = meeting.notes.some((note) => liveIds.has(note.id));
  const extraNotes = meeting.notes.filter((note) => note.text.trim() && !liveIds.has(note.id));
  const extraIds = new Set(extraNotes.map((note) => note.id));
  const extraBlocks = blocksOf(meeting).filter((block) => (
    typeof block.id === 'string' && !liveIds.has(block.id)
    && (extraIds.has(block.id) || (Array.isArray(block.children) && block.children.length > 0))
  ));
  const liveMarkdown = live.rawMarkdown?.trim() || markdownOf(live.notes);
  const meetingMarkdown = overlaps ? markdownOf(extraNotes) : meeting.rawMarkdown?.trim() || markdownOf(extraNotes);
  const hasMarkdown = Boolean(live.rawMarkdown?.trim() || meeting.rawMarkdown?.trim());
  const aiBlocks = live.aiBlocks || meeting.aiBlocks ? { ...meeting.aiBlocks, ...live.aiBlocks } : undefined;
  const aiEntries = live.aiEntries || meeting.aiEntries
    ? [...new Set([...(live.aiEntries ?? []), ...(meeting.aiEntries ?? [])])]
    : undefined;

  return {
    ...live,
    version: Math.max(live.version, meeting.version),
    updatedAt: new Date(Math.max(Date.now(), Date.parse(meeting.updatedAt) + 1 || 0)).toISOString(),
    notes: [...live.notes, ...extraNotes],
    editorBlocks: [...blocksOf(live), ...extraBlocks],
    rawMarkdown: hasMarkdown ? [liveMarkdown, meetingMarkdown].filter(Boolean).join('\n\n') : undefined,
    aiBlocks,
    aiEntries,
  };
}

/**
 * The user's own notes, in markdown, passed to the summarizer as the anchor
 * that the enhanced bullet notes build on. The backend wraps this in
 * `<my_notes>` and merges it with the transcript.
 */
export function buildLiveNotesSummaryContext(document: LiveNotesDocument | null): string {
  if (!document) return '';
  const rawMarkdown = document.rawMarkdown?.trim();
  if (!rawMarkdown && !document.notes.some((note) => note.text.length > 0)) return '';
  const notes = document.notes
    .filter((note) => note.text.length > 0)
    .map((note) => `[${formatNoteTimestamp(note.timestampSeconds)}]${note.important ? ' IMPORTANT' : ''}\n${note.text}`)
    .join('\n\n');
  return rawMarkdown || notes;
}
