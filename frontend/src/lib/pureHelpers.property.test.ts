import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import type { Transcript } from '@/types';
import type { LiveNotesDocument } from '@/lib/liveNotes';
import { acceptSnapshot, type TimelineSnapshot, type TimelineStatus } from '@/lib/liveTimeline';
import { blockNoteBlocksToMarkdown, fetchCompleteTranscripts, type TranscriptPage } from '@/lib/meetingExport';
import { markdownWrapUp, replaceAiNotes } from '@/lib/aiNotes';
import { shouldDiscardShortMeeting } from '@/contexts/RecordingControllerContext';

// Property tests for small pure helpers. Fixed seed, bounded runs.
const RUNS = { numRuns: 300, seed: 0xc0ffee };

function transcript(n: number): Transcript {
  return { id: `t${n}`, text: `line ${n}`, timestamp: '00:00' } as Transcript;
}

describe('fetchCompleteTranscripts', () => {
  test('reads every segment once, in order, however the pages are cut', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 700 }), fc.array(fc.integer({ min: 1, max: 250 }), { minLength: 1, maxLength: 20 }), async (total, cuts) => {
        let call = 0;
        const all = Array.from({ length: total }, (_, n) => transcript(n));
        const readPage = async ({ limit, offset }: { limit: number; offset: number }): Promise<TranscriptPage> => {
          // The service may return fewer than asked for.
          const size = Math.min(limit, cuts[call++ % cuts.length]);
          const transcripts = all.slice(offset, offset + size);
          return { transcripts, total_count: total, has_more: offset + transcripts.length < total };
        };
        const read = await fetchCompleteTranscripts('m', readPage);
        expect(read.map((t) => t.id)).toEqual(all.map((t) => t.id));
      }),
      RUNS,
    );
  });

  test('a page that repeats segments is rejected, never silently merged', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 400 }), fc.integer({ min: 1, max: 120 }), async (total, overlap) => {
        const all = Array.from({ length: total }, (_, n) => transcript(n));
        const readPage = async ({ limit, offset }: { limit: number; offset: number }): Promise<TranscriptPage> => {
          // Every page after the first starts `overlap` segments early.
          const from = offset === 0 ? 0 : Math.max(0, offset - overlap);
          const transcripts = all.slice(from, from + Math.min(limit, 100));
          return { transcripts, total_count: total, has_more: from + transcripts.length < total };
        };
        const outcome = await fetchCompleteTranscripts('m', readPage).then(() => 'ok', () => 'rejected');
        expect(outcome).toBe(total > 100 ? 'rejected' : 'ok');
      }),
      RUNS,
    );
  });
});

describe('AI notes Markdown', () => {
  // Markdown the AI writes: headings, bullets (any marker, numbered, task)
  // and paragraphs. Written into the notes and exported again, it reads
  // back as the same groups.
  const word = fc.constantFrom('Ship', 'the', 'pricing', 'Q3', 'Priya', 'v2.1', "don't", 'a/b');
  const phrase = fc.array(word, { minLength: 1, maxLength: 4 }).map((words) => words.join(' '));
  const line = fc.oneof(
    phrase.map((text) => `## ${text}`),
    fc.tuple(fc.constantFrom('-', '*', '+', '1.', '2)', '- [ ]', '- [x]'), phrase).map(([marker, text]) => `${marker} ${text}`),
    phrase,
    fc.constant(''),
    fc.constant('---'),
  );

  test('round-trips through the notes document and the export', () => {
    fc.assert(
      fc.property(fc.array(line, { maxLength: 12 }), (lines) => {
        const markdown = lines.join('\n');
        const groups = markdownWrapUp(markdown);
        const document: LiveNotesDocument = {
          version: 2,
          meetingStartedAtMs: 0,
          updatedAt: '2026-11-30T00:00:00Z',
          notes: [],
          editorBlocks: [],
          aiBlocks: {},
          aiEntries: [],
        };
        const written = replaceAiNotes(document, markdown, (() => { let n = 0; return () => `b${++n}`; })());
        if (groups.length === 0) {
          expect(written).toBeNull();
          return;
        }
        const exported = blockNoteBlocksToMarkdown(written!.editorBlocks!);
        // Every line comes back, in order, under the same heading and as the
        // same kind of line. (Two sections under the same heading in a row
        // are written as one, so groups themselves can merge.)
        const lines_ = (gs: ReturnType<typeof markdownWrapUp>) => gs.flatMap((g) => g.lines.map((l) => [g.topic, g.type, l.text]));
        expect(lines_(markdownWrapUp(exported))).toEqual(lines_(groups));
      }),
      RUNS,
    );
  });
});

describe('acceptSnapshot', () => {
  const status = fc.constantFrom<TimelineStatus>('listening', 'generating', 'failed', 'unavailable', 'disabled', 'stopped');
  const snapshot = fc.record({ session_id: fc.constantFrom('s1', 's2', 's3'), status }).map(
    ({ session_id, status }): TimelineSnapshot => ({ session_id, status, meeting_id: null, error: null, entries: [] }),
  );

  test('a stopped session never replaces a different one, and the same session always updates', () => {
    fc.assert(
      fc.property(fc.option(snapshot, { nil: null }), snapshot, (current, next) => {
        const shown = acceptSnapshot(current, next);
        if (!current || current.session_id === next.session_id) expect(shown).toBe(next);
        else expect(shown).toBe(next.status === 'stopped' ? current : next);
      }),
      RUNS,
    );
  });
});

describe('shouldDiscardShortMeeting', () => {
  const check = fc.record({
    resumed: fc.boolean(),
    minimumSeconds: fc.integer({ min: 0, max: 120 }),
    recordingSeconds: fc.option(fc.double({ min: 0, max: 300, noNaN: true }), { nil: null }),
    transcriptSeconds: fc.double({ min: 0, max: 300, noNaN: true }),
    hasNotes: fc.boolean(),
    hasTranscript: fc.boolean(),
  });

  test('only discards an unresumed, unknown-free, empty meeting shorter than the minimum', () => {
    fc.assert(
      fc.property(check, (c) => {
        if (shouldDiscardShortMeeting(c)) {
          expect(c.resumed || c.hasNotes || c.hasTranscript || c.recordingSeconds === null).toBe(false);
          expect(Math.max(c.recordingSeconds!, c.transcriptSeconds)).toBeLessThan(c.minimumSeconds);
        }
        // Longer is never more discardable.
        if (c.recordingSeconds !== null && !shouldDiscardShortMeeting(c)) {
          expect(shouldDiscardShortMeeting({ ...c, recordingSeconds: c.recordingSeconds + 1 })).toBe(false);
        }
      }),
      RUNS,
    );
  });
});
