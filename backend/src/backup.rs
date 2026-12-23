use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::write::GzEncoder;
use flate2::Compression;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};

const BACKUP_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const LATEST_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const MID_MATURITY_AGE: Duration = Duration::from_secs(5 * 24 * 60 * 60);
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const LATEST_NAME: &str = "outdraw-latest.db.gz";
const MID_NAME: &str = "outdraw-mid.db.gz";
const OLD_NAME: &str = "outdraw-old.db.gz";
const PRE_MIGRATION_NAME: &str = "outdraw-pre-migration.db.gz";

#[derive(Debug, Clone, Default, Serialize)]
pub struct BackupStatus {
    pub last_attempt_at: Option<i64>,
    pub last_success_at: Option<i64>,
    pub last_error: Option<String>,
}

pub type SharedBackupStatus = Arc<Mutex<BackupStatus>>;

fn now_epoch() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Run the retired 14-day rotation every six hours while keeping a daily latest
/// snapshot and staggering two older generations.
pub async fn run_backup_loop(
    db_path: PathBuf,
    backup_dir: PathBuf,
    cancel: CancellationToken,
    status: SharedBackupStatus,
) {
    let mut interval = tokio::time::interval(BACKUP_CHECK_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = interval.tick() => {}
        }

        let latest = backup_dir.join(LATEST_NAME);
        let needs_backup = match latest.metadata().and_then(|m| m.modified()) {
            Ok(modified) => SystemTime::now()
                .duration_since(modified)
                .map(|age| age >= LATEST_MAX_AGE)
                .unwrap_or(false),
            Err(_) => true,
        };
        if !needs_backup {
            continue;
        }

        let db_path = db_path.clone();
        let backup_dir = backup_dir.clone();
        let result = tokio::task::spawn_blocking(move || {
            daily_rotation(&db_path, &backup_dir, SystemTime::now())
        })
        .await;
        let now = now_epoch();
        match result {
            Ok(Ok(path)) => {
                let mut guard = status.lock().unwrap_or_else(|e| e.into_inner());
                guard.last_attempt_at = Some(now);
                guard.last_success_at = Some(now);
                guard.last_error = None;
                info!(path = %path.display(), "SQLite backup created");
            }
            Ok(Err(error)) => {
                let mut guard = status.lock().unwrap_or_else(|e| e.into_inner());
                guard.last_attempt_at = Some(now);
                guard.last_error = Some(error.clone());
                error!(%error, "SQLite backup failed");
            }
            Err(error) => {
                let mut guard = status.lock().unwrap_or_else(|e| e.into_inner());
                guard.last_attempt_at = Some(now);
                guard.last_error = Some(error.to_string());
                error!(%error, "SQLite backup task failed");
            }
        }
    }
}

/// Daily SQLite maintenance on its own connection.
pub async fn run_maintenance_loop(db_path: PathBuf, cancel: CancellationToken) {
    let start = tokio::time::Instant::now() + MAINTENANCE_INTERVAL;
    let mut interval = tokio::time::interval_at(start, MAINTENANCE_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = interval.tick() => {}
        }
        let db_path = db_path.clone();
        let result = tokio::task::spawn_blocking(move || -> Result<(), String> {
            let conn = Connection::open(&db_path)
                .map_err(|e| format!("open database for maintenance: {e}"))?;
            conn.busy_timeout(Duration::from_secs(30))
                .map_err(|e| format!("set maintenance busy timeout: {e}"))?;
            conn.execute_batch("PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);")
                .map_err(|e| format!("run database maintenance: {e}"))?;
            Ok(())
        })
        .await;
        match result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => warn!(%error, "SQLite maintenance failed"),
            Err(error) => warn!(%error, "SQLite maintenance task failed"),
        }
    }
}

