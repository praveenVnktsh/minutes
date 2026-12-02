// audio/transcription/dedup.rs
//
// Duplicate suppression for live transcript segments.
//
// The streaming worker (`audio/live_streaming/`) runs one recognizer stream per
// capture source (microphone and system audio), fed from the *same* aligned
// mixing windows, so both sources share a single recording timeline. When the
// same speech reaches both capture paths - a remote participant heard over the
// speakers and also picked up by an open microphone, a headset that loops back,
// a mixed monitor path - each source commits its own utterance, and the worker
// emits two `transcript-update` events with the same words but different
// `sequence_id`s. The UI and the recording saver both deduplicate by
// `sequence_id` only, so those land as two blocks of identical text.
//
// This module holds the rule that decides, before anything is emitted, whether
// a freshly transcribed segment is one of those echoes.
//
// The rule has to stay narrow, because segment windows carry padding around
// their first and last tokens and can overlap where the speech does not - see
// `MIN_OVERLAP_RATIO`. Suppressing a segment deletes those words from both the
// live panel and the saved meeting, so anything short of "these two windows
// cover the same speech" must be emitted.

use log::debug;
use std::collections::VecDeque;

/// How far back (in seconds of recording time) a segment is kept in the history.
///
/// The rule only ever matches segments whose audio windows overlap, so history
/// older than the longest segment that could still overlap the newest one is
/// dead weight. The streaming segmentation splits pending speech after 20s
/// (`MAX_PENDING_SECONDS` in `audio/live_streaming/gate.rs`), so about 20s is
/// the longest window we can see; 30s leaves room for the two sources
/// committing out of order and still bounds the history to a handful of
/// entries.
const RETENTION_HORIZON_SECS: f64 = 30.0;

/// Hard backstop on retained entries, independent of the time horizon.
///
/// Pathologically short segments (bursts of single words) could otherwise pack many
/// entries into the horizon. 128 entries keeps the per-candidate scan trivially
/// cheap - a two-hour meeting costs the same as the first minute - while still
/// covering far more overlapping segments than the worker can realistically
/// produce inside 30s.
const MAX_HISTORY_ENTRIES: usize = 128;

/// Slack applied to interval comparisons, in seconds.
///
/// Windows that merely touch (`a.end == b.start`) are adjacent speech, not the
/// same speech, so they must not count as overlapping. Requiring the overlap to
/// exceed 1ms also absorbs float rounding from the sample -> seconds conversion
/// of segment bounds.
const OVERLAP_EPSILON_SECS: f64 = 1e-3;

/// How much of the shorter window the overlap must cover for two segments to
/// be considered the same stretch of speech.
///
/// A bare "the intervals intersect" test is not enough, because **consecutive
/// segments from a single source can intersect**. `audio/live_streaming/gate.rs`
/// pads an utterance 150ms before its first token and 350ms after its last
/// (`segment_bounds`), so two utterances whose speech is less than 500ms apart
/// get windows that intersect by `500ms - gap` even though the speech in them
/// is disjoint. Utterances are committed after a longer silence than that, but
/// a monologue longer than 20s is split at its widest word gap, which can be
/// far shorter; under a bare-intersection rule the words on one side of that
/// cut could be deleted from the transcript.
///
/// Sizing the threshold against those same constants:
///
/// * Adjacent same-source windows intersect by at most the two pads,
///   **500ms**.
/// * Windows that close together only come from the 20s split, so the shorter
///   window is many seconds long and adjacency covers a few percent of it.
///   Earlier VAD-cut segments, with a 200ms ceiling on a 950ms window
///   (~21%), are the tightest case this rule has had to pass and the tests
///   below keep it.
///
/// A genuine echo sits at the other extreme. Both sources are fed the *same*
/// aligned mixing windows and segmented the same way, so one utterance
/// reaching both capture paths produces two windows over essentially the same
/// span - a ratio near 1.0. Measuring against the *shorter* window keeps that
/// true when one source only caught part of the utterance: a window sitting
/// inside the other's still scores ~1.0.
///
/// 50% sits more than twice above the adjacency ceiling and far below the echo
/// case. If `gate.rs` ever widens the pads or shortens the commit silence,
/// recheck the adjacency figures above.
const MIN_OVERLAP_RATIO: f64 = 0.5;

