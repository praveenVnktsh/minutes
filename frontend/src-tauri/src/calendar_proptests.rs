//! Property tests for `expand_ics`: random feeds of single and recurring
//! events (UTC and named time zones, timed and all-day) with EXDATEs and
//! RECURRENCE-ID overrides are compared against an independent model of the
//! occurrences a window should hold.

use super::*;
use chrono::{NaiveDate, NaiveDateTime};
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed};

fn config(cases: u32) -> Config {
    Config {
        cases,
        rng_seed: RngSeed::Fixed(0xca1e_0da2),
        failure_persistence: None,
        ..Config::default()
    }
}

const ZONES: [&str; 4] = ["UTC", "America/New_York", "Europe/Berlin", "Asia/Kolkata"];
const GUESTS: [&str; 4] = [
    "ana@acme.com",
    "dev@acme.com",
    "priya@acme.com",
    "sam@acme.com",
];

#[derive(Debug, Clone)]
enum Change {
    Cancel,
    /// Moved by this many minutes, renamed, and optionally with its own guests.
    Move {
        minutes: i64,
        guests: Vec<usize>,
    },
}

#[derive(Debug, Clone)]
struct Spec {
    zone: &'static str,
    all_day: bool,
    /// Local start: days after 2026-02-20, then hour and minute.
    day: i64,
    hour: u32,
    minute: u32,
    length_minutes: i64,
    /// `None` for a single event; otherwise (step in days, count).
    recurrence: Option<(i64, u32)>,
    exdate: Option<u32>,
    changes: Vec<(u32, Change)>,
    cancelled: bool,
    guests: Vec<usize>,
}

fn guests() -> impl Strategy<Value = Vec<usize>> {
    proptest::sample::subsequence((0..GUESTS.len()).collect::<Vec<_>>(), 0..=3)
}

fn change() -> impl Strategy<Value = Change> {
    prop_oneof![
        Just(Change::Cancel),
        ((-20i64..20).prop_map(|n| n * 30), guests())
            .prop_map(|(minutes, guests)| Change::Move { minutes, guests }),
    ]
}

fn spec() -> impl Strategy<Value = Spec> {
    (
        proptest::sample::select(ZONES.to_vec()),
        proptest::bool::weighted(0.25),
        0i64..30,
        8u32..20,
        proptest::sample::select(vec![0u32, 30]),
        proptest::sample::select(vec![30i64, 60, 90]),
        proptest::option::weighted(
            0.7,
            (proptest::sample::select(vec![1i64, 2, 7, 14]), 1u32..20),
        ),
        proptest::option::of(0u32..20),
        proptest::collection::vec((0u32..20, change()), 0..3),
        proptest::bool::weighted(0.1),
        guests(),
    )
        .prop_map(
            |(
                zone,
                all_day,
                day,
                hour,
                minute,
                length_minutes,
                recurrence,
                exdate,
                changes,
                cancelled,
                guests,
            )| {
                // One override per occurrence, as feeds carry.
                let mut seen = HashSet::new();
                let changes = changes
                    .into_iter()
                    .filter(|(k, _)| seen.insert(*k))
                    .map(|(k, change)| match (all_day, change) {
                        // An all-day occurrence moves by whole days.
                        (true, Change::Move { minutes, guests }) => (
                            k,
                            Change::Move {
                                minutes: (minutes / 30).signum() * 24 * 60,
                                guests,
                            },
                        ),
                        (_, change) => (k, change),
                    })
                    .collect();
                Spec {
                    zone,
                    all_day,
                    day,
                    hour,
                    minute,
                    length_minutes,
                    recurrence,
                    exdate,
                    changes,
                    cancelled: cancelled && recurrence.is_none(),
                    guests,
                }
            },
        )
}

fn base_date() -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 2, 20).unwrap()
}