/// Create/rotate the three compressed backup slots.
pub fn daily_rotation(
    db_path: &Path,
    backup_dir: &Path,
    now: SystemTime,
) -> Result<PathBuf, String> {
    fs::create_dir_all(backup_dir)
        .map_err(|e| format!("create backup directory {}: {e}", backup_dir.display()))?;
    let latest = backup_dir.join(LATEST_NAME);
    let mid = backup_dir.join(MID_NAME);
    let old = backup_dir.join(OLD_NAME);

    create_compressed_snapshot(db_path, &latest)?;

    if !mid.exists() {
        atomic_copy(&latest, &mid)?;
    } else {
        let mid_modified = mid
            .metadata()
            .and_then(|m| m.modified())
            .map_err(|e| format!("inspect mid backup {}: {e}", mid.display()))?;
        let age = now.duration_since(mid_modified).unwrap_or_default();
        if age >= MID_MATURITY_AGE {
            if old.exists() {
                if let Err(error) = fs::rename(&mid, &old) {
                    if error.kind() != io::ErrorKind::AlreadyExists {
                        return Err(format!(
                            "promote backup {} -> {}: {error}",
                            mid.display(),
                            old.display()
                        ));
                    }
                    fs::remove_file(&old)
                        .map_err(|e| format!("remove old backup {}: {e}", old.display()))?;
                    fs::rename(&mid, &old).map_err(|e| {
                        format!(
                            "promote backup {} -> {}: {e}",
                            mid.display(),
                            old.display()
                        )
                    })?;
                }
            } else {
                fs::rename(&mid, &old).map_err(|e| {
                    format!(
                        "promote backup {} -> {}: {e}",
                        mid.display(),
                        old.display()
                    )
                })?;
            }
            atomic_copy(&latest, &mid)?;
        }
    }
    Ok(latest)
}

/// Create a compressed snapshot that is never touched by daily rotation.
pub fn create_pre_migration_backup(db_path: &Path, backup_dir: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(backup_dir)
        .map_err(|e| format!("create backup directory {}: {e}", backup_dir.display()))?;
    let target = backup_dir.join(PRE_MIGRATION_NAME);
    create_compressed_snapshot(db_path, &target)?;
    Ok(target)
}

/// VACUUM INTO a temporary SQLite file, verify it with quick_check, compress
/// it to a 0600 `.tmp` gzip file, and atomically rename it into place.
pub fn create_compressed_snapshot(db_path: &Path, target_path: &Path) -> Result<(), String> {
    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create snapshot directory {}: {e}", parent.display()))?;
    }

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp_sqlite = target_path.with_file_name(format!(
        ".outdraw-snapshot-{}-{nonce}.sqlite",
        std::process::id()
    ));
    let temp_gz = target_path.with_file_name(format!(
        "{}.tmp",
        target_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("outdraw")
    ));
    let _ = fs::remove_file(&temp_sqlite);
    let _ = fs::remove_file(&temp_gz);

    let result = (|| -> Result<(), String> {
        let temp_sql = temp_sqlite.to_string_lossy().to_string();
        let conn = Connection::open(db_path)
            .map_err(|e| format!("open source database {}: {e}", db_path.display()))?;
        conn.busy_timeout(Duration::from_secs(30))
            .map_err(|e| format!("set snapshot busy timeout: {e}"))?;
        conn.execute("VACUUM INTO ?1", [&temp_sql])
            .map_err(|e| format!("VACUUM INTO {}: {e}", temp_sqlite.display()))?;
        drop(conn);

        compress_verified_snapshot(&temp_sqlite, target_path)
    })();

    if let Err(error) = result {
        let _ = fs::remove_file(&temp_sqlite);
        let _ = fs::remove_file(&temp_gz);
        return Err(error);
    }
    let _ = fs::remove_file(&temp_sqlite);
    Ok(())
}

fn compress_verified_snapshot(temp_sqlite: &Path, target_path: &Path) -> Result<(), String> {
    verify_sqlite(temp_sqlite)?;

    let temp_gz = target_path.with_file_name(format!(
        "{}.tmp",
        target_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("outdraw")
    ));
    let result = (|| -> Result<(), String> {
        let input = File::open(temp_sqlite)
            .map_err(|e| format!("open snapshot {}: {e}", temp_sqlite.display()))?;
        let output = create_private_file(&temp_gz)
            .map_err(|e| format!("create backup temp {}: {e}", temp_gz.display()))?;
        let mut encoder = GzEncoder::new(output, Compression::default());
        io::copy(&mut std::io::BufReader::new(input), &mut encoder)
            .map_err(|e| format!("compress snapshot {}: {e}", target_path.display()))?;
        let mut output = encoder
            .finish()
            .map_err(|e| format!("finish compressed snapshot {}: {e}", target_path.display()))?;
        output
            .flush()
            .map_err(|e| format!("flush compressed snapshot {}: {e}", target_path.display()))?;
        output
            .sync_all()
            .map_err(|e| format!("sync compressed snapshot {}: {e}", target_path.display()))?;
        drop(output);

        fs::rename(&temp_gz, target_path).map_err(|e| {
            format!(
                "rename backup {} -> {}: {e}",
                temp_gz.display(),
                target_path.display()
            )
        })?;
        set_private_permissions(target_path)?;
        if let Some(parent) = target_path.parent() {
            if let Ok(dir) = File::open(parent) {
                let _ = dir.sync_all();
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp_gz);
    }
    result
}

fn verify_sqlite(path: &Path) -> Result<(), String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("open snapshot for verification {}: {e}", path.display()))?;
    let result: String = conn
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .map_err(|e| format!("quick_check {}: {e}", path.display()))?;
    if result != "ok" {
        return Err(format!(
            "snapshot verification failed for {}: {result}",
            path.display()
        ));
    }
    Ok(())
}