/// The verdict for one candidate segment.
#[derive(Debug, Clone, PartialEq)]
pub enum DedupVerdict {
    /// Nothing in the retained history says these words were already emitted
    /// over this stretch of the timeline. The candidate has been recorded, so
    /// later echoes of it will be caught.
    Emit,
    /// The candidate repeats an earlier segment over the same stretch of the
    /// recording timeline. The caller should skip it entirely - no event, no
    /// sequence id.
    Duplicate {
        /// Start of the already-emitted segment, in seconds from recording start.
        previous_start: f64,
        /// End of the already-emitted segment, in seconds from recording start.
        previous_end: f64,
    },
}

impl DedupVerdict {
    /// Convenience predicate for callers that only care whether to emit.
    pub fn is_duplicate(&self) -> bool {
        matches!(self, DedupVerdict::Duplicate { .. })
    }
}

/// One already-emitted segment, kept only as long as it could still overlap.
#[derive(Debug, Clone)]
struct EmittedSegment {
    normalized_text: String,
    start: f64,
    end: f64,
}

/// Suppresses transcript segments that repeat words already emitted over an
/// overlapping stretch of the recording timeline.
///
/// # The rule
///
/// A candidate is a duplicate of a retained segment when **both** hold:
///
/// 1. their texts match after normalization (trim, case-fold, collapse internal
///    whitespace, strip leading/trailing punctuation), and
/// 2. their audio windows `[start, end)` cover the same stretch of speech -
///    they overlap by more than [`OVERLAP_EPSILON_SECS`], and that overlap is
///    at least [`MIN_OVERLAP_RATIO`] of the shorter window.
///
/// Identical text over a *different* stretch of the timeline - a phrase the
/// speaker genuinely repeats, whether a minute later or across a single
/// half-second pause - is emitted normally. Pairing the text match with the
/// interval test is the whole point, and [`MIN_OVERLAP_RATIO`] is what keeps
/// the interval test from firing on the padding that can make *consecutive*
/// segments from one source overlap.
///
/// # The capture source is deliberately not part of the key
///
/// The bug this exists to fix is the *same* words arriving from "mic" and
/// "system" in the same window. Keying history by source would file those two
/// copies separately and let both through, defeating the fix. Only text and
/// time participate in the match.
///
/// # Cost
///
/// History is bounded by both [`RETENTION_HORIZON_SECS`] and
/// [`MAX_HISTORY_ENTRIES`], so a candidate is compared against a small,
/// constant-bounded number of entries no matter how long the meeting runs.
/// A candidate is always checked against *all* retained entries, not just the
/// most recent one, because the two sources commit out of order.
pub struct TranscriptDeduper {
    /// Ordered oldest-first by insertion; eviction pops from the front.
    history: VecDeque<EmittedSegment>,
    /// Latest segment end seen so far, used as the eviction reference point so
    /// a late-arriving older segment cannot prune newer history.
    timeline_head: f64,
}

impl Default for TranscriptDeduper {
    fn default() -> Self {
        Self::new()
    }
}

impl TranscriptDeduper {
    /// Create an empty deduplicator.
    pub fn new() -> Self {
        Self {
            history: VecDeque::new(),
            timeline_head: f64::NEG_INFINITY,
        }
    }

    /// Judge one candidate segment and, when it is not a duplicate, record it.
    ///
    /// `audio_start_time` / `audio_end_time` are seconds from the start of the
    /// recording - the same timeline both sources' streams are mapped onto.
    /// Returns [`DedupVerdict::Emit`] when the caller should emit the segment,
    /// or [`DedupVerdict::Duplicate`] naming the window it repeats.
    ///
    /// Text that normalizes to nothing (empty or punctuation-only) is reported
    /// as `Emit` without being recorded; the worker already filters that case,
    /// and it must never become a key that swallows later segments.
    pub fn check_and_record(
        &mut self,
        text: &str,
        audio_start_time: f64,
        audio_end_time: f64,
    ) -> DedupVerdict {
        let normalized = normalize_text(text);
        if normalized.is_empty() {
            return DedupVerdict::Emit;
        }

        // Defensive: a reversed or non-finite window cannot be reasoned about,
        // so let it through rather than matching everything or nothing.
        if !audio_start_time.is_finite() || !audio_end_time.is_finite() {
            return DedupVerdict::Emit;
        }
        let (start, end) = if audio_start_time <= audio_end_time {
            (audio_start_time, audio_end_time)
        } else {
            (audio_end_time, audio_start_time)
        };

        self.timeline_head = self.timeline_head.max(end);
        self.evict_stale();

        if let Some(previous) = self.history.iter().find(|entry| {
            entry.normalized_text == normalized
                && covers_same_speech(entry.start, entry.end, start, end)
        }) {
            let verdict = DedupVerdict::Duplicate {
                previous_start: previous.start,
                previous_end: previous.end,
            };
            debug!(
                "🔁 Duplicate transcript segment suppressed: \"{}\" [{:.2}s-{:.2}s] overlaps [{:.2}s-{:.2}s]",
                normalized, start, end, previous.start, previous.end
            );
            return verdict;
        }

        self.history.push_back(EmittedSegment {
            normalized_text: normalized,
            start,
            end,
        });
        while self.history.len() > MAX_HISTORY_ENTRIES {
            self.history.pop_front();
        }

        DedupVerdict::Emit
    }

