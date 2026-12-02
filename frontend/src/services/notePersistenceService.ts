import { invoke } from '@tauri-apps/api/core';
import type { SaveFeedbackState } from '@/components/ui/status-feedback';
import {
  LIVE_NOTES_FALLBACK_FOLDER_KEY,
  LIVE_NOTES_FALLBACK_KEY,
  type LiveNotesDocument,
} from '@/lib/liveNotes';

export type NoteDocumentTarget =
  | { kind: 'meeting'; meetingId: string }
  | { kind: 'live'; sessionId: string; folderPath: string };

export type NoteLoadState = 'idle' | 'loading' | 'ready' | 'error';

export interface NotePersistenceSnapshot {
  target: NoteDocumentTarget;
  document: LiveNotesDocument | null;
  loadState: NoteLoadState;
  saveState: SaveFeedbackState;
  revision: number;
  acknowledgedRevision: number;
  loadError: unknown | null;
  saveError: unknown | null;
}

interface DraftEnvelope {
  revision: number;
  acknowledgedRevision: number;
  document: LiveNotesDocument;
}

interface NoteEntry extends NotePersistenceSnapshot {
  listeners: Set<() => void>;
  loadedFallback: boolean;
  saveTimer: ReturnType<typeof setTimeout> | null;
  writePromise: Promise<void> | null;
  loadRequest: number;
  draftPersistPending: boolean;
}

export interface NotePersistenceDependencies {
  storage?: DraftStorage;
  load?: (target: NoteDocumentTarget) => Promise<LiveNotesDocument | null>;
  save?: (target: NoteDocumentTarget, document: LiveNotesDocument) => Promise<void>;
  debounceMs?: number;
}

export interface LoadNotesOptions {
  createEmpty?: () => LiveNotesDocument;
}

export interface FlushNotesScope {
  meetingId?: string;
  sessionId?: string;
}

const DRAFT_KEY_PREFIX = 'meetily.notes.draft.v2';

export function meetingNotesTarget(meetingId: string): NoteDocumentTarget {
  return { kind: 'meeting', meetingId };
}

export function liveNotesTarget(folderPath: string): NoteDocumentTarget {
  return { kind: 'live', sessionId: folderPath, folderPath };
}

export function noteDocumentId(target: NoteDocumentTarget): string {
  return target.kind === 'meeting'
    ? `meeting:${target.meetingId}`
    : `live:${target.sessionId}`;
}

function draftKey(target: NoteDocumentTarget): string {
  return `${DRAFT_KEY_PREFIX}.${encodeURIComponent(noteDocumentId(target))}`;
}

/** Where crash-recovery drafts live. `key`/`length` (localStorage has them) let
 * saved drafts be found and dropped. */
type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'key' | 'length'>>;

function browserStorage(): DraftStorage | undefined {
  return typeof localStorage === 'undefined' ? undefined : localStorage;
}

function isLiveNotesDocument(value: unknown): value is LiveNotesDocument {
  if (!value || typeof value !== 'object') return false;
  const document = value as Partial<LiveNotesDocument>;
  return Number.isFinite(document.version)
    && Number.isFinite(document.meetingStartedAtMs)
    && typeof document.updatedAt === 'string'
    && Array.isArray(document.notes)
    && document.notes.every((note) => Boolean(note)
      && typeof note.id === 'string'
      && Number.isFinite(note.timestampSeconds)
      && typeof note.text === 'string'
      && (note.important === undefined || typeof note.important === 'boolean'))
    && (document.rawMarkdown === undefined || typeof document.rawMarkdown === 'string')
    && (document.editorBlocks === undefined || Array.isArray(document.editorBlocks));
}

async function loadFromTauri(target: NoteDocumentTarget): Promise<LiveNotesDocument | null> {
  return target.kind === 'meeting'
    ? invoke<LiveNotesDocument | null>('get_meeting_live_notes', { meetingId: target.meetingId })
    : invoke<LiveNotesDocument | null>('load_live_notes', { folderPath: target.folderPath });
}

async function saveToTauri(target: NoteDocumentTarget, document: LiveNotesDocument): Promise<void> {
  if (target.kind === 'meeting') {
    await invoke('save_meeting_live_notes', { meetingId: target.meetingId, document });
    return;
  }
  await invoke('save_live_notes', { folderPath: target.folderPath, document });
}

export class NotePersistenceService {
  private readonly entries = new Map<string, NoteEntry>();
  /** Documents of deleted meetings (forgetNotes): never written again. */
  private readonly forgotten = new Set<string>();
  private readonly storage?: DraftStorage;
  private readonly loadDocument: (target: NoteDocumentTarget) => Promise<LiveNotesDocument | null>;
  private readonly saveDocument: (target: NoteDocumentTarget, document: LiveNotesDocument) => Promise<void>;
  private readonly debounceMs: number;

