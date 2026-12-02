//! Property tests for the people directory's merge rules: random interleavings
//! of syncs from several sources, the user's edits and disconnects must keep
//! the invariants `mod.rs` documents.

use super::*;
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed};
use std::collections::{HashMap, HashSet};

fn config(cases: u32) -> Config {
    Config {
        cases,
        rng_seed: RngSeed::Fixed(0x5eed_9e09),
        failure_persistence: None,
        ..Config::default()
    }
}

const SOURCES: [&str; 3] = [SOURCE_LINEAR, SOURCE_NOTION, SOURCE_CALENDAR];

fn opt<T: Clone + std::fmt::Debug + 'static>(values: Vec<T>) -> impl Strategy<Value = Option<T>> {
    prop_oneof![Just(None), proptest::sample::select(values).prop_map(Some)]
}

fn input_for(source: &'static str) -> impl Strategy<Value = PersonInput> {
    (
        0..4usize,
        proptest::sample::select(vec!["", "  ", "Dev Patel", "Priya Shah", "dev", "Sam Lee"]),
        opt(vec![
            "",
            "dev@acme.com",
            "DEV@Acme.com",
            "priya@acme.com",
            " sam@acme.com ",
            "ana@acme.com",
        ]),
        opt(vec!["", "Engineer", "PM"]),
        opt(vec!["", "Platform", "Growth"]),
        proptest::collection::vec(
            proptest::sample::select(vec!["Dev", "dev", " P ", ""]),
            0..3,
        ),
        proptest::collection::vec(
            proptest::sample::select(vec!["Offline", "Pricing", "Q3"]),
            0..3,
        ),
    )
        .prop_map(
            move |(ext, name, email, role, team, aliases, projects)| PersonInput {
                source: source.to_string(),
                external_id: format!("e{ext}"),
                name: name.to_string(),
                email: email.map(str::to_string),
                role: role.map(str::to_string),
                team: team.map(str::to_string),
                aliases: aliases.into_iter().map(str::to_string).collect(),
                projects: projects
                    .into_iter()
                    .map(|title| Project {
                        title: title.to_string(),
                        url: None,
                        source: source.to_string(),
                    })
                    .collect(),
            },
        )
}

/// One source's sync. Like the real Linear and Notion listings, a batch names
/// each external id and each address at most once: with repeats, a nameless
/// entry refused early can merge into one created later in the same batch, so
/// a second pass legitimately differs.
fn sync_batch() -> impl Strategy<Value = Vec<PersonInput>> {
    proptest::sample::select(SOURCES.to_vec())
        .prop_flat_map(|source| proptest::collection::vec(input_for(source), 1..4))
        .prop_map(|batch| {
            let mut ids = HashSet::new();
            let mut emails = HashSet::new();
            batch
                .into_iter()
                .filter(|input| ids.insert(input.external_id.clone()))
                .filter(|input| match normalize_email(input.email.as_deref()) {
                    Some(email) => emails.insert(email),
                    None => true,
                })
                .collect()
        })
}

fn edit() -> impl Strategy<Value = PersonEdit> {
    (
        opt(vec!["", "Dev", "Priya Shah"]),
        opt(vec!["", "dev@acme.com", "Me@Acme.com", "priya@acme.com"]),
        opt(vec!["", "Lead"]),
        opt(vec!["", "Infra"]),
        opt(vec![vec![], vec!["Devvy".to_string()]]),
        opt(vec!["", "met at offsite"]),
        opt(vec![true, false]),
    )
        .prop_map(
            |(name, email, role, team, aliases, notes, is_me)| PersonEdit {
                name: name.map(str::to_string),
                email: email.map(str::to_string),
                role: role.map(str::to_string),
                team: team.map(str::to_string),
                aliases,
                notes: notes.map(str::to_string),
                is_me,
            },
        )
}

