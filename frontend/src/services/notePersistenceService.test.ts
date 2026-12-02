import { describe, expect, it } from 'bun:test';
import type { LiveNotesDocument } from '@/lib/liveNotes';
import {
  liveNotesTarget,
  meetingNotesTarget,
  noteDocumentId,
  NotePersistenceService,
} from './notePersistenceService';

function document(text: string): LiveNotesDocument {
  return {
    version: 2,
    meetingStartedAtMs: 1,
    updatedAt: text,
    notes: [{ id: 'note', timestampSeconds: 0, text, important: false }],
    rawMarkdown: text,
  };
}

function memoryStorage(capacity = Infinity) {
  const values = new Map<string, string>();
  const used = () => [...values].reduce((total, [key, value]) => total + key.length + value.length, 0);
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      const previous = values.get(key);
      const next = used() - (previous === undefined ? 0 : key.length + previous.length) + key.length + value.length;
      if (next > capacity) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      values.set(key, value);
    },
    removeItem: (key: string) => { values.delete(key); },
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
  };
}

const DRAFT_PREFIX = 'meetily.notes.draft.v2.';

function draftEnvelope(text: string, revision: number, acknowledgedRevision: number): string {
  return JSON.stringify({ revision, acknowledgedRevision, document: document(text) });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(predicate()).toBe(true);
}