    /// Forget everything, so a new recording session starts on a clean timeline.
    pub fn reset(&mut self) {
        self.history.clear();
        self.timeline_head = f64::NEG_INFINITY;
    }

    /// Number of retained segments; exposed for tests and diagnostics.
    pub fn len(&self) -> usize {
        self.history.len()
    }

    /// True when no segment is retained.
    pub fn is_empty(&self) -> bool {
        self.history.is_empty()
    }

    /// Drop entries that ended more than [`RETENTION_HORIZON_SECS`] before the
    /// newest point of the timeline seen so far - they can no longer overlap
    /// anything that arrives from here on.
    fn evict_stale(&mut self) {
        let cutoff = self.timeline_head - RETENTION_HORIZON_SECS;
        self.history.retain(|entry| entry.end >= cutoff);
    }
}

/// True when `[a_start, a_end)` and `[b_start, b_end)` cover the same stretch
/// of speech: they must share more than [`OVERLAP_EPSILON_SECS`] of the
/// timeline *and* that shared part must be at least [`MIN_OVERLAP_RATIO`] of
/// the shorter window.
///
/// The ratio is what separates one utterance heard twice from two different
/// utterances whose padding happens to meet - see [`MIN_OVERLAP_RATIO`].
fn covers_same_speech(a_start: f64, a_end: f64, b_start: f64, b_end: f64) -> bool {
    let overlap = a_end.min(b_end) - a_start.max(b_start);
    if overlap <= OVERLAP_EPSILON_SECS {
        return false;
    }

    // `overlap` can never exceed either window's own length, so the shorter of
    // the two is strictly greater than the epsilon here and the ratio is well
    // defined.
    let shorter = (a_end - a_start).min(b_end - b_start);
    overlap / shorter >= MIN_OVERLAP_RATIO
}