fn atomic_copy(source: &Path, target: &Path) -> Result<(), String> {
    let temp = target.with_file_name(format!(
        "{}.copy.tmp",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("outdraw")
    ));
    let _ = fs::remove_file(&temp);
    let result = (|| -> Result<(), String> {
        fs::copy(source, &temp).map_err(|e| {
            format!(
                "copy backup {} -> {}: {e}",
                source.display(),
                temp.display()
            )
        })?;
        set_private_permissions(&temp)?;
        if let Ok(file) = File::open(&temp) {
            let _ = file.sync_all();
        }
        fs::rename(&temp, target).map_err(|e| {
            format!(
                "rename backup copy {} -> {}: {e}",
                temp.display(),
                target.display()
            )
        })?;
        set_private_permissions(target)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn create_private_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    set_private_permissions(path).map_err(|e| io::Error::other(e))?;
    Ok(file)
}

fn set_private_permissions(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("set backup permissions {}: {e}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "outdraw-backup-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    fn make_source(dir: &Path) -> PathBuf {
        let source = dir.join("source.db");
        fs::create_dir_all(dir).unwrap();
        let conn = Connection::open(&source).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
             INSERT INTO notes (body) VALUES ('hello backup');",
        )
        .unwrap();
        source
    }

    #[test]
    fn daily_rotation_creates_latest_mid_and_promotes_mid_to_old() {
        let root = temp_dir("rotation");
        let source = make_source(&root.join("data"));
        let backups = root.join("backups");

        let now = SystemTime::now();
        let latest = daily_rotation(&source, &backups, now).unwrap();
        assert!(latest.exists());
        assert!(backups.join(MID_NAME).exists());
        assert!(!backups.join(OLD_NAME).exists());

        // Age mid past the five-day maturity threshold.
        let mid = backups.join(MID_NAME);
        let mid_file = OpenOptions::new().write(true).open(&mid).unwrap();
        mid_file
            .set_modified(now - Duration::from_secs(6 * 24 * 60 * 60))
            .unwrap();
        drop(mid_file);

        daily_rotation(&source, &backups, now).unwrap();
        assert!(backups.join(OLD_NAME).exists());
        assert!(backups.join(MID_NAME).exists());

        // Latest and old snapshots are valid gzip-compressed SQLite databases.
        let decoder = flate2::read::GzDecoder::new(File::open(&latest).unwrap());
        let unpacked = root.join("unpacked.db");
        let mut out = File::create(&unpacked).unwrap();
        io::copy(&mut std::io::BufReader::new(decoder), &mut out).unwrap();
        drop(out);
        verify_sqlite(&unpacked).unwrap();

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn pre_migration_backup_is_never_touched_by_daily_rotation() {
        let root = temp_dir("premigration");
        let source = make_source(&root.join("data"));
        let backups = root.join("backups");
        let pre = create_pre_migration_backup(&source, &backups).unwrap();
        let before = fs::read(&pre).unwrap();

        daily_rotation(&source, &backups, SystemTime::now()).unwrap();
        daily_rotation(&source, &backups, SystemTime::now()).unwrap();

        assert!(pre.exists());
        assert_eq!(fs::read(&pre).unwrap(), before);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn failed_quick_check_cleans_temp_files_without_overwriting_existing_snapshot() {
        let root = temp_dir("quick-check");
        fs::create_dir_all(&root).unwrap();
        let bad = root.join("bad.sqlite");
        fs::write(&bad, b"not a sqlite database").unwrap();
        let target = root.join(LATEST_NAME);
        fs::write(&target, b"existing snapshot").unwrap();

        assert!(compress_verified_snapshot(&bad, &target).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"existing snapshot");
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());

        let _ = fs::remove_dir_all(root);
    }
}
