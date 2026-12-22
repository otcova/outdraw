use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::Connection;

pub type Date = (i32, u32, u32);

const BACKUP_PREFIX: &str = "outdraw-";
const BACKUP_SUFFIX: &str = ".db";
const BACKUP_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const DAILY_KEEP_DAYS: i64 = 14;
const MONTHLY_KEEP_DAYS: i64 = 90;

/// Run the backup loop until the process exits.
///
/// The first check runs immediately (so a restarted server gets a backup for
/// today if one is missing), then every six hours. A failure is logged and
/// retried on the next tick; it never stops the HTTP server.
pub async fn run_backup_loop(db_path: PathBuf, backup_dir: PathBuf) {
    let mut interval = tokio::time::interval(BACKUP_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        interval.tick().await;
        let today = utc_today();
        let db_path = db_path.clone();
        let backup_dir = backup_dir.clone();
        match tokio::task::spawn_blocking(move || backup_database(&db_path, &backup_dir, today))
            .await
        {
            Ok(Ok(Some(path))) => {
                eprintln!("SQLite backup created: {}", path.display());
            }
            Ok(Ok(None)) => {}
            Ok(Err(error)) => {
                eprintln!("SQLite backup failed: {error}");
            }
            Err(error) => {
                eprintln!("SQLite backup task failed: {error}");
            }
        }
    }
}

/// Create one UTC-dated snapshot and prune the backup directory.
///
/// Returns `Ok(None)` when today's snapshot already exists. Pruning still
/// runs in that case, so a restart cannot postpone retention cleanup.
pub fn backup_database(
    db_path: &Path,
    backup_dir: &Path,
    today: Date,
) -> Result<Option<PathBuf>, String> {
    fs::create_dir_all(backup_dir)
        .map_err(|e| format!("create backup directory {}: {e}", backup_dir.display()))?;

    let filename = backup_filename(today);
    let final_path = backup_dir.join(&filename);
    let temp_path = backup_dir.join(format!("{filename}.tmp"));
    let created = !final_path.exists();

    if created {
        if let Err(error) = fs::remove_file(&temp_path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(format!(
                    "remove stale backup temp {}: {error}",
                    temp_path.display()
                ));
            }
        }

        let temp_for_sql = temp_path.to_string_lossy().to_string();
        let conn = Connection::open(db_path)
            .map_err(|e| format!("open source database {}: {e}", db_path.display()))?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| format!("set backup busy timeout: {e}"))?;
        conn.execute("VACUUM INTO ?1", [&temp_for_sql])
            .map_err(|e| format!("VACUUM INTO {}: {e}", temp_path.display()))?;
        drop(conn);

        if let Err(error) = fs::rename(&temp_path, &final_path) {
            let _ = fs::remove_file(&temp_path);
            return Err(format!(
                "rename backup {} -> {}: {error}",
                temp_path.display(),
                final_path.display()
            ));
        }
    }

    prune_backups(backup_dir, today)?;
    if created {
        Ok(Some(final_path))
    } else {
        Ok(None)
    }
}

/// Delete backups according to the daily/monthly retention policy.
pub fn prune_backups(backup_dir: &Path, today: Date) -> Result<Vec<PathBuf>, String> {
    let mut files: Vec<(Date, PathBuf)> = Vec::new();
    let entries = fs::read_dir(backup_dir)
        .map_err(|e| format!("read backup directory {}: {e}", backup_dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("read backup directory entry: {e}"))?;
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(date) = parse_backup_date(name) else {
            continue;
        };
        let is_file = entry
            .file_type()
            .map_err(|e| format!("inspect backup file {}: {e}", path.display()))?
            .is_file();
        if is_file {
            files.push((date, path));
        }
    }

    let existing: Vec<Date> = files.iter().map(|(date, _)| *date).collect();
    let delete_dates = select_backups_to_delete(today, &existing);
    let mut deleted = Vec::new();
    for date in delete_dates {
        for (candidate_date, path) in &files {
            if *candidate_date == date && path.exists() {
                match fs::remove_file(path) {
                    Ok(()) => deleted.push(path.clone()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(format!("delete backup {}: {error}", path.display()));
                    }
                }
            }
        }
    }
    Ok(deleted)
}

/// Select backup dates to delete.
///
/// Policy:
/// - keep every backup aged 0..=14 days;
/// - for ages 15..=90, keep the earliest date in each calendar month;
/// - delete everything older than 90 days;
/// - always keep the single most recent backup overall.
pub fn select_backups_to_delete(today: Date, existing: &[Date]) -> Vec<Date> {
    let today_days = days_from_civil(today);
    let mut unique: Vec<Date> = existing.to_vec();
    unique.sort_by_key(|date| days_from_civil(*date));
    unique.dedup();

    let mut monthly_keep: HashMap<(i32, u32), Date> = HashMap::new();
    for date in &unique {
        let age = today_days - days_from_civil(*date);
        if (DAILY_KEEP_DAYS + 1..=MONTHLY_KEEP_DAYS).contains(&age) {
            let month = (date.0, date.1);
            monthly_keep
                .entry(month)
                .and_modify(|earliest| {
                    if days_from_civil(*date) < days_from_civil(*earliest) {
                        *earliest = *date;
                    }
                })
                .or_insert(*date);
        }
    }

    let newest = unique
        .iter()
        .max_by_key(|date| days_from_civil(**date))
        .copied();
    let mut delete = Vec::new();
    for date in &unique {
        let age = today_days - days_from_civil(*date);
        let should_delete = if age <= DAILY_KEEP_DAYS {
            false
        } else if age <= MONTHLY_KEEP_DAYS {
            monthly_keep.get(&(date.0, date.1)) != Some(date)
        } else {
            true
        };
        if should_delete && Some(*date) != newest {
            delete.push(*date);
        }
    }
    delete.sort_by_key(|date| days_from_civil(*date));
    delete
}