/// Normalize transcript text for comparison.
///
/// Case-folds, collapses every run of whitespace to a single space, and strips
/// punctuation from the two ends of the result - the details transcribers vary
/// on between two passes over the same audio ("Okay, let's start." vs
/// "okay, let's start"). Punctuation *inside* the phrase is kept, so genuinely
/// different sentences stay different.
fn normalize_text(text: &str) -> String {
    let collapsed: String = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();

    collapsed
        .trim_matches(|c: char| c.is_ascii_punctuation() || c.is_whitespace())
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deduper() -> TranscriptDeduper {
        TranscriptDeduper::new()
    }

    #[test]
    fn collapses_same_words_from_mic_and_system_in_one_window() {
        // The bug: one utterance reaches both capture paths over the same
        // aligned windows, so both sources commit it on the same timeline.
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("Let's get started", 10.0, 12.5),
            DedupVerdict::Emit
        );

        let verdict = d.check_and_record("Let's get started", 10.0, 12.5);
        assert!(verdict.is_duplicate());
        assert_eq!(
            verdict,
            DedupVerdict::Duplicate {
                previous_start: 10.0,
                previous_end: 12.5
            }
        );
        assert_eq!(d.len(), 1, "a duplicate must not be recorded");
    }

    #[test]
    fn same_text_at_a_later_window_still_emits() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("sounds good", 5.0, 6.0),
            DedupVerdict::Emit
        );
        assert_eq!(
            d.check_and_record("sounds good", 20.0, 21.0),
            DedupVerdict::Emit,
            "a genuinely repeated phrase is not a duplicate"
        );
        assert_eq!(d.len(), 2);
    }

    #[test]
    fn case_and_edge_punctuation_differences_collapse() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("Okay, let's start.", 1.0, 3.0),
            DedupVerdict::Emit
        );
        assert!(d
            .check_and_record("  okay, LET'S START  ", 1.2, 3.1)
            .is_duplicate());
        assert!(d
            .check_and_record("...Okay, let's start!", 1.0, 3.0)
            .is_duplicate());
    }

    #[test]
    fn collapses_internal_whitespace_runs() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("one two three", 0.0, 2.0),
            DedupVerdict::Emit
        );
        assert!(d
            .check_and_record("one\t two\n\nthree", 0.5, 2.5)
            .is_duplicate());
    }

    #[test]
    fn different_text_in_the_same_window_both_emit() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("hello there", 4.0, 6.0),
            DedupVerdict::Emit
        );
        assert_eq!(
            d.check_and_record("general kenobi", 4.0, 6.0),
            DedupVerdict::Emit
        );
    }

    #[test]
    fn substantial_partial_overlap_still_counts() {
        // The two sources disagree slightly about where the utterance began and
        // ended, but the windows still cover the same speech.
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("same words here", 10.0, 14.0),
            DedupVerdict::Emit
        );
        assert!(
            d.check_and_record("same words here", 10.4, 14.3)
                .is_duplicate(),
            "3.6s of a 3.9s window is the same speech heard twice"
        );
    }

    #[test]
    fn short_phrase_repeated_across_a_short_pause_is_kept() {
        // One speaker, one source. With 300ms of padding in front and 400ms
        // behind, "Okay." at 12.0-12.4 and "Okay." again at 13.0-13.4 - a
        // 600ms pause - arrive as [11.7, 12.8] and [12.7, 13.8]. Those windows
        // intersect by 100ms purely because of the padding. The speaker said the word twice
        // and the transcript must contain it twice.
        let mut d = deduper();
        assert_eq!(d.check_and_record("Okay.", 11.7, 12.8), DedupVerdict::Emit);
        assert_eq!(
            d.check_and_record("Okay.", 12.7, 13.8),
            DedupVerdict::Emit,
            "padding overlap between consecutive segments is not an echo"
        );
        assert_eq!(d.len(), 2, "both copies must be retained and emitted");
    }

    #[test]
    fn worst_case_padding_overlap_stays_below_the_threshold() {
        // The tightest adjacency the old VAD segmentation could produce, and
        // tighter than the streaming one: a 950ms padded window overlapped by
        // its neighbour for just under 200ms.
        let mut d = deduper();
        assert_eq!(d.check_and_record("yes", 0.0, 0.95), DedupVerdict::Emit);
        assert_eq!(
            d.check_and_record("yes", 0.75, 1.70),
            DedupVerdict::Emit,
            "200ms of a 950ms window is adjacency, not an echo"
        );
    }

    #[test]
    fn echo_from_the_other_source_is_caught_despite_timing_jitter() {
        // Both sources see the same aligned windows, so a genuine echo lands
        // on essentially the same span even when the two recognizers emit the
        // first and last tokens a little apart.
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("can everyone hear me", 20.0, 22.4),
            DedupVerdict::Emit
        );
        assert!(
            d.check_and_record("can everyone hear me", 20.06, 22.46)
                .is_duplicate(),
            "60ms of jitter between sources is still one utterance"
        );
    }

    #[test]
    fn containment_counts_as_overlap() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("same words here", 10.0, 20.0),
            DedupVerdict::Emit
        );
        assert!(d
            .check_and_record("same words here", 12.0, 13.0)
            .is_duplicate());
    }

    #[test]
    fn touching_windows_do_not_overlap() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("next slide", 8.0, 10.0),
            DedupVerdict::Emit
        );
        assert_eq!(
            d.check_and_record("next slide", 10.0, 12.0),
            DedupVerdict::Emit,
            "a.end == b.start is adjacency, not overlap"
        );
    }

    #[test]
    fn sub_epsilon_overlap_does_not_count() {
        let mut d = deduper();
        assert_eq!(d.check_and_record("thanks", 8.0, 10.0), DedupVerdict::Emit);
        assert_eq!(
            d.check_and_record("thanks", 9.9995, 12.0),
            DedupVerdict::Emit,
            "half a millisecond of shared timeline is float noise"
        );
    }

    #[test]
    fn matches_against_all_retained_entries_not_just_the_last() {
        let mut d = deduper();
        assert_eq!(d.check_and_record("alpha", 10.0, 12.0), DedupVerdict::Emit);
        assert_eq!(d.check_and_record("beta", 10.0, 12.0), DedupVerdict::Emit);
        assert_eq!(d.check_and_record("gamma", 10.0, 12.0), DedupVerdict::Emit);
        // "alpha" is the oldest entry; an out-of-order commit must still
        // be matched against it.
        assert!(d.check_and_record("alpha", 11.0, 12.5).is_duplicate());
    }

    #[test]
    fn empty_and_punctuation_only_text_is_never_recorded() {
        let mut d = deduper();
        assert_eq!(d.check_and_record("", 1.0, 2.0), DedupVerdict::Emit);
        assert_eq!(d.check_and_record("   ", 1.0, 2.0), DedupVerdict::Emit);
        assert_eq!(d.check_and_record("...", 1.0, 2.0), DedupVerdict::Emit);
        assert!(d.is_empty(), "blank text must not become a history key");
    }

    #[test]
    fn reset_clears_state() {
        let mut d = deduper();
        assert_eq!(d.check_and_record("kickoff", 1.0, 2.0), DedupVerdict::Emit);
        assert!(d.check_and_record("kickoff", 1.0, 2.0).is_duplicate());

        d.reset();
        assert!(d.is_empty());
        assert_eq!(
            d.check_and_record("kickoff", 1.0, 2.0),
            DedupVerdict::Emit,
            "a new session starts on a clean timeline"
        );
    }

    #[test]
    fn history_stays_bounded_by_the_time_horizon() {
        let mut d = deduper();
        // Two hours of one-second segments, one every two seconds.
        for i in 0..3600 {
            let start = i as f64 * 2.0;
            assert_eq!(
                d.check_and_record(&format!("segment number {}", i), start, start + 1.0),
                DedupVerdict::Emit
            );
            assert!(
                d.len() <= MAX_HISTORY_ENTRIES,
                "history exceeded the hard cap at i={}",
                i
            );
        }
        // Only the last 30s of timeline survives: ~15 two-second slots.
        assert!(
            d.len() <= 16,
            "expected the horizon to prune, got {}",
            d.len()
        );
    }

    #[test]
    fn hard_cap_bounds_a_burst_of_segments_inside_one_window() {
        let mut d = deduper();
        // Every segment shares the same tiny window, so the time horizon never
        // evicts anything - the entry cap has to.
        for i in 0..(MAX_HISTORY_ENTRIES * 3) {
            assert_eq!(
                d.check_and_record(&format!("burst {}", i), 100.0, 100.2),
                DedupVerdict::Emit
            );
        }
        assert_eq!(d.len(), MAX_HISTORY_ENTRIES);
    }

    #[test]
    fn stale_entries_stop_matching_once_evicted() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("long gone", 0.0, 1.0),
            DedupVerdict::Emit
        );
        // Push the timeline head well past the horizon.
        assert_eq!(
            d.check_and_record("much later", 100.0, 101.0),
            DedupVerdict::Emit
        );
        assert_eq!(d.len(), 1, "the stale entry should have been evicted");
    }

    #[test]
    fn late_arriving_segment_does_not_prune_newer_history() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("recent words", 50.0, 52.0),
            DedupVerdict::Emit
        );
        // A source committing out of order reports an older window.
        assert_eq!(
            d.check_and_record("older words", 40.0, 41.0),
            DedupVerdict::Emit
        );
        assert!(
            d.check_and_record("recent words", 51.0, 53.0)
                .is_duplicate(),
            "the newer entry must survive an out-of-order candidate"
        );
    }

    #[test]
    fn non_finite_and_reversed_windows_are_handled() {
        let mut d = deduper();
        assert_eq!(
            d.check_and_record("nan window", f64::NAN, 2.0),
            DedupVerdict::Emit
        );
        assert!(d.is_empty(), "a non-finite window is not recorded");

        // A reversed window is normalized, so it still matches its mirror.
        assert_eq!(d.check_and_record("reversed", 6.0, 4.0), DedupVerdict::Emit);
        assert!(d.check_and_record("reversed", 4.0, 6.0).is_duplicate());
    }

    mod properties {
        use super::*;
        use proptest::prelude::*;
        use proptest::test_runner::{Config, RngSeed};

        fn config() -> Config {
            Config {
                cases: 512,
                rng_seed: RngSeed::Fixed(0xded0_9),
                failure_persistence: None,
                ..Config::default()
            }
        }

        const TEXTS: [&str; 7] = [
            "Okay, let's start.",
            "okay, let's   start",
            "OKAY, LET'S START!",
            "let's go",
            "Let's go.",
            "...",
            "",
        ];

        #[derive(Debug, Clone)]
        enum Step {
            /// Fresh speech: advance the timeline, then a segment near it.
            Speech {
                advance: f64,
                jitter: f64,
                length: f64,
                text: usize,
            },
            /// The other source's copy of an earlier segment, slightly shifted.
            Echo {
                back: usize,
                shift: f64,
                text: usize,
            },
        }

        fn step() -> impl Strategy<Value = Step> {
            prop_oneof![
                3 => (0.0f64..5.0, -3.0f64..3.0, 0.05f64..20.0, 0..TEXTS.len()).prop_map(
                    |(advance, jitter, length, text)| Step::Speech { advance, jitter, length, text }
                ),
                2 => (0usize..8, -0.3f64..0.3, 0..TEXTS.len())
                    .prop_map(|(back, shift, text)| Step::Echo { back, shift, text }),
            ]
        }

        /// The documented rule, written out independently of the module.
        fn same_speech(a: (f64, f64), b: (f64, f64)) -> bool {
            let overlap = a.1.min(b.1) - a.0.max(b.0);
            overlap > 0.001 && overlap / (a.1 - a.0).min(b.1 - b.0) >= 0.5
        }

        fn normalized(text: &str) -> String {
            text.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase()
                .trim_matches(|c: char| c.is_ascii_punctuation())
                .to_string()
        }

        proptest! {
            #![proptest_config(config())]

            /// With segments up to 20s long and sources out of order by a few
            /// seconds (what the streaming worker produces), the bounded
            /// history decides exactly as an unbounded one would: no words are
            /// dropped unless they repeat an emitted window, and every such
            /// repeat is dropped.
            #[test]
            fn bounded_history_matches_the_unbounded_rule(
                steps in proptest::collection::vec(step(), 1..60),
            ) {
                let mut deduper = TranscriptDeduper::new();
                let mut emitted: Vec<(String, f64, f64)> = Vec::new();
                let mut seen: Vec<(f64, f64)> = Vec::new();
                let mut cursor = 0.0;
                for step in steps {
                    let (text, start, end) = match step {
                        Step::Speech { advance, jitter, length, text } => {
                            cursor += advance;
                            let start = (cursor + jitter).max(0.0);
                            (TEXTS[text], start, start + length)
                        }
                        Step::Echo { back, shift, text } => {
                            let Some(&(start, end)) = seen.iter().rev().nth(back) else {
                                continue;
                            };
                            (TEXTS[text], (start + shift).max(0.0), end + shift)
                        }
                    };
                    // The horizon covers a window of up to 20s arriving up to
                    // 10s behind the newest end seen; anything later is
                    // outside the documented contract.
                    let head = seen.iter().map(|w| w.1).fold(f64::MIN, f64::max);
                    if end < head - 10.0 {
                        continue;
                    }
                    seen.push((start, end));
                    let key = normalized(text);
                    let repeats = emitted
                        .iter()
                        .find(|(t, s, e)| !key.is_empty() && *t == key && same_speech((*s, *e), (start, end)));
                    let verdict = deduper.check_and_record(text, start, end);
                    match (verdict, repeats) {
                        (DedupVerdict::Emit, None) => {
                            if !key.is_empty() {
                                emitted.push((key, start, end));
                            }
                        }
                        (DedupVerdict::Duplicate { previous_start, previous_end }, Some(_)) => {
                            prop_assert!(emitted.iter().any(|(t, s, e)| *t == key
                                && *s == previous_start
                                && *e == previous_end));
                        }
                        (verdict, repeats) => prop_assert!(
                            false,
                            "{:?} for {:?} [{}, {}] but the rule says {:?}",
                            verdict, text, start, end, repeats
                        ),
                    }
                    prop_assert!(deduper.len() <= MAX_HISTORY_ENTRIES);
                }
            }

            /// The hard cap holds for any input, however dense or disordered.
            #[test]
            fn history_never_exceeds_the_cap(
                segments in proptest::collection::vec(
                    (-1.0e3f64..1.0e3, 0.0f64..1.0, 0u32..1000),
                    1..400,
                ),
            ) {
                let mut deduper = TranscriptDeduper::new();
                for (start, length, word) in segments {
                    deduper.check_and_record(&format!("word {word}"), start, start + length);
                    prop_assert!(deduper.len() <= MAX_HISTORY_ENTRIES);
                }
            }
        }
    }

    #[test]
    fn normalization_keeps_internal_punctuation_meaningful() {
        assert_eq!(normalize_text("  Hello,   World!  "), "hello, world");
        assert_eq!(normalize_text("Hello, World!"), "hello, world");
        assert_eq!(normalize_text("...???"), "");
        assert_eq!(normalize_text("don't stop"), "don't stop");
    }
}