#[derive(Debug, Clone)]
enum Op {
    Sync(Vec<PersonInput>),
    Edit(usize, PersonEdit),
    Forget(&'static str),
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        5 => sync_batch().prop_map(Op::Sync),
        3 => (0..8usize, edit()).prop_map(|(who, e)| Op::Edit(who, e)),
        1 => proptest::sample::select(SOURCES.to_vec()).prop_map(Op::Forget),
    ]
}

async fn fresh_pool() -> SqlitePool {
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::query("PRAGMA foreign_keys = ON")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::migrate!("./migrations").run(&pool).await.unwrap();
    pool
}

fn field(person: &Person, name: &str) -> String {
    match name {
        "name" => person.name.clone(),
        "email" => format!("{:?}", person.email),
        "role" => format!("{:?}", person.role),
        "team" => format!("{:?}", person.team),
        "aliases" => format!("{:?}", person.aliases),
        "notes" => format!("{:?}", person.notes),
        other => panic!("unknown field {other}"),
    }
}

fn check_invariants(people: &[Person]) -> Result<(), TestCaseError> {
    let mut emails = HashSet::new();
    for person in people {
        prop_assert!(
            !person.name.trim().is_empty(),
            "person without a name: {person:?}"
        );
        if let Some(email) = &person.email {
            prop_assert_eq!(email, &email.trim().to_lowercase());
            prop_assert!(!email.is_empty());
            prop_assert!(emails.insert(email.clone()), "duplicate email {}", email);
        }
    }
    prop_assert!(people.iter().filter(|p| p.is_me).count() <= 1);
    Ok(())
}

async fn apply_sync(pool: &SqlitePool, batch: &[PersonInput]) -> Result<(), TestCaseError> {
    for input in batch {
        if let Err(error) = upsert_from_source(pool, input).await {
            prop_assert_eq!(error.as_str(), "A new person needs a name");
            prop_assert!(input.name.trim().is_empty());
        }
    }
    Ok(())
}

async fn run_ops(ops: Vec<Op>) -> Result<(), TestCaseError> {
    let pool = fresh_pool().await;
    for op in ops {
        let before = list_people(&pool).await.unwrap();
        match &op {
            Op::Sync(batch) => {
                apply_sync(&pool, batch).await?;
                let after = list_people(&pool).await.unwrap();
                let source = &batch[0].source;
                let after_by_id: HashMap<&str, &Person> =
                    after.iter().map(|p| (p.id.as_str(), p)).collect();
                for old in &before {
                    let new = after_by_id
                        .get(old.id.as_str())
                        .ok_or_else(|| TestCaseError::fail("a sync deleted someone"))?;
                    for locked in &old.locked_fields {
                        prop_assert_eq!(
                            field(old, locked),
                            field(new, locked),
                            "sync changed locked field {}",
                            locked
                        );
                    }
                    prop_assert_eq!(new.is_me, old.is_me);
                    let others = |p: &Person| -> Vec<Project> {
                        p.projects
                            .iter()
                            .filter(|pr| &pr.source != source)
                            .cloned()
                            .collect()
                    };
                    prop_assert_eq!(others(old), others(new));
                }
                // Re-applying the same sync changes nothing.
                apply_sync(&pool, batch).await?;
                let again = list_people(&pool).await.unwrap();
                prop_assert_eq!(&after, &again, "re-applying a sync was not idempotent");
            }
            Op::Edit(who, edit) => {
                if before.is_empty() {
                    continue;
                }
                let target = &before[who % before.len()];
                match update_person(&pool, &target.id, edit).await {
                    Ok(_) => {}
                    Err(error) => prop_assert!(
                        error == "A person needs a name"
                            || error.starts_with("Someone else already has the email"),
                        "unexpected edit error {}",
                        error
                    ),
                }
            }
            Op::Forget(source) => {
                forget_source(&pool, source).await.unwrap();
                let after = list_people(&pool).await.unwrap();
                let ids: HashSet<&str> = after.iter().map(|p| p.id.as_str()).collect();
                for old in &before {
                    if !old.locked_fields.is_empty() || old.is_me {
                        prop_assert!(
                            ids.contains(old.id.as_str()),
                            "forget dropped an edited person"
                        );
                    }
                }
                for person in &after {
                    prop_assert!(person.projects.iter().all(|p| p.source != *source));
                    prop_assert!(person.sources.iter().all(|s| s.source != *source));
                }
            }
        }
        check_invariants(&list_people(&pool).await.unwrap())?;
    }
    Ok(())
}

