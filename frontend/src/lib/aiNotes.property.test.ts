import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import type { TimelineEntry } from '@/lib/liveTimeline';
import type { LiveNotesDocument } from '@/lib/liveNotes';
import { insertPlace, type AiBlocks } from '@/lib/aiRawNotes';
import { applyTidyWrapUp, completeAiNotes, replaceAiNotes, WRAP_UP_ENTRY } from './aiNotes';

// Property tests for the notes document the AI writes into. The rule every
// writer must keep: the user's lines are never edited, moved out of order or
// removed. Fixed seed and bounded runs keep them fast and reproducible.
const RUNS = { numRuns: 300, seed: 0x5eed };

type Block = { id: string; type: string; props: Record<string, unknown>; content: { type: 'text'; text: string; styles: Record<string, never> }[]; children: Block[] };

const TEXTS = ['', ' ', 'Ask about budget', 'Pricing', 'Ship it', 'Decision: Launch'];
const TOPICS = ['Pricing', 'Launch', 'Notes', 'Decisions'];

function makeBlock(id: string, type: string, text: string, children: Block[] = []): Block {
  return { id, type, props: type === 'heading' ? { level: 3 } : {}, content: text ? [{ type: 'text', text, styles: {} }] : [], children };
}

const textOf = (block: Block) => block.content.map((part) => part.text).join('');

/** Every block in document order, nested ones included. */
function flatten(blocks: unknown[]): Block[] {
  return (blocks as Block[]).flatMap((block) => [block, ...flatten(block.children ?? [])]);
}

interface Spec {
  ai: boolean;
  type: string;
  text: string;
  topic: string;
  wrapUp: boolean;
  children: { type: string; text: string }[];
}

const specArb: fc.Arbitrary<Spec> = fc.record({
  ai: fc.boolean(),
  type: fc.constantFrom('bulletListItem', 'paragraph', 'heading'),
  text: fc.constantFrom(...TEXTS),
  topic: fc.constantFrom(...TOPICS),
  wrapUp: fc.boolean(),
  // The user's own sub-bullets (Tab under a line).
  children: fc.array(fc.record({ type: fc.constantFrom('bulletListItem', 'paragraph'), text: fc.constantFrom(...TEXTS) }), { maxLength: 2 }),
});

function documentOf(specs: Spec[], aiEntries: string[]): LiveNotesDocument {
  const aiBlocks: AiBlocks = {};
  let user = 0;
  const editorBlocks = specs.map((spec, index) => {
    const children = spec.children.map((child) => makeBlock(`u${user++}`, child.type, child.text));
    // An AI line always has text (it is written from an entry or a heading).
    if (spec.ai) {
      const id = `a${index}`;
      const text = spec.text.trim() || spec.topic;
      aiBlocks[id] = { entryId: `old-${index}`, text, topic: spec.topic, ...(spec.wrapUp ? { wrapUp: true as const } : {}) };
      return makeBlock(id, spec.type, text, children);
    }
    return makeBlock(`u${user++}`, spec.type, spec.text, children);
  });
  return {
    version: 2,
    meetingStartedAtMs: 0,
    updatedAt: '2026-11-30T00:00:00Z',
    notes: editorBlocks.map((block, index) => ({ id: block.id, timestampSeconds: index, text: textOf(block), important: false })),
    editorBlocks,
    aiBlocks,
    aiEntries,
  };
}

const entryArb: fc.Arbitrary<TimelineEntry> = fc.record({
  id: fc.constantFrom('e1', 'e2', 'e3', 'e4', 'e5', 'e6'),
  start_ms: fc.integer({ min: 0, max: 600_000 }),
  kind: fc.constantFrom('point' as const, 'decision' as const, 'action' as const),
  text: fc.constantFrom('Free tier held back', 'Launch on Nov 12', 'Draft the email'),
  speaker: fc.constantFrom(null, 'Priya'),
  topic: fc.constantFrom(null, ' ', ...TOPICS),
}).map((partial) => ({ ...partial, end_ms: partial.start_ms + 5000, provider: 'p', model: 'm', created_at: '2026-11-30T00:00:00Z' }));

const entriesArb = fc.uniqueArray(entryArb, { selector: (entry) => entry.id, maxLength: 6 });

function ids() {
  let next = 0;
  return () => `new-${++next}`;
}

/** The user's blocks, in document order, with their text. */
function userLines(document: LiveNotesDocument): [string, string][] {
  const ai = document.aiBlocks ?? {};
  return flatten(document.editorBlocks ?? []).filter((block) => !ai[block.id]).map((block) => [block.id, textOf(block)]);
}

const docArb = fc.tuple(fc.array(specArb, { maxLength: 6 }), fc.subarray(['e1', 'e2', 'old'])).filter(
  ([specs, inserted]) => specs.some((spec) => spec.ai) || inserted.length > 0,
);