  constructor(dependencies: NotePersistenceDependencies = {}) {
    this.storage = dependencies.storage ?? browserStorage();
    this.loadDocument = dependencies.load ?? loadFromTauri;
    this.saveDocument = dependencies.save ?? saveToTauri;
    this.debounceMs = dependencies.debounceMs ?? 200;
    // Drafts of notes that reached disk used to be kept forever, one per
    // meeting, until localStorage filled up.
    this.dropSavedDrafts();
  }

  getSnapshot = (target: NoteDocumentTarget): NotePersistenceSnapshot => this.entry(target);

  subscribeNotes = (target: NoteDocumentTarget, listener: () => void): (() => void) => {
    const entry = this.entry(target);
    entry.listeners.add(listener);
    return () => entry.listeners.delete(listener);
  };

  loadNotes = async (
    target: NoteDocumentTarget,
    options: LoadNotesOptions = {},
  ): Promise<NotePersistenceSnapshot> => {
    const entry = this.entry(target);
    const loadRequest = ++entry.loadRequest;
    const revisionAtStart = entry.revision;
    const hadPendingDraftAtStart = entry.revision > entry.acknowledgedRevision
      || entry.writePromise !== null
      || entry.saveTimer !== null;
    entry.loadState = 'loading';
    entry.loadError = null;
    this.emit(entry);

    try {
      const stored = await this.loadDocument(target);
      if (loadRequest !== entry.loadRequest) return entry;
      if (stored !== null && !isLiveNotesDocument(stored)) {
        throw new Error('Stored notes document is invalid');
      }
      const hasNewerDraft = hadPendingDraftAtStart
        || entry.revision !== revisionAtStart
        || entry.revision > entry.acknowledgedRevision;
      if (!hasNewerDraft) {
        entry.document = stored ?? options.createEmpty?.() ?? null;
        if (stored) {
          entry.revision = Math.max(1, entry.revision);
          entry.acknowledgedRevision = entry.revision;
          entry.saveState = 'saved';
          this.persistDraft(entry);
        }
      }
      entry.loadState = 'ready';
      entry.loadError = null;
    } catch (error) {
      if (loadRequest !== entry.loadRequest) return entry;
      entry.loadState = 'error';
      entry.loadError = error;
    }
    this.emit(entry);
    return entry;
  };