proptest! {
    #![proptest_config(config(64))]

    #[test]
    fn merges_keep_their_invariants(ops in proptest::collection::vec(op(), 1..12)) {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(run_ops(ops))?;
    }
}

// --- resolve_name and vocabulary_for are pure -------------------------------

fn attendee(name: &str, aliases: Vec<String>, n: usize) -> Person {
    Person {
        id: format!("p{n}"),
        name: name.to_string(),
        email: None,
        role: None,
        team: None,
        aliases,
        projects: Vec::new(),
        notes: None,
        is_me: false,
        locked_fields: Vec::new(),
        sources: Vec::new(),
    }
}

fn attendees() -> impl Strategy<Value = Vec<Person>> {
    proptest::collection::vec(
        (
            proptest::sample::select(vec!["Dev Patel", "Dev Shah", "Priya Shah", "dev", "Ana"]),
            proptest::collection::vec(proptest::sample::select(vec!["Dev", "PS", "ana"]), 0..2),
        ),
        0..5,
    )
    .prop_map(|people| {
        people
            .into_iter()
            .enumerate()
            .map(|(n, (name, aliases))| {
                attendee(name, aliases.into_iter().map(str::to_string).collect(), n)
            })
            .collect()
    })
}

proptest! {
    #![proptest_config(config(256))]

    #[test]
    fn resolve_name_returns_only_a_unique_match(
        people in attendees(),
        short in proptest::sample::select(vec!["dev", "DEV ", "Dev Patel", "priya", "ps", "Ana", "", "Shah"]),
    ) {
        let context = MeetingContext { attendees: people.clone(), me: None, vocabulary: Vec::new() };
        let needle = short.trim().to_lowercase();
        let matching: Vec<&Person> = people
            .iter()
            .filter(|p| {
                !needle.is_empty()
                    && (p.name.to_lowercase() == needle
                        || p.name.split(' ').next().unwrap().to_lowercase() == needle
                        || p.aliases.iter().any(|a| a.to_lowercase() == needle))
            })
            .collect();
        match resolve_name(&context, short) {
            Some(found) => {
                prop_assert_eq!(matching.len(), 1);
                prop_assert_eq!(&found.id, &matching[0].id);
            }
            None => prop_assert_ne!(matching.len(), 1),
        }
    }

    #[test]
    fn vocabulary_is_unique_trimmed_and_capped(
        people in proptest::collection::vec(
            (
                "[ A-Za-z]{0,6}",
                proptest::collection::vec("[ a-zA-Z]{0,4}", 0..60),
            ),
            0..8,
        ),
    ) {
        let people: Vec<Person> = people
            .into_iter()
            .enumerate()
            .map(|(n, (name, aliases))| attendee(&name, aliases, n))
            .collect();
        let vocabulary = vocabulary_for(&people);
        prop_assert!(vocabulary.len() <= MAX_VOCABULARY);
        let mut seen = HashSet::new();
        for term in &vocabulary {
            prop_assert_eq!(term, &term.trim().to_string());
            prop_assert!(!term.is_empty());
            prop_assert!(seen.insert(term.to_lowercase()), "duplicate term {}", term);
        }
        // Below the cap nothing is lost.
        let distinct: HashSet<String> = people
            .iter()
            .flat_map(|p| std::iter::once(p.name.clone()).chain(p.aliases.iter().cloned()))
            .map(|t| t.trim().to_lowercase())
            .filter(|t| !t.is_empty())
            .collect();
        if distinct.len() <= MAX_VOCABULARY {
            prop_assert_eq!(distinct.len(), vocabulary.len());
        }
    }
}