describe('completeAiNotes', () => {
  test('keeps every user line, writes each pending entry once, and runs once', () => {
    fc.assert(
      fc.property(docArb, entriesArb, ([specs, inserted], entries) => {
        const document = documentOf(specs, inserted);
        const completed = completeAiNotes(document, entries, ids());
        expect(completed).not.toBeNull();
        if (!completed) return;
        expect(userLines(completed)).toEqual(userLines(document));
        const written = Object.values(completed.aiBlocks ?? {}).map((info) => info.entryId);
        for (const entry of entries) {
          if (entry.kind === 'action' || inserted.includes(entry.id)) continue;
          // Written once as a live note (a decision may also head the wrap-up).
          expect(written.filter((id) => id === entry.id).length).toBe(entry.kind === 'decision' ? 2 : 1);
        }
        expect(completed.aiEntries).toContain(WRAP_UP_ENTRY);
        expect(completeAiNotes(completed, entries, ids())).toBeNull();
        // Trailing empty user lines stay last.
        const before = document.editorBlocks as Block[];
        let trailing = 0;
        while (trailing < before.length && !document.aiBlocks?.[before[before.length - 1 - trailing].id]
          && before[before.length - 1 - trailing].children.length === 0
          && !textOf(before[before.length - 1 - trailing]).trim()) trailing += 1;
        const after = completed.editorBlocks as Block[];
        expect(after.slice(after.length - trailing).map((b) => b.id)).toEqual(before.slice(before.length - trailing).map((b) => b.id));
      }),
      RUNS,
    );
  });
});

describe('replaceAiNotes', () => {
  test("removes the AI's lines but never the user's", () => {
    fc.assert(
      fc.property(docArb, fc.constantFrom('## Summary\n\nShipped.', '- a\n- b', '# Launch\n\n1. Book room'), ([specs, inserted], markdown) => {
        const document = documentOf(specs, inserted);
        const replaced = replaceAiNotes(document, markdown, ids());
        expect(replaced).not.toBeNull();
        if (!replaced) return;
        expect(userLines(replaced)).toEqual(userLines(document));
        const oldAi = Object.keys(document.aiBlocks ?? {});
        const remaining = new Set(flatten(replaced.editorBlocks ?? []).map((block) => block.id));
        expect(oldAi.filter((id) => remaining.has(id))).toEqual([]);
      }),
      RUNS,
    );
  });
});

describe('applyTidyWrapUp', () => {
  test("replaces the live wrap-up without touching the user's lines", () => {
    fc.assert(
      fc.property(docArb, entriesArb, ([specs, inserted], entries) => {
        const document = documentOf(specs, inserted);
        const completed = completeAiNotes(document, entries, ids());
        if (!completed) return;
        const upgraded = applyTidyWrapUp(completed, { summary: 'Done.', decisions: ['Ship'], action_items: [], open_questions: [] }, ids());
        if (!upgraded) return;
        expect(userLines(upgraded)).toEqual(userLines(document));
      }),
      RUNS,
    );
  });

  test("keeps a line the user nested under a wrap-up line", () => {
    fc.assert(
      fc.property(docArb, entriesArb, fc.nat(), ([specs, inserted], entries, pick) => {
        const completed = completeAiNotes(documentOf(specs, inserted), entries, ids());
        if (!completed) return;
        const ai = completed.aiBlocks ?? {};
        const wrapUp = (completed.editorBlocks as Block[]).filter((block) => ai[block.id]?.wrapUp);
        if (wrapUp.length === 0) return;
        // The user pressed Enter, then Tab, under a wrap-up line.
        wrapUp[pick % wrapUp.length].children = [makeBlock('mine', 'bulletListItem', 'QA sign-off')];
        const before = userLines(completed);
        const upgraded = applyTidyWrapUp(completed, { summary: 'Done.', decisions: ['Ship'], action_items: [], open_questions: [] }, ids());
        if (!upgraded) return;
        expect(userLines(upgraded)).toEqual(before);
      }),
      RUNS,
    );
  });
});

describe('insertPlace', () => {
  test('never places lines above the cursor', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ ai: fc.boolean(), topic: fc.constantFrom(...TOPICS), empty: fc.boolean() }), { minLength: 1, maxLength: 8 }),
        fc.nat(),
        fc.constantFrom(...TOPICS),
        (blocks, cursorSeed, topic) => {
          const ids = blocks.map((_, index) => `b${index}`);
          const aiBlocks: AiBlocks = {};
          const empty = new Set<string>();
          blocks.forEach((block, index) => {
            if (block.ai) aiBlocks[ids[index]] = { entryId: '', text: 'x', topic: block.topic };
            else if (block.empty) empty.add(ids[index]);
          });
          const cursor = (cursorSeed % (ids.length + 1)) - 1;
          const place = insertPlace(ids, cursor, aiBlocks, topic, empty);
          expect(place).not.toBeNull();
          if (!place) return;
          const index = ids.indexOf(place.afterBlockId);
          expect(index).toBeGreaterThanOrEqual(0);
          // New lines land after `index` (or before it): every block at or
          // above the cursor stays above them, except the user's trailing
          // empty lines, which always stay below.
          const firstTrailingEmpty = (() => {
            let end = ids.length;
            while (end > 0 && empty.has(ids[end - 1])) end -= 1;
            return end;
          })();
          const insertedAt = place.before ? index : index + 1;
          expect(insertedAt).toBeGreaterThanOrEqual(Math.min(cursor + 1, firstTrailingEmpty));
          expect(insertedAt).toBeLessThanOrEqual(firstTrailingEmpty);
        },
      ),
      RUNS,
    );
  });
});