  saveNotes = (target: NoteDocumentTarget, document: LiveNotesDocument): number => {
    // A deleted meeting's page can still be open; what is typed there has no
    // meeting to go to, and a save that can only fail would block every flush.
    if (this.forgotten.has(noteDocumentId(target))) return this.entry(target).revision;
    const entry = this.entry(target);
    entry.document = document;
    entry.revision += 1;
    entry.saveError = null;
    entry.saveState = entry.writePromise ? 'saving' : 'unsaved';
    this.persistDraft(entry);
    this.emit(entry);
    if (entry.saveTimer) clearTimeout(entry.saveTimer);
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = null;
      void this.drainWrites(entry).catch(() => {});
    }, this.debounceMs);
    return entry.revision;
  };

  retryNotes = async (target: NoteDocumentTarget): Promise<void> => {
    const entry = this.entry(target);
    entry.saveError = null;
    await this.flushEntry(entry);
  };

  flushNotes = async (scope?: FlushNotesScope | NoteDocumentTarget): Promise<void> => {
    // A document named by the scope may only exist as a crash draft (the app
    // quit before it was written); restore it so it is written too.
    for (const target of this.scopeTargets(scope)) {
      if (!this.entries.has(noteDocumentId(target)) && this.hasDraft(target)) this.entry(target);
    }
    const matching = [...this.entries.values()].filter((entry) => this.matches(entry.target, scope));
    const results = await Promise.allSettled(matching.map((entry) => this.flushEntry(entry)));
    // An unscoped flush is the one navigation waits on. It still tries every
    // unsaved document, but only one on screen (something subscribed to it)
    // can block leaving: a document whose save fails for good after its page
    // closed (its folder removed, say) would otherwise block every navigation
    // until restart. It keeps its draft and error state; a scoped flush or a
    // new edit retries it.
    const failed = results.find((result, index): result is PromiseRejectedResult => (
      result.status === 'rejected' && (scope !== undefined || matching[index].listeners.size > 0)
    ));
    if (failed) throw failed.reason;
  };

  /**
   * Drops everything held for a deleted meeting's notes: the in-memory entry,
   * any pending save, and the recovery draft in storage. Without this a later
   * flush (on navigation) would try to save notes for a meeting that no longer
   * exists, and a stale draft could reappear. Later saves to it are ignored.
   */
  forgetNotes = (scope: FlushNotesScope | NoteDocumentTarget): void => {
    for (const target of this.scopeTargets(scope)) this.forgotten.add(noteDocumentId(target));
    for (const [id, entry] of [...this.entries.entries()]) {
      if (!this.matches(entry.target, scope)) continue;
      this.forgotten.add(id);
      if (entry.saveTimer) {
        clearTimeout(entry.saveTimer);
        entry.saveTimer = null;
      }
      // Nothing left to write, so an in-flight drain stops after this write.
      entry.acknowledgedRevision = entry.revision;
      entry.draftPersistPending = false;
      this.entries.delete(id);
      this.removeDraft(entry.target);
    }
    if ('kind' in scope) this.removeDraft(scope);
    else if (scope.meetingId) this.removeDraft(meetingNotesTarget(scope.meetingId));
  };

  /** The documents a flush scope names outright (a session's folder is its id). */
  private scopeTargets(scope?: FlushNotesScope | NoteDocumentTarget): NoteDocumentTarget[] {
    if (!scope) return [];
    if ('kind' in scope) return [scope];
    const targets: NoteDocumentTarget[] = [];
    if (scope.meetingId) targets.push(meetingNotesTarget(scope.meetingId));
    if (scope.sessionId) targets.push(liveNotesTarget(scope.sessionId));
    return targets;
  }

  private hasDraft(target: NoteDocumentTarget): boolean {
    try {
      return Boolean(this.storage?.getItem(draftKey(target)));
    } catch {
      return false;
    }
  }

  private removeDraft(target: NoteDocumentTarget): void {
    try {
      this.storage?.removeItem(draftKey(target));
    } catch {
      // Storage being unavailable leaves nothing to clean up.
    }
  }

  private entry(target: NoteDocumentTarget): NoteEntry {
    const id = noteDocumentId(target);
    const current = this.entries.get(id);
    if (current) return current;

    const entry: NoteEntry = {
      target,
      document: null,
      loadState: 'idle',
      saveState: 'saved',
      revision: 0,
      acknowledgedRevision: 0,
      loadError: null,
      saveError: null,
      listeners: new Set(),
      loadedFallback: false,
      saveTimer: null,
      writePromise: null,
      loadRequest: 0,
      draftPersistPending: false,
    };
    this.entries.set(id, entry);
    this.restoreDraft(entry);
    return entry;
  }

  private restoreDraft(entry: NoteEntry): void {
    if (entry.loadedFallback || !this.storage) return;
    entry.loadedFallback = true;
    try {
      let raw = this.storage.getItem(draftKey(entry.target));
      if (!raw && entry.target.kind === 'live'
        && this.storage.getItem(LIVE_NOTES_FALLBACK_FOLDER_KEY) === entry.target.folderPath) {
        const legacy = this.storage.getItem(LIVE_NOTES_FALLBACK_KEY);
        if (legacy) {
          raw = JSON.stringify({ revision: 1, acknowledgedRevision: 0, document: JSON.parse(legacy) });
          this.storage.setItem(draftKey(entry.target), raw);
          this.storage.removeItem(LIVE_NOTES_FALLBACK_KEY);
          this.storage.removeItem(LIVE_NOTES_FALLBACK_FOLDER_KEY);
        }
      }
      if (!raw) return;
      const draft = JSON.parse(raw) as DraftEnvelope;
      if (!isLiveNotesDocument(draft.document)
        || !Number.isFinite(draft.revision)
        || draft.revision < 0
        || !Number.isFinite(draft.acknowledgedRevision ?? 0)) return;
      entry.document = draft.document;
      entry.revision = draft.revision;
      entry.acknowledgedRevision = Math.min(draft.acknowledgedRevision ?? 0, draft.revision);
      entry.saveState = entry.revision > entry.acknowledgedRevision ? 'unsaved' : 'saved';
    } catch {
      // A corrupt recovery draft must not prevent loading the authoritative copy.
    }
  }

  /**
   * Keeps the crash-recovery copy in step with the document: written while a
   * revision is not on disk yet, removed once it is. The copy is a safety net
   * only; failing to write it never fails a save (a full localStorage must
   * not stop navigation or the end of a recording).
   */
  private persistDraft(entry: NoteEntry): boolean {
    if (!this.storage || !entry.document) {
      entry.draftPersistPending = false;
      return true;
    }
    const key = draftKey(entry.target);
    if (entry.revision <= entry.acknowledgedRevision) {
      try {
        this.storage.removeItem(key);
      } catch {
        // Nothing to protect: the notes are on disk.
      }
      entry.draftPersistPending = false;
      return true;
    }
    const envelope: DraftEnvelope = {
      revision: entry.revision,
      acknowledgedRevision: entry.acknowledgedRevision,
      document: entry.document,
    };
    const raw = JSON.stringify(envelope);
    try {
      this.storage.setItem(key, raw);
      entry.draftPersistPending = false;
      return true;
    } catch {
      // Usually a full localStorage: make room by dropping drafts already on
      // disk, then try once more.
      this.dropSavedDrafts();
      try {
        this.storage.setItem(key, raw);
        entry.draftPersistPending = false;
        return true;
      } catch (error) {
        entry.draftPersistPending = true;
        console.warn('Could not keep a crash copy of the notes; they are still saved to disk:', error);
        return false;
      }
    }
  }

  /** Removes drafts whose notes are already on disk (and unreadable ones). */
  private dropSavedDrafts(): void {
    const storage = this.storage;
    if (!storage?.key || typeof storage.length !== 'number') return;
    const unsavedInMemory = new Set(
      [...this.entries.values()]
        .filter((entry) => entry.revision > entry.acknowledgedRevision)
        .map((entry) => draftKey(entry.target)),
    );
    try {
      const keys: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key?.startsWith(`${DRAFT_KEY_PREFIX}.`) && !unsavedInMemory.has(key)) keys.push(key);
      }
      for (const key of keys) {
        let saved = true;
        try {
          const draft = JSON.parse(storage.getItem(key) ?? 'null') as DraftEnvelope | null;
          saved = !draft || !Number.isFinite(draft.revision)
            || draft.revision <= (draft.acknowledgedRevision ?? 0);
        } catch {
          saved = true;
        }
        if (saved) storage.removeItem(key);
      }
    } catch {
      // Storage unavailable: nothing to clean.
    }
  }

  private async startWrite(entry: NoteEntry): Promise<void> {
    if (entry.writePromise) return entry.writePromise;
    if (!entry.document || entry.revision <= entry.acknowledgedRevision) return;
    if (entry.saveTimer) {
      clearTimeout(entry.saveTimer);
      entry.saveTimer = null;
    }

    const revision = entry.revision;
    const document = entry.document;
    entry.saveState = 'saving';
    entry.saveError = null;
    this.emit(entry);

    const write = this.saveDocument(entry.target, document)
      .then(() => {
        entry.acknowledgedRevision = Math.max(entry.acknowledgedRevision, revision);
        entry.saveState = entry.revision === entry.acknowledgedRevision ? 'saved' : 'unsaved';
        this.persistDraft(entry);
      })
      .catch((error) => {
        entry.saveError = error;
        entry.saveState = 'error';
        throw error;
      })
      .finally(() => {
        entry.writePromise = null;
        this.emit(entry);
      });
    entry.writePromise = write;
    return write;
  }

  private async flushEntry(entry: NoteEntry): Promise<void> {
    if (entry.saveTimer) {
      clearTimeout(entry.saveTimer);
      entry.saveTimer = null;
    }
    await this.drainWrites(entry);
    // The notes are on disk now; a crash copy that could not be written
    // doesn't matter any more and must not fail the flush.
    if (entry.draftPersistPending) this.persistDraft(entry);
    if (entry.revision === entry.acknowledgedRevision) entry.saveState = 'saved';
    this.emit(entry);
  }

  private async drainWrites(entry: NoteEntry): Promise<void> {
    while (entry.revision > entry.acknowledgedRevision) await this.startWrite(entry);
  }

  private matches(target: NoteDocumentTarget, scope?: FlushNotesScope | NoteDocumentTarget): boolean {
    if (!scope) return true;
    if ('kind' in scope) return noteDocumentId(target) === noteDocumentId(scope);
    if (target.kind === 'meeting') {
      if (scope.meetingId) return target.meetingId === scope.meetingId;
      return !scope.sessionId;
    }
    if (scope.sessionId) return target.sessionId === scope.sessionId;
    return !scope.meetingId;
  }

  private emit(entry: NoteEntry): void {
    entry.listeners.forEach((listener) => listener());
  }
}

export const notePersistenceService = new NotePersistenceService();

export const loadNotes = notePersistenceService.loadNotes;
export const subscribeNotes = notePersistenceService.subscribeNotes;
export const saveNotes = notePersistenceService.saveNotes;
export const retryNotes = notePersistenceService.retryNotes;
export const flushNotes = notePersistenceService.flushNotes;
export const forgetNotes = notePersistenceService.forgetNotes;