describe('NotePersistenceService', () => {
  it('serializes overlapping writes and only marks the latest acknowledged revision saved', async () => {
    const writes: Array<{ value: LiveNotesDocument; result: ReturnType<typeof deferred<void>> }> = [];
    const service = new NotePersistenceService({
      storage: memoryStorage(),
      debounceMs: 60_000,
      save: async (_target, value) => {
        const result = deferred<void>();
        writes.push({ value, result });
        await result.promise;
      },
    });
    const target = meetingNotesTarget('one');

    service.saveNotes(target, document('first'));
    const flushing = service.flushNotes(target);
    await Promise.resolve();
    expect(writes.map(({ value }) => value.rawMarkdown)).toEqual(['first']);

    service.saveNotes(target, document('latest'));
    expect(service.getSnapshot(target).saveState).toBe('saving');
    writes[0].result.resolve();
    while (writes.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(service.getSnapshot(target).saveState).not.toBe('saved');
    expect(writes.map(({ value }) => value.rawMarkdown)).toEqual(['first', 'latest']);

    writes[1].result.resolve();
    await flushing;
    expect(service.getSnapshot(target).acknowledgedRevision).toBe(2);
    expect(service.getSnapshot(target).saveState).toBe('saved');
  });

  it('keeps a rejected save as a durable draft and retries the latest revision', async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const service = new NotePersistenceService({
      storage,
      debounceMs: 60_000,
      save: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('disk unavailable');
      },
    });
    const target = liveNotesTarget('/meeting/one');
    service.saveNotes(target, document('recover me'));

    await expect(service.flushNotes(target)).rejects.toThrow('disk unavailable');
    expect(service.getSnapshot(target).saveState).toBe('error');
    expect([...storage.values.values()].join('')).toContain('recover me');

    await service.retryNotes(target);
    expect(attempts).toBe(2);
    expect(service.getSnapshot(target).saveState).toBe('saved');
  });

  it('drains a newer revision after an overlapping autosave without an explicit flush', async () => {
    const writes: Array<{ value: LiveNotesDocument; result: ReturnType<typeof deferred<void>> }> = [];
    const service = new NotePersistenceService({
      storage: memoryStorage(),
      debounceMs: 1,
      save: async (_target, value) => {
        const result = deferred<void>();
        writes.push({ value, result });
        await result.promise;
      },
    });
    const target = meetingNotesTarget('autosave-drain');

    service.saveNotes(target, document('first'));
    await waitFor(() => writes.length === 1);
    service.saveNotes(target, document('latest'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(writes).toHaveLength(1);

    writes[0].result.resolve();
    await waitFor(() => writes.length === 2);
    expect(writes[1].value.rawMarkdown).toBe('latest');
    writes[1].result.resolve();
    await waitFor(() => service.getSnapshot(target).saveState === 'saved');
  });

  it('does not create a blank replacement when loading fails', async () => {
    let attempts = 0;
    const service = new NotePersistenceService({
      storage: memoryStorage(),
      load: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('read failed');
        return document('recovered');
      },
    });
    const target = meetingNotesTarget('failed-load');

    await service.loadNotes(target, { createEmpty: () => document('blank') });

    expect(service.getSnapshot(target).loadState).toBe('error');
    expect(service.getSnapshot(target).document).toBeNull();

    await service.loadNotes(target, { createEmpty: () => document('blank') });
    expect(service.getSnapshot(target).loadState).toBe('ready');
    expect(service.getSnapshot(target).document?.rawMarkdown).toBe('recovered');
  });

  it('does not let a late disk read overwrite edits made while loading', async () => {
    const read = deferred<LiveNotesDocument | null>();
    const service = new NotePersistenceService({
      storage: memoryStorage(),
      debounceMs: 60_000,
      load: () => read.promise,
      save: async () => {},
    });
    const target = meetingNotesTarget('load-race');
    const loading = service.loadNotes(target);
    service.saveNotes(target, document('typed while loading'));
    read.resolve(document('stale disk'));

    await loading;
    expect(service.getSnapshot(target).document?.rawMarkdown).toBe('typed while loading');
    await service.flushNotes(target);
  });

  it('preserves a draft that was in flight when a load started even if save finishes first', async () => {
    const read = deferred<LiveNotesDocument | null>();
    const write = deferred<void>();
    const service = new NotePersistenceService({
      storage: memoryStorage(),
      debounceMs: 60_000,
      load: () => read.promise,
      save: () => write.promise,
    });
    const target = meetingNotesTarget('save-load-race');
    service.saveNotes(target, document('current draft'));
    const saving = service.flushNotes(target);
    await Promise.resolve();
    const loading = service.loadNotes(target);

    write.resolve();
    await saving;
    read.resolve(document('old disk copy'));
    await loading;

    expect(service.getSnapshot(target).document?.rawMarkdown).toBe('current draft');
    expect(service.getSnapshot(target).saveState).toBe('saved');
  });

  it('a full browser storage never blocks a flush once the notes are saved', async () => {
    // The recovery draft is only a crash copy. When localStorage is full the
    // draft write fails, but the notes reached the database, so navigating
    // away and stopping a recording must not be refused.
    const saved: string[] = [];
    const service = new NotePersistenceService({
      storage: {
        getItem: () => null,
        removeItem: () => {},
        setItem: () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); },
      },
      debounceMs: 60_000,
      save: async (_target, value) => { saved.push(value.rawMarkdown ?? ''); },
    });
    const target = meetingNotesTarget('storage-full');
    service.saveNotes(target, document('saved despite full storage'));
    expect(service.getSnapshot(target).saveState).not.toBe('error');

    await service.flushNotes(target);
    await service.flushNotes();

    expect(saved).toEqual(['saved despite full storage']);
    expect(service.getSnapshot(target).saveState).toBe('saved');
  });

  it('removes the recovery draft once the notes are saved', async () => {
    const storage = memoryStorage();
    const service = new NotePersistenceService({ storage, debounceMs: 60_000, save: async () => {} });
    const target = meetingNotesTarget('cleanup');
    service.saveNotes(target, document('typed'));
    expect([...storage.values.values()].join('')).toContain('typed');

    await service.flushNotes(target);

    expect(storage.values.size).toBe(0);
  });

  it('keeps the recovery draft while the notes are not saved', async () => {
    const storage = memoryStorage();
    const service = new NotePersistenceService({
      storage,
      debounceMs: 60_000,
      save: async () => { throw new Error('disk full'); },
    });
    const target = meetingNotesTarget('unsaved');
    service.saveNotes(target, document('not on disk yet'));

    await expect(service.flushNotes(target)).rejects.toThrow('disk full');
    expect([...storage.values.values()].join('')).toContain('not on disk yet');
  });

  it('drops drafts that were already saved when it starts, keeping unsaved ones', () => {
    const storage = memoryStorage();
    storage.setItem(`${DRAFT_PREFIX}meeting%3Asaved`, draftEnvelope('old saved copy', 3, 3));
    storage.setItem(`${DRAFT_PREFIX}meeting%3Aunsaved`, draftEnvelope('crash copy', 4, 2));
    storage.setItem('unrelated', 'keep me');

    new NotePersistenceService({ storage, debounceMs: 60_000 });

    expect([...storage.values.keys()].sort()).toEqual([`${DRAFT_PREFIX}meeting%3Aunsaved`, 'unrelated']);
  });

  it('makes room for an unsaved draft by dropping saved ones', () => {
    const storage = memoryStorage(3_000); // the new draft (~1.9k) fits only once the old one (~3.6k) is gone
    const bulky = 'x'.repeat(1_200);
    storage.values.set(`${DRAFT_PREFIX}meeting%3Aold`, draftEnvelope(bulky, 1, 1));
    // Saved drafts left by an older version, found when the storage is full.
    const service = new NotePersistenceService({ storage, debounceMs: 60_000, save: async () => {} });
    storage.values.set(`${DRAFT_PREFIX}meeting%3Aold`, draftEnvelope(bulky, 1, 1));
    const target = meetingNotesTarget('new');

    service.saveNotes(target, document('y'.repeat(600)));

    expect(storage.values.has(`${DRAFT_PREFIX}meeting%3Aold`)).toBe(false);
    expect([...storage.values.values()].join('')).toContain('y'.repeat(600));
  });

  it('scopes recovery drafts and flushes to their document identity', async () => {
    const storage = memoryStorage();
    const saved: string[] = [];
    const firstService = new NotePersistenceService({
      storage,
      debounceMs: 60_000,
      save: async (target) => { saved.push(target.kind === 'meeting' ? target.meetingId : target.sessionId); },
    });
    const meetingOne = meetingNotesTarget('one');
    const meetingTwo = meetingNotesTarget('two');
    firstService.saveNotes(meetingOne, document('meeting one'));
    firstService.saveNotes(meetingTwo, document('meeting two'));
    firstService.saveNotes(liveNotesTarget('/live/session'), document('live session'));

    await firstService.flushNotes({ meetingId: 'two' });
    expect(saved).toEqual(['two']);
    expect(firstService.getSnapshot(meetingOne).saveState).toBe('unsaved');
    expect(firstService.getSnapshot(liveNotesTarget('/live/session')).saveState).toBe('unsaved');

    const recoveredService = new NotePersistenceService({ storage, debounceMs: 60_000 });
    expect(recoveredService.getSnapshot(meetingOne).document?.rawMarkdown).toBe('meeting one');
    expect(recoveredService.getSnapshot(meetingOne).saveState).toBe('unsaved');
    // Meeting two was saved, so it has no crash copy left; it loads from disk.
    expect(recoveredService.getSnapshot(meetingTwo).document).toBeNull();
  });

  it('prefers an unsaved crash-recovery draft over an older disk document', async () => {
    const storage = memoryStorage();
    const target = meetingNotesTarget('crash');
    const beforeCrash = new NotePersistenceService({ storage, debounceMs: 60_000 });
    beforeCrash.saveNotes(target, document('new local draft'));

    const afterCrash = new NotePersistenceService({
      storage,
      load: async () => document('old disk copy'),
    });
    await afterCrash.loadNotes(target);

    expect(afterCrash.getSnapshot(target).document?.rawMarkdown).toBe('new local draft');
    expect(afterCrash.getSnapshot(target).saveState).toBe('unsaved');
  });

  it('a scoped flush after a crash writes the unsaved crash draft before anything reads the disk', async () => {
    // Found by model checking (docs/formal/notes-persistence.tla): after a
    // crash nothing re-creates the live session's entry, so finalize's (and
    // recovery's) flush saw no entry, attach_live_notes copied the older file
    // and the last notes typed before the crash stayed in localStorage only.
    const storage = memoryStorage();
    const live = liveNotesTarget('/recordings/standup');
    const meeting = meetingNotesTarget('standup');
    const beforeCrash = new NotePersistenceService({ storage, debounceMs: 60_000 });
    beforeCrash.saveNotes(live, document('typed just before the crash'));
    beforeCrash.saveNotes(meeting, document('meeting edit before the crash'));

    const saved: Array<[string, string | undefined]> = [];
    const afterCrash = new NotePersistenceService({
      storage,
      save: async (target, value) => { saved.push([noteDocumentId(target), value.rawMarkdown]); },
    });
    await afterCrash.flushNotes({ sessionId: '/recordings/standup' });
    await afterCrash.flushNotes({ meetingId: 'standup' });

    expect(saved).toEqual([
      ['live:/recordings/standup', 'typed just before the crash'],
      ['meeting:standup', 'meeting edit before the crash'],
    ]);
    expect([...storage.values.keys()].filter((key) => key.startsWith(DRAFT_PREFIX))).toEqual([]);
  });

  it('a scoped flush with no crash draft creates no entry', async () => {
    const saved: string[] = [];
    const service = new NotePersistenceService({
      storage: memoryStorage(),
      save: async (target) => { saved.push(noteDocumentId(target)); },
    });
    await service.flushNotes({ meetingId: 'nothing-here' });
    await service.flushNotes();
    expect(saved).toEqual([]);
  });

  it('ignores a malformed recovery draft and loads the authoritative document', async () => {
    const storage = memoryStorage();
    storage.setItem(
      'meetily.notes.draft.v2.meeting%3Acorrupt',
      JSON.stringify({ revision: 4, acknowledgedRevision: 0, document: { version: 2 } }),
    );
    const service = new NotePersistenceService({
      storage,
      load: async () => document('valid disk copy'),
    });
    const target = meetingNotesTarget('corrupt');

    expect(service.getSnapshot(target).document).toBeNull();
    await service.loadNotes(target);
    expect(service.getSnapshot(target).document?.rawMarkdown).toBe('valid disk copy');
  });

  it('forgets a deleted meeting: no pending save, no draft, other meetings untouched', async () => {
    const storage = memoryStorage();
    const saved: string[] = [];
    const service = new NotePersistenceService({
      storage,
      debounceMs: 60_000,
      save: async (target) => { saved.push(target.kind === 'meeting' ? target.meetingId : target.sessionId); },
    });
    const deleted = meetingNotesTarget('deleted');
    const kept = meetingNotesTarget('kept');
    service.saveNotes(deleted, document('unsaved'));
    service.saveNotes(kept, document('keep me'));
    expect([...storage.values.keys()].some((key) => key.includes('deleted'))).toBe(true);

    service.forgetNotes({ meetingId: 'deleted' });

    expect([...storage.values.keys()].some((key) => key.includes('deleted'))).toBe(false);
    expect([...storage.values.keys()].some((key) => key.includes('kept'))).toBe(true);
    await service.flushNotes();
    expect(saved).toEqual(['kept']);
    expect(service.getSnapshot(deleted).document).toBeNull();
  });

  it('a save into a deleted meeting is ignored, so it can never block navigation', async () => {
    // Found by model checking (docs/formal/notes-persistence.tla): the page
    // of a deleted meeting can still be open (a short recording is discarded
    // at the end of finalize while its notes editor stays on screen). Typing
    // there re-created the entry; every save failed on the missing meeting
    // row, and every global flushNotes() (all navigation) then failed too.
    const storage = memoryStorage();
    const saved: string[] = [];
    const service = new NotePersistenceService({
      storage,
      debounceMs: 60_000,
      save: async (target) => {
        if (target.kind === 'meeting' && target.meetingId === 'discarded') {
          throw new Error('Could not attach notes to meeting: FOREIGN KEY constraint failed');
        }
        saved.push(noteDocumentId(target));
      },
    });
    const discarded = meetingNotesTarget('discarded');
    service.forgetNotes({ meetingId: 'discarded' });

    service.saveNotes(discarded, document('typed on the discarded meeting'));
    service.saveNotes(meetingNotesTarget('other'), document('elsewhere'));

    await service.flushNotes();
    expect(saved).toEqual(['meeting:other']);
    expect(service.getSnapshot(discarded).saveState).toBe('saved');
    expect([...storage.values.keys()].some((key) => key.includes('discarded'))).toBe(false);
  });

  it('a stuck save for a document no longer on screen does not block navigation', async () => {
    // A live-notes folder removed with a discarded meeting, say: its save
    // fails for good. The global flush on navigation used to rethrow that
    // for every navigation until the app restarted.
    const stuck = liveNotesTarget('/recordings/gone');
    const current = meetingNotesTarget('current');
    const saved: string[] = [];
    const service = new NotePersistenceService({
      storage: memoryStorage(),
      debounceMs: 60_000,
      save: async (target) => {
        if (noteDocumentId(target) === noteDocumentId(stuck)) throw new Error('folder is gone');
        saved.push(noteDocumentId(target));
      },
    });
    const leaveStuck = service.subscribeNotes(stuck, () => {});
    service.saveNotes(stuck, document('typed before the folder went'));
    await expect(service.flushNotes(stuck)).rejects.toThrow('folder is gone');
    leaveStuck();

    service.subscribeNotes(current, () => {});
    service.saveNotes(current, document('the page being left'));

    await expect(service.flushNotes()).resolves.toBeUndefined();
    expect(saved).toEqual(['meeting:current']);
    // Still unsaved and kept: a scoped flush or a new edit retries it.
    expect(service.getSnapshot(stuck).saveState).toBe('error');
    await expect(service.flushNotes(stuck)).rejects.toThrow('folder is gone');
  });

  it('still blocks leaving a page whose own notes cannot be saved', async () => {
    const target = meetingNotesTarget('on-screen');
    const service = new NotePersistenceService({
      storage: memoryStorage(),
      debounceMs: 60_000,
      save: async () => { throw new Error('disk unavailable'); },
    });
    service.subscribeNotes(target, () => {});
    service.saveNotes(target, document('unsaved on screen'));

    await expect(service.flushNotes()).rejects.toThrow('disk unavailable');
  });
});