fn backup_filename(date: Date) -> String {
    format!(
        "{BACKUP_PREFIX}{:04}-{:02}-{:02}{BACKUP_SUFFIX}",
        date.0, date.1, date.2
    )
}

fn parse_backup_date(name: &str) -> Option<Date> {
    let stem = name
        .strip_prefix(BACKUP_PREFIX)?
        .strip_suffix(BACKUP_SUFFIX)?;
    let mut parts = stem.split('-');
    let year = parts.next()?.parse::<i32>().ok()?;
    let month = parts.next()?.parse::<u32>().ok()?;
    let day = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() || stem.len() != 10 {
        return None;
    }
    let date = (year, month, day);
    if civil_from_days(days_from_civil(date)) != date {
        return None;
    }
    Some(date)
}

fn utc_today() -> Date {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    civil_from_days(seconds.div_euclid(86_400))
}

/// Days since 1970-01-01 for a proleptic Gregorian date.
/// Based on Howard Hinnant's civil-from-days algorithm.
fn days_from_civil(date: Date) -> i64 {
    let (year, month, day) = date;
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month as i32 + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day as i32 - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era as i64 * 146_097 + day_of_era as i64 - 719_468
}

/// Inverse of [`days_from_civil`].
fn civil_from_days(days: i64) -> Date {
    let days = days + 719_468;
    let era = if days >= 0 { days } else { days - 146_096 } / 146_097;
    let day_of_era = days - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    let year = year + if month <= 2 { 1 } else { 0 };
    (year as i32, month as u32, day as u32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};

    fn shift_date(date: Date, days: i64) -> Date {
        civil_from_days(days_from_civil(date) + days)
    }

    #[test]
    fn daily_and_monthly_retention_keeps_recent_and_one_per_month() {
        let today = (2026, 6, 1);
        let existing: Vec<Date> = (0..120).map(|days| shift_date(today, -days)).collect();
        let delete: HashSet<Date> = select_backups_to_delete(today, &existing)
            .into_iter()
            .collect();

        for days in 0..=14 {
            assert!(
                !delete.contains(&shift_date(today, -days)),
                "recent backup {days} days old should be kept"
            );
        }

        let mut monthly: HashMap<(i32, u32), Vec<Date>> = HashMap::new();
        for days in 15..=90 {
            let date = shift_date(today, -days);
            monthly.entry((date.0, date.1)).or_default().push(date);
        }
        for (month, mut dates) in monthly {
            dates.sort_by_key(|date| days_from_civil(*date));
            let keep = dates[0];
            assert!(
                !delete.contains(&keep),
                "earliest {month:?} backup should be kept"
            );
            for date in dates.iter().skip(1) {
                assert!(
                    delete.contains(date),
                    "other {month:?} backups should be deleted"
                );
            }
        }

        for days in 91..120 {
            assert!(
                delete.contains(&shift_date(today, -days)),
                "backup {days} days old should be deleted"
            );
        }
    }

    #[test]
    fn safety_floor_keeps_only_very_old_backup() {
        let today = (2026, 6, 1);
        let old = shift_date(today, -200);
        assert!(select_backups_to_delete(today, &[old]).is_empty());
    }

    #[test]
    fn vacuum_into_creates_readable_wal_snapshot() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "outdraw-backup-test-{}-{nanos}",
            std::process::id()
        ));
        let source = root.join("source.db");
        let backups = root.join("backups");
        fs::create_dir_all(&backups).unwrap();

        let conn = Connection::open(&source).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
             INSERT INTO notes (body) VALUES ('hello backup');",
        )
        .unwrap();

        let today = (2026, 6, 1);
        let created = backup_database(&source, &backups, today)
            .expect("backup should succeed")
            .expect("snapshot should be created");
        assert_eq!(
            created.file_name().and_then(|name| name.to_str()),
            Some("outdraw-2026-06-01.db")
        );

        let snapshot = Connection::open(&created).unwrap();
        let body: String = snapshot
            .query_row("SELECT body FROM notes WHERE id = 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(body, "hello backup");

        assert!(
            backup_database(&source, &backups, today)
                .expect("second check should succeed")
                .is_none(),
            "same-day backup should not be duplicated"
        );

        drop(snapshot);
        drop(conn);
        let _ = fs::remove_dir_all(root);
    }
}