impl Spec {
    fn local(&self, k: u32) -> NaiveDateTime {
        let step = self.recurrence.map(|(step, _)| step).unwrap_or(0);
        let date = base_date() + Duration::days(self.day + step * i64::from(k));
        if self.all_day {
            date.and_hms_opt(0, 0, 0).unwrap()
        } else {
            date.and_hms_opt(self.hour, self.minute, 0).unwrap()
        }
    }

    fn utc(&self, local: NaiveDateTime) -> DateTime<Utc> {
        if self.all_day {
            // All-day events are anchored at UTC midnight of their date.
            return Utc.from_utc_datetime(&local);
        }
        let tz: chrono_tz::Tz = self.zone.parse().unwrap();
        tz.from_local_datetime(&local)
            .single()
            .unwrap()
            .with_timezone(&Utc)
    }

    fn moved(&self, original: NaiveDateTime, minutes: i64) -> DateTime<Utc> {
        if self.all_day {
            self.utc(original + Duration::minutes(minutes))
        } else {
            self.utc(original) + Duration::minutes(minutes)
        }
    }

    fn length(&self) -> Duration {
        if self.all_day {
            Duration::days(1)
        } else {
            Duration::minutes(self.length_minutes)
        }
    }

    fn stamp(&self, prop: &str, local: NaiveDateTime) -> String {
        if self.all_day {
            format!("{prop};VALUE=DATE:{}\r\n", local.format("%Y%m%d"))
        } else if self.zone == "UTC" {
            format!("{prop}:{}Z\r\n", local.format("%Y%m%dT%H%M%S"))
        } else {
            format!(
                "{prop};TZID={}:{}\r\n",
                self.zone,
                local.format("%Y%m%dT%H%M%S")
            )
        }
    }

    fn attendee_lines(guests: &[usize]) -> String {
        guests
            .iter()
            .map(|g| format!("ATTENDEE;CN=Guest {g}:mailto:{}\r\n", GUESTS[*g]))
            .collect()
    }

    fn ics(&self, uid: &str) -> String {
        let mut out = String::new();
        let start = self.local(0);
        out.push_str(&format!(
            "BEGIN:VEVENT\r\nUID:{uid}\r\nDTSTAMP:20260101T000000Z\r\nSUMMARY:{uid}\r\n"
        ));
        out.push_str(&self.stamp("DTSTART", start));
        out.push_str(&self.stamp("DTEND", start + self.length()));
        if let Some((step, count)) = self.recurrence {
            out.push_str(&format!(
                "RRULE:FREQ=DAILY;INTERVAL={step};COUNT={count}\r\n"
            ));
            if let Some(k) = self.exdate {
                out.push_str(&self.stamp("EXDATE", self.local(k)));
            }
        }
        if self.cancelled {
            out.push_str("STATUS:CANCELLED\r\n");
        }
        out.push_str(&Self::attendee_lines(&self.guests));
        out.push_str("END:VEVENT\r\n");
        if self.recurrence.is_some() {
            for (k, change) in &self.changes {
                let original = self.local(*k);
                out.push_str(&format!(
                    "BEGIN:VEVENT\r\nUID:{uid}\r\nDTSTAMP:20260101T000000Z\r\n"
                ));
                out.push_str(&self.stamp("RECURRENCE-ID", original));
                match change {
                    Change::Cancel => {
                        out.push_str(&format!("SUMMARY:{uid}\r\nSTATUS:CANCELLED\r\n"));
                        out.push_str(&self.stamp("DTSTART", original));
                        out.push_str(&self.stamp("DTEND", original + self.length()));
                    }
                    Change::Move { minutes, guests } => {
                        out.push_str(&format!("SUMMARY:{uid} moved {k}\r\n"));
                        if self.all_day {
                            let moved = original + Duration::minutes(*minutes);
                            out.push_str(&self.stamp("DTSTART", moved));
                            out.push_str(&self.stamp("DTEND", moved + self.length()));
                        } else {
                            // In UTC, so a move never lands in a DST gap.
                            let moved = self.moved(original, *minutes);
                            for (prop, at) in [("DTSTART", moved), ("DTEND", moved + self.length())]
                            {
                                out.push_str(&format!(
                                    "{prop}:{}\r\n",
                                    at.format("%Y%m%dT%H%M%SZ")
                                ));
                            }
                        }
                        out.push_str(&Self::attendee_lines(guests));
                    }
                }
                out.push_str("END:VEVENT\r\n");
            }
        }
        out
    }

