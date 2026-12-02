import { describe, expect, it } from 'bun:test';
import {
  buildLiveNotesSummaryContext,
  formatNoteTimestamp,
  notesKeptAtHandoff,
  type LiveNotesDocument,
} from './liveNotes';

describe('live meeting notes', () => {
  it('formats recording-relative timestamps', () => {
    expect(formatNoteTimestamp(65.9)).toBe('01:05');
    expect(formatNoteTimestamp(-2)).toBe('00:00');
  });

  it('preserves original note text in summary context', () => {
    const document: LiveNotesDocument = {
      version: 1,
      meetingStartedAtMs: 1,
      updatedAt: '2026-01-01T00:00:00Z',
      notes: [{
        id: 'one',
        timestampSeconds: 12,
        text: '  Exact wording\nwith spacing  ',
        important: true,
      }],
    };
    const context = buildLiveNotesSummaryContext(document);
    expect(context).toContain('[00:12] IMPORTANT\n  Exact wording\nwith spacing  ');
  });

  it('returns raw markdown when present', () => {
    const document: LiveNotesDocument = {
      version: 2,
      meetingStartedAtMs: 1,
      updatedAt: '2026-01-01T00:00:00Z',
      notes: [],
      rawMarkdown: '- ship the release',
    };
    expect(buildLiveNotesSummaryContext(document)).toBe('- ship the release');
  });
});

function block(id: string, text: string) {
  return { id, type: 'bulletListItem', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] };
}

function notesDocument(updatedAt: string, lines: Array<[string, string]>): LiveNotesDocument {
  return {
    version: 2,
    meetingStartedAtMs: 1_000,
    updatedAt,
    notes: lines.map(([id, text]) => ({ id, timestampSeconds: 0, text, important: false })),
    editorBlocks: lines.map(([id, text]) => block(id, text)),
    rawMarkdown: lines.map(([, text]) => `- ${text}`).join('\n'),
  };
}

describe('notes kept when the live notes are attached to the meeting', () => {
  it('keeps both the live notes and what was typed into the meeting before they were attached', () => {
    // Found by model checking (docs/formal/notes-persistence.tla): after Stop
    // the meeting page shows the meeting's (still empty) notes while finalize
    // runs. Anything typed there is newer than the live notes, so finalize
    // kept the meeting's document alone and the notes taken during the
    // meeting disappeared from it.
    const live = notesDocument('2026-12-01T10:00:00.000Z', [['live-1', 'Pricing at $40 per seat'], ['live-2', 'Ana owns the rollout']]);
    const typedAfterStop = notesDocument('2026-12-01T10:05:00.000Z', [['empty', ''], ['after', 'Follow up on the contract']]);

    const kept = notesKeptAtHandoff(typedAfterStop, live);

    expect(kept.notes.map((note) => note.text)).toEqual(['Pricing at $40 per seat', 'Ana owns the rollout', 'Follow up on the contract']);
    expect((kept.editorBlocks as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['live-1', 'live-2', 'after']);
    // The meeting's own Markdown (headings and all) follows the live notes'.
    expect(kept.rawMarkdown).toBe(`${live.rawMarkdown}\n\n${typedAfterStop.rawMarkdown}`);
    expect(Date.parse(kept.updatedAt)).toBeGreaterThan(Date.parse(typedAfterStop.updatedAt));
  });

  it('keeps the meeting document as it is when it already holds the live notes', () => {
    // A retried finalize: the meeting was edited after the notes were attached.
    const live = notesDocument('2026-12-01T10:00:00.000Z', [['live-1', 'Pricing at $40 per seat']]);
    const editedAfterAttach = notesDocument('2026-12-01T10:06:00.000Z', [['live-1', 'Pricing at $45 per seat'], ['after', 'Send the deck']]);

    expect(notesKeptAtHandoff(editedAfterAttach, live)).toBe(editedAfterAttach);
  });

  it('keeps live notes that have no editor blocks yet', () => {
    const live: LiveNotesDocument = {
      version: 1,
      meetingStartedAtMs: 1_000,
      updatedAt: '2026-12-01T10:00:00.000Z',
      notes: [{ id: 'live-1', timestampSeconds: 12, text: 'Budget approved', important: true }],
    };
    const typedAfterStop = notesDocument('2026-12-01T10:05:00.000Z', [['after', 'Book the venue']]);

    const kept = notesKeptAtHandoff(typedAfterStop, live);

    expect(kept.notes.map((note) => [note.id, note.text, note.important])).toEqual([
      ['live-1', 'Budget approved', true],
      ['after', 'Book the venue', false],
    ]);
    expect((kept.editorBlocks as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['live-1', 'after']);
  });
});