    /// The occurrences this event should contribute to the window.
    fn expected(&self, uid: &str, from: DateTime<Utc>, to: DateTime<Utc>) -> Vec<Occurrence> {
        let mut out = Vec::new();
        if self.cancelled {
            return out;
        }
        let emails = |guests: &[usize]| guests.iter().map(|g| GUESTS[*g].to_string()).collect();
        let count = self.recurrence.map(|(_, count)| count).unwrap_or(1);
        for k in 0..count {
            if self.recurrence.is_some() && self.exdate == Some(k) {
                continue;
            }
            let change = self
                .recurrence
                .and_then(|_| self.changes.iter().find(|(c, _)| *c == k));
            let original = self.local(k);
            let (start, title, guests) = match change {
                Some((_, Change::Cancel)) => continue,
                Some((_, Change::Move { minutes, guests })) => (
                    self.moved(original, *minutes),
                    format!("{uid} moved {k}"),
                    if guests.is_empty() {
                        emails(&self.guests)
                    } else {
                        emails(guests)
                    },
                ),
                None => (self.utc(original), uid.to_string(), emails(&self.guests)),
            };
            let end = start + self.length();
            if start <= to && end >= from {
                out.push(Occurrence {
                    uid: uid.to_string(),
                    title,
                    start,
                    end: Some(end),
                    all_day: self.all_day,
                    attendees: guests,
                });
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Occurrence {
    start: DateTime<Utc>,
    uid: String,
    title: String,
    end: Option<DateTime<Utc>>,
    all_day: bool,
    attendees: Vec<String>,
}

/// A feed, optionally with Google's calendar-wide zone (`X-WR-TIMEZONE`),
/// which anchors all-day series.
fn feed(specs: &[Spec], calendar_zone: Option<&str>) -> String {
    let mut out =
        String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Minutes proptest//EN\r\n");
    if let Some(zone) = calendar_zone {
        out.push_str(&format!("X-WR-TIMEZONE:{zone}\r\n"));
    }
    for (n, spec) in specs.iter().enumerate() {
        out.push_str(&spec.ics(&format!("ev{n}")));
    }
    out.push_str("END:VCALENDAR\r\n");
    out
}

proptest! {
    #![proptest_config(config(400))]

    #[test]
    fn expansion_matches_the_model(
        specs in proptest::collection::vec(spec(), 1..4),
        window_offset_hours in 0i64..(24 * 30),
        window_hours in 1i64..(24 * 10),
        calendar_zone in proptest::option::of(proptest::sample::select(vec!["Europe/Berlin", "Asia/Kolkata", "America/New_York"])),
    ) {
        let from = Utc.from_utc_datetime(&base_date().and_hms_opt(0, 0, 0).unwrap())
            + Duration::hours(window_offset_hours);
        let to = from + Duration::hours(window_hours);
        let body = feed(&specs, calendar_zone);
        let events = expand_ics(&body, from, to).unwrap();

        // In order.
        prop_assert!(events.windows(2).all(|w| w[0].start <= w[1].start));

        let mut actual: Vec<Occurrence> = events
            .iter()
            .map(|e| Occurrence {
                uid: e.uid.clone(),
                title: e.title.clone(),
                start: e.start,
                end: e.end,
                all_day: e.all_day,
                attendees: e.attendees.iter().map(|a| a.email.clone()).collect(),
            })
            .collect();
        let mut expected: Vec<Occurrence> = specs
            .iter()
            .enumerate()
            .flat_map(|(n, spec)| spec.expected(&format!("ev{n}"), from, to))
            .collect();
        actual.sort();
        expected.sort();
        prop_assert_eq!(actual, expected, "feed:\n{}", body);
    }
}

#[derive(Debug, Clone)]
struct Line {
    guest: usize,
    upper: bool,
    cn: Option<&'static str>,
    declined: bool,
    room: bool,
    organizer: bool,
}

fn line() -> impl Strategy<Value = Line> {
    (
        0..GUESTS.len(),
        any::<bool>(),
        proptest::option::of(proptest::sample::select(vec![
            "Ana Ruiz",
            "same",
            "\"Patel, Dev\"",
        ])),
        proptest::bool::weighted(0.2),
        proptest::bool::weighted(0.1),
        proptest::bool::weighted(0.15),
    )
        .prop_map(|(guest, upper, cn, declined, room, organizer)| Line {
            guest,
            upper,
            cn,
            declined,
            room,
            organizer,
        })
}

impl Line {
    fn ics(&self) -> String {
        let address = if self.upper {
            GUESTS[self.guest].to_uppercase()
        } else {
            GUESTS[self.guest].to_string()
        };
        let mut params = String::new();
        match self.cn {
            Some("same") => params.push_str(&format!(";CN={address}")),
            Some(cn) => params.push_str(&format!(";CN={cn}")),
            None => {}
        }
        if self.organizer {
            return format!("ORGANIZER{params}:mailto:{address}\r\n");
        }
        if self.room {
            params.push_str(";CUTYPE=ROOM");
        }
        if self.declined {
            params.push_str(";PARTSTAT=DECLINED");
        }
        format!("ATTENDEE{params}:MAILTO:{address}\r\n")
    }

    fn declines(&self) -> bool {
        self.declined && !self.room && !self.organizer
    }
}

proptest! {
    #![proptest_config(config(400))]

    #[test]
    fn attendees_are_unique_lowercase_and_never_declined(
        lines in proptest::collection::vec(line(), 0..8),
    ) {
        // An event has one ORGANIZER.
        let mut organizer_seen = false;
        let lines: Vec<Line> = lines
            .into_iter()
            .filter(|l| !l.organizer || !std::mem::replace(&mut organizer_seen, true))
            .collect();
        let body = format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:a\r\n\
             DTSTAMP:20260101T000000Z\r\nDTSTART:20260301T100000Z\r\nDTEND:20260301T110000Z\r\n\
             SUMMARY:A\r\n{}END:VEVENT\r\nEND:VCALENDAR\r\n",
            lines.iter().map(Line::ics).collect::<String>()
        );
        let from = Utc.with_ymd_and_hms(2026, 3, 1, 0, 0, 0).unwrap();
        let events = expand_ics(&body, from, from + Duration::days(1)).unwrap();
        prop_assert_eq!(events.len(), 1);
        let attendees = &events[0].attendees;
        let mut seen = HashSet::new();
        for attendee in attendees {
            prop_assert_eq!(&attendee.email, &attendee.email.to_lowercase());
            prop_assert!(seen.insert(attendee.email.clone()), "duplicate {}", attendee.email);
            prop_assert!(attendee
                .name
                .as_deref()
                .is_none_or(|name| !name.eq_ignore_ascii_case(&attendee.email)));
        }
        for l in &lines {
            let email = GUESTS[l.guest];
            let declined = lines.iter().any(|o| o.guest == l.guest && o.declines());
            if l.declines() {
                prop_assert!(!seen.contains(email), "declined {} is listed", email);
            }
            if !l.room {
                // Everyone else invited is listed.
                prop_assert_eq!(seen.contains(email), !declined, "{}", email);
            }
            if l.organizer && !declined {
                prop_assert!(attendees.iter().any(|a| a.email == email && a.organizer));
            }
        }
    }
}
