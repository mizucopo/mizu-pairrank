use std::collections::{HashMap, HashSet};
#[cfg(test)]
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};

use crate::models::{ImageAsset, Item, ListState, ListSummary, Tag};
use crate::rating::{
    MODEL_PARAMETERS_JSON, MODEL_VERSION, Preference, Rating, convergence, ranking_ids, update_pair,
};

struct Migration {
    version: u32,
    sql: &'static str,
}

// Released migrations are immutable. Append a new consecutive version for every schema change.
const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        sql: include_str!("../migrations/001_initial.sql"),
    },
    Migration {
        version: 2,
        sql: include_str!("../migrations/002_tags.sql"),
    },
];

const TAG_NAME_MAX_LENGTH: usize = 30;

#[derive(Debug)]
pub struct ImageChange<T> {
    pub value: T,
    pub cleanup_paths: Vec<String>,
}

pub struct ComparisonState {
    pub list: ListState,
    pub pair_counts: HashMap<(i64, i64), u64>,
    pub recent_pairs: Vec<(i64, i64)>,
}

#[derive(Clone)]
struct UndoAnswer {
    list_id: i64,
    revision: u64,
    items: [(i64, Rating, u64); 2],
    comparison_id: i64,
    snapshot_id: i64,
    evicted_snapshots: Vec<(i64, String)>,
}

pub struct Database {
    connection: Connection,
    app_data: Option<Arc<crate::storage::PreparedAppData>>,
    undo_answer: Option<UndoAnswer>,
}

impl Database {
    pub fn app_data(&self) -> Result<Arc<crate::storage::PreparedAppData>, String> {
        self.app_data
            .clone()
            .ok_or_else(|| "保存先がありません。".to_owned())
    }

    pub fn open_in(
        app_data: Arc<crate::storage::PreparedAppData>,
        filename: &std::ffi::OsStr,
    ) -> Result<Self, String> {
        Self::open_in_with(app_data, filename, || {})
    }

    fn open_in_with(
        app_data: Arc<crate::storage::PreparedAppData>,
        filename: &std::ffi::OsStr,
        checkpoint: impl FnOnce(),
    ) -> Result<Self, String> {
        app_data.verify().map_err(|error| error.to_string())?;
        checkpoint();
        let connection = crate::sqlite_vfs::open(app_data.clone(), filename)?;
        app_data.verify().map_err(|error| error.to_string())?;
        Self::initialize(connection, Some(app_data))
    }

    #[cfg(test)]
    pub fn open(path: &Path) -> Result<Self, String> {
        Self::open_with(path, |_| {})
    }

    #[cfg(test)]
    fn open_with(path: &Path, checkpoint: impl FnMut(bool)) -> Result<Self, String> {
        if path == Path::new(":memory:") {
            return Self::initialize(test_connection(path).map_err(db_error)?, None);
        }
        let parent = path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let parent = parent.canonicalize().map_err(|error| error.to_string())?;
        let app_data = Arc::new(
            crate::storage::PreparedAppData::open(parent).map_err(|error| error.to_string())?,
        );
        let filename = path
            .file_name()
            .ok_or_else(|| "保存データのファイル名がありません。".to_owned())?;
        let connection = crate::sqlite_vfs::open_with(app_data.clone(), filename, checkpoint)?;
        app_data.verify().map_err(|error| error.to_string())?;
        Self::initialize(connection, Some(app_data))
    }

    fn initialize(
        mut connection: Connection,
        app_data: Option<Arc<crate::storage::PreparedAppData>>,
    ) -> Result<Self, String> {
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(db_error)?;
        migrate(&mut connection, MIGRATIONS)?;
        connection
            .pragma_update(None, "foreign_keys", true)
            .map_err(db_error)?;
        let database = Self {
            connection,
            app_data,
            undo_answer: None,
        };
        // Never silently interpret stored ratings with a different model or configuration.
        database.list_summaries()?;
        Ok(database)
    }

    pub fn list_summaries(&self) -> Result<Vec<ListSummary>, String> {
        let transaction = self.read_transaction()?;
        let mut statement = transaction
            .prepare("SELECT id FROM lists ORDER BY id")
            .map_err(db_error)?;
        let ids = statement
            .query_map([], |row| row.get::<_, i64>(0))
            .map_err(db_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_error)?;
        ids.into_iter()
            .map(|id| {
                let state = read_list(&transaction, id)?;
                Ok(ListSummary {
                    id,
                    name: state.name,
                    item_count: state.items.len() as u64,
                    comparison_count: state.comparison_count,
                    converged: state.convergence.converged,
                })
            })
            .collect()
    }

    pub fn create_list(&mut self, name: String) -> Result<ListState, String> {
        let name = validated_name(name)?;
        let transaction = self.write_transaction()?;
        transaction
            .execute(
                "INSERT INTO lists (name, model_version, model_parameters) VALUES (?1, ?2, ?3)",
                params![name, MODEL_VERSION, MODEL_PARAMETERS_JSON],
            )
            .map_err(db_error)?;
        let id = transaction.last_insert_rowid();
        reset_snapshots(&transaction, id)?;
        let state = read_list(&transaction, id)?;
        transaction.commit().map_err(db_error)?;
        Ok(state)
    }

    pub fn import_list(
        &mut self,
        list: crate::transfer::PortableList,
        images: Vec<Option<ImageAsset>>,
    ) -> Result<ListState, String> {
        list.validate()?;
        if images.len() != list.items.len() {
            return Err("インポートする画像と項目の数が一致しません。".to_owned());
        }
        let transaction = self.write_transaction()?;
        transaction
            .execute(
                "INSERT INTO lists (name, model_version, model_parameters) VALUES (?1, ?2, ?3)",
                params![list.name, MODEL_VERSION, MODEL_PARAMETERS_JSON],
            )
            .map_err(db_error)?;
        let list_id = transaction.last_insert_rowid();

        let mut tag_ids = HashMap::new();
        for name in list.tags {
            transaction
                .execute(
                    "INSERT INTO tags (list_id, name) VALUES (?1, ?2)",
                    params![list_id, name],
                )
                .map_err(db_error)?;
            tag_ids.insert(name, transaction.last_insert_rowid());
        }

        let initial = Rating::default();
        for (item, image) in list.items.into_iter().zip(images) {
            transaction
                .execute(
                    "INSERT INTO items (list_id, name, image_path, mu, sigma)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        list_id,
                        item.name,
                        image.as_ref().map(|asset| asset.path.as_str()),
                        initial.mu,
                        initial.sigma,
                    ],
                )
                .map_err(db_error)?;
            let item_id = transaction.last_insert_rowid();
            for name in item.tags {
                let tag_id = tag_ids
                    .get(&name)
                    .ok_or_else(|| "インポートするタグが見つかりません。".to_owned())?;
                transaction
                    .execute(
                        "INSERT INTO item_tags (list_id, item_id, tag_id) VALUES (?1, ?2, ?3)",
                        params![list_id, item_id, tag_id],
                    )
                    .map_err(db_error)?;
            }
        }
        reset_snapshots(&transaction, list_id)?;
        let state = read_list(&transaction, list_id)?;
        transaction.commit().map_err(db_error)?;
        Ok(state)
    }

    pub fn duplicate_list(&mut self, source_id: i64) -> Result<ListState, String> {
        let transaction = self.write_transaction()?;
        let source = read_list(&transaction, source_id)?;
        let base_name = format!("{} のコピー", source.name);
        let mut name = base_name.clone();
        let mut number = 2;
        while transaction
            .query_row(
                "SELECT 1 FROM lists WHERE name = ?1 LIMIT 1",
                [&name],
                |_| Ok(()),
            )
            .optional()
            .map_err(db_error)?
            .is_some()
        {
            name = format!("{base_name} ({number})");
            number += 1;
        }
        transaction
            .execute(
                "INSERT INTO lists (name, model_version, model_parameters) VALUES (?1, ?2, ?3)",
                params![name, MODEL_VERSION, MODEL_PARAMETERS_JSON],
            )
            .map_err(db_error)?;
        let list_id = transaction.last_insert_rowid();

        let mut tag_ids = HashMap::new();
        for tag in &source.tags {
            transaction
                .execute(
                    "INSERT INTO tags (list_id, name) VALUES (?1, ?2)",
                    params![list_id, tag.name],
                )
                .map_err(db_error)?;
            tag_ids.insert(tag.id, transaction.last_insert_rowid());
        }

        // read_list presents the current ranking; insert by source ID so a fresh
        // list starts in registration order rather than retaining that ranking.
        let mut items = source.items;
        items.sort_by_key(|item| item.id);
        let initial = Rating::default();
        for item in &items {
            let image = item.image.as_ref();
            transaction
                .execute(
                    "INSERT INTO items (list_id, name, image_path, image_source_url, mu, sigma)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        list_id,
                        item.name,
                        image.map(|asset| asset.path.as_str()),
                        image.and_then(|asset| asset.source_url.as_deref()),
                        initial.mu,
                        initial.sigma,
                    ],
                )
                .map_err(db_error)?;
            let item_id = transaction.last_insert_rowid();
            for old_tag_id in &item.tag_ids {
                let tag_id = tag_ids
                    .get(old_tag_id)
                    .ok_or_else(|| "タグの複製に失敗しました。".to_owned())?;
                transaction
                    .execute(
                        "INSERT INTO item_tags (list_id, item_id, tag_id) VALUES (?1, ?2, ?3)",
                        params![list_id, item_id, tag_id],
                    )
                    .map_err(db_error)?;
            }
        }
        reset_snapshots(&transaction, list_id)?;
        let state = read_list(&transaction, list_id)?;
        transaction.commit().map_err(db_error)?;
        Ok(state)
    }

    pub fn rename_list(&mut self, id: i64, name: String) -> Result<ListState, String> {
        let name = validated_name(name)?;
        self.mutate_list(id, |transaction| {
            transaction
                .execute(
                    "UPDATE lists SET name = ?1 WHERE id = ?2",
                    params![name, id],
                )
                .map_err(db_error)?;
            Ok(())
        })
    }

    pub fn delete_list(&mut self, id: i64) -> Result<ImageChange<()>, String> {
        let transaction = self.write_transaction()?;
        ensure_supported_model(&transaction, id)?;
        let cleanup_paths = read_image_paths(&transaction, id, None)?;
        transaction
            .execute("DELETE FROM lists WHERE id = ?1", [id])
            .map_err(db_error)?;
        transaction.commit().map_err(db_error)?;
        Ok(ImageChange {
            value: (),
            cleanup_paths,
        })
    }

    pub fn get_list(&self, id: i64) -> Result<ListState, String> {
        let transaction = self.read_transaction()?;
        read_list(&transaction, id)
    }

    pub fn create_tag(
        &mut self,
        list_id: i64,
        name: String,
        item_id: Option<i64>,
    ) -> Result<ListState, String> {
        let name = validated_tag_name(name)?;
        self.mutate_list(list_id, |transaction| {
            if let Some(item_id) = item_id {
                ensure_active_item(transaction, list_id, item_id)?;
            }
            ensure_available_tag_name(transaction, list_id, None, &name)?;
            transaction
                .execute(
                    "INSERT INTO tags (list_id, name) VALUES (?1, ?2)",
                    params![list_id, name],
                )
                .map_err(db_error)?;
            if let Some(item_id) = item_id {
                transaction
                    .execute(
                        "INSERT INTO item_tags (list_id, item_id, tag_id) VALUES (?1, ?2, ?3)",
                        params![list_id, item_id, transaction.last_insert_rowid()],
                    )
                    .map_err(db_error)?;
            }
            Ok(())
        })
    }

    pub fn rename_tag(
        &mut self,
        list_id: i64,
        tag_id: i64,
        name: String,
    ) -> Result<ListState, String> {
        let name = validated_tag_name(name)?;
        self.mutate_list(list_id, |transaction| {
            ensure_tag_in_list(transaction, list_id, tag_id)?;
            ensure_available_tag_name(transaction, list_id, Some(tag_id), &name)?;
            require_tag_change(transaction.execute(
                "UPDATE tags SET name = ?1 WHERE id = ?2 AND list_id = ?3",
                params![name, tag_id, list_id],
            ))
        })
    }

    pub fn delete_tag(&mut self, list_id: i64, tag_id: i64) -> Result<ListState, String> {
        self.mutate_list(list_id, |transaction| {
            require_tag_change(transaction.execute(
                "DELETE FROM tags WHERE id = ?1 AND list_id = ?2",
                params![tag_id, list_id],
            ))
        })
    }

    pub fn set_item_tag(
        &mut self,
        list_id: i64,
        item_id: i64,
        tag_id: i64,
        assigned: bool,
    ) -> Result<ListState, String> {
        self.mutate_list(list_id, |transaction| {
            ensure_active_item(transaction, list_id, item_id)?;
            ensure_tag_in_list(transaction, list_id, tag_id)?;
            if assigned {
                transaction
                    .execute(
                        "INSERT INTO item_tags (list_id, item_id, tag_id) VALUES (?1, ?2, ?3)
                         ON CONFLICT(item_id, tag_id) DO NOTHING",
                        params![list_id, item_id, tag_id],
                    )
                    .map_err(db_error)?;
            } else {
                transaction
                    .execute(
                        "DELETE FROM item_tags WHERE list_id = ?1 AND item_id = ?2 AND tag_id = ?3",
                        params![list_id, item_id, tag_id],
                    )
                    .map_err(db_error)?;
            }
            Ok(())
        })
    }

    pub fn comparison_state(&self, list_id: i64) -> Result<ComparisonState, String> {
        let transaction = self.read_transaction()?;
        let list = read_list(&transaction, list_id)?;
        // IDs are shared by all lists and undo leaves gaps. Count saved answers
        // in this list, newest first, within the same snapshot as the ratings.
        let window = list.items.len().saturating_sub(1) as i64;
        let recent_pairs = transaction
            .prepare(
                "SELECT min(a_id, b_id), max(a_id, b_id) FROM comparisons
                 WHERE list_id = ?1 ORDER BY id DESC LIMIT ?2",
            )
            .map_err(db_error)?
            .query_map(params![list_id, window], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(db_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_error)?;
        Ok(ComparisonState {
            list,
            pair_counts: read_pair_counts(&transaction, list_id)?,
            recent_pairs,
        })
    }

    pub fn add_items(&mut self, list_id: i64, names: Vec<String>) -> Result<ListState, String> {
        let names: Vec<String> = names
            .into_iter()
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty())
            .collect();
        if names.is_empty() {
            return Err("項目名を入力してください。".to_owned());
        }
        self.mutate_list(list_id, |transaction| {
            let initial = Rating::default();
            let mut statement = transaction
                .prepare("INSERT INTO items (list_id, name, mu, sigma) VALUES (?1, ?2, ?3, ?4)")
                .map_err(db_error)?;
            for name in names {
                statement
                    .execute(params![list_id, name, initial.mu, initial.sigma])
                    .map_err(db_error)?;
            }
            reset_snapshots(transaction, list_id)
        })
    }

    pub fn rename_item(
        &mut self,
        list_id: i64,
        item_id: i64,
        name: String,
    ) -> Result<ListState, String> {
        let name = validated_name(name)?;
        self.mutate_list(list_id, |transaction| {
            require_item_change(transaction.execute(
                "UPDATE items SET name = ?1 WHERE id = ?2 AND list_id = ?3 AND deleted = 0",
                params![name, item_id, list_id],
            ))
        })
    }

    pub fn delete_item(
        &mut self,
        list_id: i64,
        item_id: i64,
    ) -> Result<ImageChange<ListState>, String> {
        self.mutate_images(list_id, item_id, |transaction| {
            require_item_change(transaction.execute(
                "UPDATE items SET deleted = 1 WHERE id = ?1 AND list_id = ?2 AND deleted = 0",
                params![item_id, list_id],
            ))?;
            transaction
                .execute(
                    "DELETE FROM item_tags WHERE list_id = ?1 AND item_id = ?2",
                    params![list_id, item_id],
                )
                .map_err(db_error)?;
            reset_snapshots(transaction, list_id)
        })
    }

    pub fn set_image(
        &mut self,
        list_id: i64,
        item_id: i64,
        image: Option<ImageAsset>,
    ) -> Result<ImageChange<ListState>, String> {
        self.mutate_images(list_id, item_id, |transaction| {
            require_item_change(transaction.execute(
                "UPDATE items SET image_path = ?1, image_source_url = ?2
                 WHERE id = ?3 AND list_id = ?4 AND deleted = 0",
                params![
                    image.as_ref().map(|image| &image.path),
                    image.as_ref().and_then(|image| image.source_url.as_ref()),
                    item_id,
                    list_id,
                ],
            ))
        })
    }

    pub fn unregistered_item_name(
        &self,
        list_id: i64,
        item_id: i64,
    ) -> Result<Option<String>, String> {
        let transaction = self.read_transaction()?;
        ensure_supported_model(&transaction, list_id)?;
        transaction
            .query_row(
                "SELECT name FROM items WHERE id = ?1 AND list_id = ?2 AND deleted = 0 AND image_path IS NULL",
                params![item_id, list_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)
    }

    pub fn set_image_if_missing(
        &mut self,
        list_id: i64,
        item_id: i64,
        expected_name: String,
        image: ImageAsset,
    ) -> Result<ImageChange<bool>, String> {
        let transaction = self.write_transaction()?;
        ensure_supported_model(&transaction, list_id)?;
        let changed = transaction
            .execute(
                "UPDATE items SET image_path = ?1, image_source_url = ?2
                 WHERE id = ?3 AND list_id = ?4 AND deleted = 0
                   AND image_path IS NULL AND name = ?5",
                params![
                    image.path,
                    image.source_url,
                    item_id,
                    list_id,
                    expected_name,
                ],
            )
            .map_err(db_error)?;
        if changed == 1 {
            transaction
                .execute(
                    "UPDATE lists SET revision = revision + 1 WHERE id = ?1",
                    [list_id],
                )
                .map_err(db_error)?;
            transaction.commit().map_err(db_error)?;
        }
        Ok(ImageChange {
            value: changed == 1,
            cleanup_paths: if changed == 1 {
                Vec::new()
            } else {
                vec![image.path]
            },
        })
    }

    pub fn image_paths(&self) -> Result<HashSet<String>, String> {
        let transaction = self.read_transaction()?;
        transaction
            .prepare("SELECT image_path FROM items WHERE image_path IS NOT NULL AND deleted = 0")
            .map_err(db_error)?
            .query_map([], |row| row.get(0))
            .map_err(db_error)?
            .collect::<Result<_, _>>()
            .map_err(db_error)
    }

    pub fn reset_comparisons(&mut self, list_id: i64) -> Result<ListState, String> {
        self.mutate_list(list_id, |transaction| {
            let initial = Rating::default();
            transaction
                .execute(
                    "UPDATE items SET mu = ?1, sigma = ?2, comparison_count = 0 WHERE list_id = ?3",
                    params![initial.mu, initial.sigma, list_id],
                )
                .map_err(db_error)?;
            transaction
                .execute("DELETE FROM comparisons WHERE list_id = ?1", [list_id])
                .map_err(db_error)?;
            reset_snapshots(transaction, list_id)
        })
    }

    pub fn resume_list(&mut self, list_id: i64) -> Result<ListState, String> {
        let transaction = self.write_transaction()?;
        let mut state = read_list(&transaction, list_id)?;
        // Another instance may already have resumed and made progress.
        if state.convergence.converged {
            reset_snapshots(&transaction, list_id)?;
            transaction
                .execute(
                    "UPDATE lists SET revision = revision + 1 WHERE id = ?1",
                    [list_id],
                )
                .map_err(db_error)?;
            state = read_list(&transaction, list_id)?;
        }
        transaction.commit().map_err(db_error)?;
        Ok(state)
    }

    pub fn answer(
        &mut self,
        list_id: i64,
        a_id: i64,
        b_id: i64,
        answer: Preference,
        expected_revision: u64,
    ) -> Result<ListState, String> {
        let (state, mut undo) = self.mutate_list_with_result(list_id, |transaction| {
            let state = read_list(transaction, list_id)?;
            if state.revision != expected_revision {
                return Err("リストが更新されています。最新の比較を読み直してください。".to_owned());
            }
            if a_id == b_id {
                return Err("異なる2項目を選択してください。".to_owned());
            }
            let a = state.items.iter().find(|item| item.id == a_id);
            let b = state.items.iter().find(|item| item.id == b_id);
            let (Some(a), Some(b)) = (a, b) else {
                return Err("比較する項目が見つかりません。".to_owned());
            };
            let (new_a, new_b) = update_pair(a.rating, b.rating, answer)?;
            for (id, rating) in [(a_id, new_a), (b_id, new_b)] {
                if !rating.mu.is_finite() || !rating.sigma.is_finite() || rating.sigma <= 0.0 {
                    return Err("評価値の計算に失敗しました。回答は保存していません。".to_owned());
                }
                require_item_change(transaction.execute(
                    "UPDATE items SET mu = ?1, sigma = ?2, comparison_count = comparison_count + 1
                     WHERE id = ?3 AND list_id = ?4 AND deleted = 0",
                    params![rating.mu, rating.sigma, id, list_id],
                ))?;
            }
            let preference = serde_json::to_value(answer).map_err(|error| error.to_string())?;
            let preference = preference
                .as_str()
                .ok_or_else(|| "回答の保存形式が不正です。".to_owned())?;
            transaction
                .execute(
                    "INSERT INTO comparisons (list_id, a_id, b_id, preference) VALUES (?1, ?2, ?3, ?4)",
                    params![list_id, a_id, b_id, preference],
                )
                .map_err(db_error)?;
            let comparison_id = transaction.last_insert_rowid();
            append_snapshot(transaction, list_id)?;
            let snapshot_id = transaction.last_insert_rowid();
            let keep = state.items.len().max(20) + 1;
            let evicted_snapshots = transaction
                .prepare(
                    "SELECT id, ranking FROM rank_snapshots WHERE list_id = ?1
                     ORDER BY id DESC LIMIT -1 OFFSET ?2",
                )
                .map_err(db_error)?
                .query_map(params![list_id, keep as i64], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .map_err(db_error)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(db_error)?;
            transaction
                .execute(
                    "DELETE FROM rank_snapshots WHERE list_id = ?1 AND id NOT IN
                     (SELECT id FROM rank_snapshots WHERE list_id = ?1 ORDER BY id DESC LIMIT ?2)",
                    params![list_id, keep as i64],
                )
                .map_err(db_error)?;
            Ok(UndoAnswer {
                list_id,
                revision: state.revision,
                items: [
                    (a.id, a.rating, a.comparison_count),
                    (b.id, b.rating, b.comparison_count),
                ],
                comparison_id,
                snapshot_id,
                evicted_snapshots,
            })
        })?;
        undo.revision = state.revision;
        self.undo_answer = Some(undo);
        Ok(state)
    }

    pub fn undo_answer(
        &mut self,
        list_id: i64,
        expected_revision: u64,
    ) -> Result<ListState, String> {
        let undo = self.undo_answer.clone();
        let state = self.mutate_list(list_id, move |transaction| {
            let current = read_list(transaction, list_id)?;
            if current.revision != expected_revision {
                return Err("リストが更新されています。最新の比較を読み直してください。".to_owned());
            }
            let undo = undo
                .filter(|undo| undo.list_id == list_id)
                .ok_or_else(|| "取り消せる回答がありません。".to_owned())?;
            if undo.revision != expected_revision {
                return Err("リストが更新されています。最新の比較を読み直してください。".to_owned());
            }
            for (id, rating, comparison_count) in undo.items {
                require_item_change(transaction.execute(
                    "UPDATE items SET mu = ?1, sigma = ?2, comparison_count = ?3
                     WHERE id = ?4 AND list_id = ?5 AND deleted = 0",
                    params![
                        rating.mu,
                        rating.sigma,
                        comparison_count as i64,
                        id,
                        list_id
                    ],
                ))?;
            }
            for (sql, id) in [
                (
                    "DELETE FROM comparisons WHERE id = ?1 AND list_id = ?2",
                    undo.comparison_id,
                ),
                (
                    "DELETE FROM rank_snapshots WHERE id = ?1 AND list_id = ?2",
                    undo.snapshot_id,
                ),
            ] {
                let changed = transaction
                    .execute(sql, params![id, list_id])
                    .map_err(db_error)?;
                if changed != 1 {
                    return Err("取り消す回答が見つかりません。".to_owned());
                }
            }
            for (id, ranking) in undo.evicted_snapshots {
                transaction
                    .execute(
                        "INSERT INTO rank_snapshots (id, list_id, ranking) VALUES (?1, ?2, ?3)",
                        params![id, list_id, ranking],
                    )
                    .map_err(db_error)?;
            }
            Ok(())
        })?;
        self.undo_answer = None;
        Ok(state)
    }

    fn read_transaction(&self) -> Result<Transaction<'_>, String> {
        self.verify_storage()?;
        let transaction = self.connection.unchecked_transaction().map_err(db_error)?;
        ensure_supported_schema(&transaction)?;
        Ok(transaction)
    }

    fn write_transaction(&mut self) -> Result<Transaction<'_>, String> {
        self.verify_storage()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        // Keep the writer lock from version validation through the caller's commit.
        ensure_supported_schema(&transaction)?;
        Ok(transaction)
    }

    fn verify_storage(&self) -> Result<(), String> {
        if let Some(app_data) = &self.app_data {
            app_data
                .verify()
                .map_err(|_| "保存先が変更されました。アプリを再起動してください。".to_owned())?;
        }
        Ok(())
    }

    fn mutate_images(
        &mut self,
        list_id: i64,
        item_id: i64,
        operation: impl FnOnce(&Transaction<'_>) -> Result<(), String>,
    ) -> Result<ImageChange<ListState>, String> {
        let (value, cleanup_paths) = self.mutate_list_with_result(list_id, |transaction| {
            let paths = read_image_paths(transaction, list_id, Some(item_id))?;
            operation(transaction)?;
            Ok(paths)
        })?;
        Ok(ImageChange {
            value,
            cleanup_paths,
        })
    }

    fn mutate_list(
        &mut self,
        list_id: i64,
        operation: impl FnOnce(&Transaction<'_>) -> Result<(), String>,
    ) -> Result<ListState, String> {
        self.mutate_list_with_result(list_id, operation)
            .map(|(state, ())| state)
    }

    fn mutate_list_with_result<T>(
        &mut self,
        list_id: i64,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T, String>,
    ) -> Result<(ListState, T), String> {
        let transaction = self.write_transaction()?;
        ensure_supported_model(&transaction, list_id)?;
        let result = operation(&transaction)?;
        transaction
            .execute(
                "UPDATE lists SET revision = revision + 1 WHERE id = ?1",
                [list_id],
            )
            .map_err(db_error)?;
        let state = read_list(&transaction, list_id)?;
        transaction.commit().map_err(db_error)?;
        Ok((state, result))
    }
}

fn read_pair_counts(
    transaction: &Transaction<'_>,
    list_id: i64,
) -> Result<HashMap<(i64, i64), u64>, String> {
    let mut statement = transaction
        .prepare(
            "SELECT min(a_id, b_id), max(a_id, b_id), count(*) FROM comparisons
             WHERE list_id = ?1 GROUP BY min(a_id, b_id), max(a_id, b_id)",
        )
        .map_err(db_error)?;
    statement
        .query_map([list_id], |row| {
            Ok(((row.get(0)?, row.get(1)?), nonnegative_integer(row, 2)?))
        })
        .map_err(db_error)?
        .collect::<Result<HashMap<_, _>, _>>()
        .map_err(db_error)
}

fn read_image_paths(
    transaction: &Transaction<'_>,
    list_id: i64,
    item_id: Option<i64>,
) -> Result<Vec<String>, String> {
    let mut statement = transaction
        .prepare(
            "SELECT DISTINCT image_path FROM items
         WHERE list_id = ?1 AND deleted = 0 AND image_path IS NOT NULL
           AND (?2 IS NULL OR id = ?2)",
        )
        .map_err(db_error)?;
    statement
        .query_map(params![list_id, item_id], |row| row.get(0))
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)
}

#[cfg(test)]
pub(crate) fn test_connection(path: impl AsRef<Path>) -> rusqlite::Result<Connection> {
    crate::sqlite_vfs::initialize()
        .expect("SQLite storage routing must be initialized before test connections");
    Connection::open(path)
}

fn db_error(error: rusqlite::Error) -> String {
    format!("データベース処理に失敗しました: {error}")
}

fn nonnegative_integer(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    value
        .try_into()
        .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(index, value))
}

fn validated_name(name: String) -> Result<String, String> {
    let name = name.trim().to_owned();
    if name.is_empty() {
        Err("名前を入力してください。".to_owned())
    } else {
        Ok(name)
    }
}

fn validated_tag_name(name: String) -> Result<String, String> {
    let name = validated_name(name)?;
    if name.chars().count() > TAG_NAME_MAX_LENGTH {
        Err(format!(
            "タグ名は{TAG_NAME_MAX_LENGTH}文字以内にしてください。"
        ))
    } else {
        Ok(name)
    }
}

fn require_item_change(result: rusqlite::Result<usize>) -> Result<(), String> {
    if result.map_err(db_error)? == 1 {
        Ok(())
    } else {
        Err("項目が見つかりません。".to_owned())
    }
}

fn require_tag_change(result: rusqlite::Result<usize>) -> Result<(), String> {
    if result.map_err(db_error)? == 1 {
        Ok(())
    } else {
        Err("タグが見つかりません。".to_owned())
    }
}

fn ensure_active_item(connection: &Connection, list_id: i64, item_id: i64) -> Result<(), String> {
    let exists: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM items WHERE id = ?1 AND list_id = ?2 AND deleted = 0)",
            params![item_id, list_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if exists {
        Ok(())
    } else {
        Err("項目が見つかりません。".to_owned())
    }
}

fn ensure_tag_in_list(connection: &Connection, list_id: i64, tag_id: i64) -> Result<(), String> {
    let exists: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM tags WHERE id = ?1 AND list_id = ?2)",
            params![tag_id, list_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if exists {
        Ok(())
    } else {
        Err("タグが見つかりません。".to_owned())
    }
}

fn ensure_available_tag_name(
    connection: &Connection,
    list_id: i64,
    except_id: Option<i64>,
    name: &str,
) -> Result<(), String> {
    let exists: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM tags WHERE list_id = ?1 AND name = ?2 AND (?3 IS NULL OR id <> ?3))",
            params![list_id, name, except_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if exists {
        Err("同じ名前のタグが既にあります。".to_owned())
    } else {
        Ok(())
    }
}

fn ensure_supported_model(connection: &Connection, list_id: i64) -> Result<(), String> {
    let stored = connection
        .query_row(
            "SELECT model_version, model_parameters FROM lists WHERE id = ?1",
            [list_id],
            |row| Ok((row.get::<_, u32>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_error)?;
    let Some((version, parameters)) = stored else {
        return Err("リストが見つかりません。".to_owned());
    };
    let stored_parameters = serde_json::from_str::<serde_json::Value>(&parameters);
    let supported_parameters = serde_json::from_str::<serde_json::Value>(MODEL_PARAMETERS_JSON);
    if version != MODEL_VERSION
        || stored_parameters.is_err()
        || supported_parameters.is_err()
        || stored_parameters.ok() != supported_parameters.ok()
    {
        return Err(
            "保存済みの評価モデルに対応していません。対応するアプリを使用してください。".to_owned(),
        );
    }
    Ok(())
}

fn read_items(connection: &Connection, list_id: i64) -> Result<Vec<Item>, String> {
    let mut statement = connection
        .prepare(
            "SELECT id, name, image_path, image_source_url, mu, sigma, comparison_count
             FROM items WHERE list_id = ?1 AND deleted = 0 ORDER BY mu DESC, id ASC",
        )
        .map_err(db_error)?;
    let mut items = statement
        .query_map([list_id], |row| {
            let path: Option<String> = row.get(2)?;
            let source_url = row.get(3)?;
            Ok(Item {
                id: row.get(0)?,
                list_id,
                name: row.get(1)?,
                image: path.map(|path| ImageAsset { path, source_url }),
                rating: Rating {
                    mu: row.get(4)?,
                    sigma: row.get(5)?,
                },
                comparison_count: nonnegative_integer(row, 6)?,
                tag_ids: Vec::new(),
            })
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    let item_indexes: HashMap<i64, usize> = items
        .iter()
        .enumerate()
        .map(|(index, item)| (item.id, index))
        .collect();
    let mut tags = connection
        .prepare("SELECT item_id, tag_id FROM item_tags WHERE list_id = ?1 ORDER BY tag_id")
        .map_err(db_error)?;
    let memberships = tags
        .query_map([list_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(db_error)?;
    for membership in memberships {
        let (item_id, tag_id) = membership.map_err(db_error)?;
        if let Some(index) = item_indexes.get(&item_id) {
            items[*index].tag_ids.push(tag_id);
        }
    }
    Ok(items)
}

fn read_tags(connection: &Connection, list_id: i64) -> Result<Vec<Tag>, String> {
    let mut statement = connection
        .prepare("SELECT id, name FROM tags WHERE list_id = ?1 ORDER BY id")
        .map_err(db_error)?;
    statement
        .query_map([list_id], |row| {
            Ok(Tag {
                id: row.get(0)?,
                list_id,
                name: row.get(1)?,
            })
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)
}

fn read_list(connection: &Transaction<'_>, list_id: i64) -> Result<ListState, String> {
    ensure_supported_model(connection, list_id)?;
    let (name, revision) = connection
        .query_row(
            "SELECT name, revision FROM lists WHERE id = ?1",
            [list_id],
            |row| Ok((row.get(0)?, nonnegative_integer(row, 1)?)),
        )
        .map_err(db_error)?;
    let items = read_items(connection, list_id)?;
    let tags = read_tags(connection, list_id)?;
    let comparison_count = connection
        .query_row(
            "SELECT count(*) FROM comparisons WHERE list_id = ?1",
            [list_id],
            |row| nonnegative_integer(row, 0),
        )
        .map_err(db_error)?;
    let mut statement = connection
        .prepare("SELECT id, ranking FROM rank_snapshots WHERE list_id = ?1 ORDER BY id")
        .map_err(db_error)?;
    let snapshots = statement
        .query_map([list_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    let comparison_window = [
        snapshots.first().map_or(0, |(id, _)| *id),
        snapshots.last().map_or(0, |(id, _)| *id),
    ];
    let snapshots = snapshots
        .into_iter()
        .map(|(_, json)| serde_json::from_str::<Vec<i64>>(&json).map_err(|error| error.to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    let ratings: Vec<_> = items.iter().map(|item| (item.id, item.rating)).collect();
    Ok(ListState {
        id: list_id,
        name,
        revision,
        comparison_window,
        items,
        tags,
        comparison_count,
        convergence: convergence(&ratings, &snapshots),
    })
}

fn append_snapshot(connection: &Connection, list_id: i64) -> Result<(), String> {
    let mut statement = connection
        .prepare("SELECT id, mu, sigma FROM items WHERE list_id = ?1 AND deleted = 0")
        .map_err(db_error)?;
    let ratings = statement
        .query_map([list_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                Rating {
                    mu: row.get(1)?,
                    sigma: row.get(2)?,
                },
            ))
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    let ranking =
        serde_json::to_string(&ranking_ids(&ratings)).map_err(|error| error.to_string())?;
    connection
        .execute(
            "INSERT INTO rank_snapshots (list_id, ranking) VALUES (?1, ?2)",
            params![list_id, ranking],
        )
        .map_err(db_error)?;
    Ok(())
}

fn reset_snapshots(connection: &Connection, list_id: i64) -> Result<(), String> {
    connection
        .execute("DELETE FROM rank_snapshots WHERE list_id = ?1", [list_id])
        .map_err(db_error)?;
    append_snapshot(connection, list_id)
}

fn schema_version(connection: &Connection) -> Result<u32, String> {
    connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(db_error)
}

fn ensure_supported_schema(transaction: &Transaction<'_>) -> Result<(), String> {
    let latest = MIGRATIONS.last().map_or(0, |migration| migration.version);
    validate_schema_version(transaction, schema_version(transaction)?, latest)
}

fn validate_schema_version(
    connection: &Connection,
    current: u32,
    latest: u32,
) -> Result<(), String> {
    if current > latest {
        return Err(format!(
            "データベースのバージョン {current} はこのアプリの対応版 {latest} より新しいため開けません。アプリを更新してください。"
        ));
    }
    if current == 0 {
        let objects: i64 = connection
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'",
                [],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if objects > 0 {
            return Err(
                "バージョン未管理のデータベースです。既存データを保護するため更新を中止しました。"
                    .to_owned(),
            );
        }
    }
    Ok(())
}

fn migrate(connection: &mut Connection, migrations: &[Migration]) -> Result<(), String> {
    for (index, migration) in migrations.iter().enumerate() {
        if migration.version as usize != index + 1 {
            return Err("アプリに含まれるマイグレーションの連番が不正です。".to_owned());
        }
    }
    let latest = migrations.last().map_or(0, |migration| migration.version);
    // Check readability before waiting for the writer lock; decide only from the locked reread.
    schema_version(connection)?;
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    // Validate version and schema together: another process may have initialized or upgraded the DB.
    let current = schema_version(&transaction)?;
    validate_schema_version(&transaction, current, latest)?;
    if current != 0 && current == latest {
        return transaction.commit().map_err(db_error);
    }
    for migration in migrations
        .iter()
        .filter(|migration| migration.version > current)
    {
        transaction.execute_batch(migration.sql).map_err(|error| {
            format!(
                "データベースの更新（バージョン {}）に失敗しました。変更を取り消しました: {error}",
                migration.version
            )
        })?;
        transaction
            .pragma_update(None, "user_version", migration.version)
            .map_err(db_error)?;
    }
    let foreign_key_violations: i64 = transaction
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
            row.get(0)
        })
        .map_err(db_error)?;
    if foreign_key_violations != 0 {
        return Err(
            "データベースの更新で参照関係の不整合が検出されたため、変更を取り消しました。"
                .to_owned(),
        );
    }
    transaction.commit().map_err(db_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set_profile_trace(
        connection: &mut Connection,
        callback: Option<fn(rusqlite::trace::TraceEvent<'_>)>,
    ) {
        let mask = if callback.is_some() {
            rusqlite::trace::TraceEventCodes::SQLITE_TRACE_PROFILE
        } else {
            rusqlite::trace::TraceEventCodes::empty()
        };
        connection
            .trace_v2(mask, callback)
            .expect("must configure the test SQL trace");
    }

    #[test]
    fn profile_trace_can_be_disabled_and_registered_again() {
        thread_local! {
            static PROFILE_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        }
        fn count_profile(event: rusqlite::trace::TraceEvent<'_>) {
            if matches!(event, rusqlite::trace::TraceEvent::Profile(_, _)) {
                PROFILE_COUNT.with(|count| count.set(count.get() + 1));
            }
        }

        let mut connection = Connection::open_in_memory().unwrap();
        PROFILE_COUNT.set(0);
        set_profile_trace(&mut connection, Some(count_profile));
        connection.execute_batch("SELECT 1;").unwrap();
        assert_eq!(PROFILE_COUNT.get(), 1);

        set_profile_trace(&mut connection, None);
        connection.execute_batch("SELECT 2;").unwrap();
        assert_eq!(PROFILE_COUNT.get(), 1);

        set_profile_trace(&mut connection, Some(count_profile));
        connection.execute_batch("SELECT 3;").unwrap();
        assert_eq!(PROFILE_COUNT.get(), 2);
        set_profile_trace(&mut connection, None);
    }

    const FUTURE_SCHEMA_SQL: &str = "CREATE TABLE future_data (value TEXT); INSERT INTO future_data VALUES ('saved by future app');";

    fn upgrade_to_future_schema(connection: &mut Connection) -> Result<(), String> {
        let mut migrations: Vec<_> = MIGRATIONS
            .iter()
            .map(|migration| Migration {
                version: migration.version,
                sql: migration.sql,
            })
            .collect();
        migrations.push(Migration {
            version: migrations.last().unwrap().version + 1,
            sql: FUTURE_SCHEMA_SQL,
        });
        migrate(connection, &migrations)
    }

    fn assert_future_schema_error(result: Result<(), String>) {
        let latest = MIGRATIONS.last().unwrap().version;
        assert_eq!(
            result.unwrap_err(),
            format!(
                "データベースのバージョン {} はこのアプリの対応版 {latest} より新しいため開けません。アプリを更新してください。",
                latest + 1
            )
        );
    }

    type StoredRows = Vec<Vec<rusqlite::types::Value>>;

    fn stored_contents(
        connection: &Connection,
    ) -> std::collections::BTreeMap<&'static str, StoredRows> {
        [
            "PRAGMA user_version",
            "SELECT * FROM sqlite_schema ORDER BY name",
            "SELECT * FROM sqlite_sequence ORDER BY name",
            "SELECT * FROM lists ORDER BY id",
            "SELECT * FROM items ORDER BY id",
            "SELECT * FROM comparisons ORDER BY id",
            "SELECT * FROM rank_snapshots ORDER BY id",
            "SELECT * FROM tags ORDER BY id",
            "SELECT * FROM item_tags ORDER BY item_id, tag_id",
            "SELECT * FROM future_data ORDER BY rowid",
        ]
        .into_iter()
        .map(|sql| {
            let mut statement = connection.prepare(sql).unwrap();
            let columns = statement.column_count();
            let rows = statement
                .query_map([], |row| (0..columns).map(|index| row.get(index)).collect())
                .unwrap()
                .collect::<rusqlite::Result<StoredRows>>()
                .unwrap();
            (sql, rows)
        })
        .collect()
    }

    fn settled_list_with_image(database: &mut Database) -> ListState {
        let mut state = populated_list(database, "Saved list");
        state = database
            .set_image(
                state.id,
                state.items[0].id,
                Some(ImageAsset {
                    path: "saved.png".into(),
                    source_url: Some("https://example.org/saved".into()),
                }),
            )
            .unwrap()
            .value;
        for _ in 0..20 {
            state = database
                .answer(
                    state.id,
                    state.items[0].id,
                    state.items[1].id,
                    Preference::Equal,
                    state.revision,
                )
                .unwrap();
        }
        assert!(state.convergence.converged);
        database
            .create_tag(state.id, "Saved tag".into(), Some(state.items[0].id))
            .unwrap()
    }

    #[derive(Clone, Copy, Debug)]
    enum WriteOperation {
        CreateList,
        ImportList,
        DuplicateList,
        DeleteList,
        ResetComparisons,
        ResumeList,
        RenameList,
        AddItems,
        CreateTag,
        RenameTag,
        DeleteTag,
        SetItemTag,
        RenameItem,
        DeleteItem,
        SetImage,
        RemoveImage,
        Answer,
        UndoAnswer,
    }

    impl WriteOperation {
        const ENTRY_POINTS: [Self; 7] = [
            Self::CreateList,
            Self::ImportList,
            Self::DuplicateList,
            Self::DeleteList,
            Self::ResetComparisons,
            Self::ResumeList,
            Self::RenameList,
        ];
        const ALL: [Self; 18] = [
            Self::CreateList,
            Self::ImportList,
            Self::DuplicateList,
            Self::DeleteList,
            Self::ResetComparisons,
            Self::ResumeList,
            Self::RenameList,
            Self::AddItems,
            Self::CreateTag,
            Self::RenameTag,
            Self::DeleteTag,
            Self::SetItemTag,
            Self::RenameItem,
            Self::DeleteItem,
            Self::SetImage,
            Self::RemoveImage,
            Self::Answer,
            Self::UndoAnswer,
        ];

        fn apply(self, database: &mut Database, state: &ListState) -> Result<(), String> {
            let item_id = state.items[0].id;
            match self {
                Self::CreateList => database.create_list("New list".into()).map(|_| ()),
                Self::ImportList => database
                    .import_list(portable_list(state), vec![None; state.items.len()])
                    .map(|_| ()),
                Self::DuplicateList => database.duplicate_list(state.id).map(|_| ()),
                Self::DeleteList => database.delete_list(state.id).map(|_| ()),
                Self::ResetComparisons => database.reset_comparisons(state.id).map(|_| ()),
                Self::ResumeList => database.resume_list(state.id).map(|_| ()),
                Self::RenameList => database.rename_list(state.id, "Changed".into()).map(|_| ()),
                Self::AddItems => database.add_items(state.id, vec!["New".into()]).map(|_| ()),
                Self::CreateTag => database
                    .create_tag(state.id, "New".into(), None)
                    .map(|_| ()),
                Self::RenameTag => database
                    .rename_tag(state.id, state.tags[0].id, "Changed".into())
                    .map(|_| ()),
                Self::DeleteTag => database.delete_tag(state.id, state.tags[0].id).map(|_| ()),
                Self::SetItemTag => database
                    .set_item_tag(state.id, item_id, state.tags[0].id, false)
                    .map(|_| ()),
                Self::RenameItem => database
                    .rename_item(state.id, item_id, "Changed".into())
                    .map(|_| ()),
                Self::DeleteItem => database.delete_item(state.id, item_id).map(|_| ()),
                Self::SetImage | Self::RemoveImage => database
                    .set_image(
                        state.id,
                        item_id,
                        matches!(self, Self::SetImage).then(|| ImageAsset {
                            path: "replacement.png".into(),
                            source_url: None,
                        }),
                    )
                    .map(|_| ()),
                Self::Answer => database
                    .answer(
                        state.id,
                        item_id,
                        state.items[1].id,
                        Preference::AWeak,
                        state.revision,
                    )
                    .map(|_| ()),
                Self::UndoAnswer => database.undo_answer(state.id, state.revision).map(|_| ()),
            }
        }
    }

    fn read_operations(database: &Database, id: i64) -> [Result<(), String>; 4] {
        [
            database.list_summaries().map(|_| ()),
            database.get_list(id).map(|_| ()),
            database.comparison_state(id).map(|_| ()),
            database.image_paths().map(|_| ()),
        ]
    }

    #[test]
    fn future_schema_rejects_every_write_without_changing_stored_data() {
        for mode in ["DELETE", "WAL"] {
            for operation in WriteOperation::ALL {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join("future.sqlite3");
                let mut database = Database::open(&path).unwrap();
                database
                    .connection
                    .pragma_update(None, "journal_mode", mode)
                    .unwrap();
                let state = settled_list_with_image(&mut database);
                let mut other = test_connection(&path).unwrap();
                upgrade_to_future_schema(&mut other).unwrap();
                let before = stored_contents(&other);

                assert_future_schema_error(operation.apply(&mut database, &state));

                assert_eq!(stored_contents(&other), before, "{mode} {operation:?}");
                assert!(database.connection.is_autocommit());
                other.execute_batch("BEGIN IMMEDIATE; COMMIT").unwrap();
            }
        }
    }

    #[test]
    fn future_schema_rejects_every_read_on_an_existing_connection() {
        for mode in ["DELETE", "WAL"] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("future.sqlite3");
            let mut database = Database::open(&path).unwrap();
            database
                .connection
                .pragma_update(None, "journal_mode", mode)
                .unwrap();
            let state = settled_list_with_image(&mut database);
            let mut other = test_connection(&path).unwrap();
            upgrade_to_future_schema(&mut other).unwrap();
            let before = stored_contents(&other);

            for result in read_operations(&database, state.id) {
                assert_future_schema_error(result);
            }
            assert_eq!(stored_contents(&other), before);
            assert!(database.connection.is_autocommit());
            other.execute_batch("BEGIN EXCLUSIVE; COMMIT").unwrap();
        }
    }

    #[test]
    fn future_schema_is_rechecked_after_waiting_for_a_writer() {
        use std::cell::RefCell;
        use std::sync::mpsc;

        struct BusySignal {
            waiting: mpsc::Sender<()>,
            release: mpsc::Receiver<()>,
        }
        thread_local! {
            static BUSY_SIGNAL: RefCell<Option<BusySignal>> = const { RefCell::new(None) };
        }
        for mode in ["DELETE", "WAL"] {
            for operation in WriteOperation::ENTRY_POINTS {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join("waiting.sqlite3");
                let mut database = Database::open(&path).unwrap();
                database
                    .connection
                    .pragma_update(None, "journal_mode", mode)
                    .unwrap();
                let state = settled_list_with_image(&mut database);
                let mut other = test_connection(&path).unwrap();
                let upgrade = other
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .unwrap();
                upgrade.execute_batch(FUTURE_SCHEMA_SQL).unwrap();
                upgrade
                    .pragma_update(None, "user_version", MIGRATIONS.last().unwrap().version + 1)
                    .unwrap();
                let before = stored_contents(&upgrade);
                let (waiting, notified) = mpsc::channel();
                let (release, released) = mpsc::channel();
                let worker = std::thread::spawn(move || {
                    BUSY_SIGNAL.with(|signal| {
                        *signal.borrow_mut() = Some(BusySignal {
                            waiting,
                            release: released,
                        })
                    });
                    database
                        .connection
                        .busy_handler(Some(|_| {
                            BUSY_SIGNAL.with(|signal| {
                                let Some(signal) = signal.borrow_mut().take() else {
                                    return false;
                                };
                                signal.waiting.send(()).is_ok()
                                    && signal.release.recv_timeout(Duration::from_secs(5)).is_ok()
                            })
                        }))
                        .unwrap();
                    let result = operation.apply(&mut database, &state);
                    (database, result)
                });

                let did_wait = notified.recv_timeout(Duration::from_secs(5));
                let committed = upgrade.commit();
                let _ = release.send(());
                let (database, result) = worker.join().unwrap();
                did_wait.unwrap();
                committed.unwrap();
                assert_future_schema_error(result);
                assert_eq!(stored_contents(&other), before, "{mode} {operation:?}");
                assert!(database.connection.is_autocommit());
                other.execute_batch("BEGIN EXCLUSIVE; COMMIT").unwrap();
            }
        }
    }

    thread_local! {
        static AFTER_SCHEMA_READ: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    }

    fn after_schema_read<T>(
        database: &mut Database,
        action: impl FnOnce() + 'static,
        operation: impl FnOnce(&mut Database) -> T,
    ) -> T {
        fn after_version(event: rusqlite::trace::TraceEvent<'_>) {
            if let rusqlite::trace::TraceEvent::Profile(statement, _) = event
                && statement.sql().contains("user_version")
            {
                let action = AFTER_SCHEMA_READ.with(|pending| pending.borrow_mut().take());
                if let Some(action) = action {
                    action();
                }
            }
        }
        AFTER_SCHEMA_READ.with(|pending| {
            assert!(pending.borrow().is_none());
            *pending.borrow_mut() = Some(Box::new(action));
        });
        set_profile_trace(&mut database.connection, Some(after_version));
        let result = operation(database);
        set_profile_trace(&mut database.connection, None);
        AFTER_SCHEMA_READ.with(|pending| pending.borrow_mut().take());
        result
    }

    #[test]
    fn future_schema_upgrade_cannot_start_between_version_check_and_write() {
        use std::cell::RefCell;
        use std::rc::Rc;

        for mode in ["DELETE", "WAL"] {
            for operation in WriteOperation::ENTRY_POINTS {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join("locked-version.sqlite3");
                let mut database = Database::open(&path).unwrap();
                database
                    .connection
                    .pragma_update(None, "journal_mode", mode)
                    .unwrap();
                let state = settled_list_with_image(&mut database);
                let other = Rc::new(RefCell::new(test_connection(&path).unwrap()));
                other.borrow().busy_timeout(Duration::ZERO).unwrap();
                let writer = other.clone();
                let attempted = Rc::new(RefCell::new(None));
                let observed = attempted.clone();

                after_schema_read(
                    &mut database,
                    move || {
                        let result = writer.borrow().execute_batch("BEGIN IMMEDIATE");
                        if result.is_ok() {
                            let _ = writer.borrow().execute_batch("ROLLBACK");
                        }
                        *observed.borrow_mut() = Some(result);
                    },
                    |database| operation.apply(database, &state),
                )
                .unwrap();

                let attempt = attempted
                    .borrow_mut()
                    .take()
                    .expect("must attempt the upgrade immediately after reading the version");
                assert_eq!(
                    attempt.unwrap_err().sqlite_error_code(),
                    Some(rusqlite::ErrorCode::DatabaseBusy),
                    "{mode} {operation:?}"
                );
                assert!(database.connection.is_autocommit());
                upgrade_to_future_schema(&mut other.borrow_mut()).unwrap();
                let before = stored_contents(&other.borrow());
                assert_future_schema_error(
                    database.create_list("After upgrade".into()).map(|_| ()),
                );
                assert_eq!(stored_contents(&other.borrow()), before);
            }
        }
    }

    #[test]
    fn future_schema_committed_during_a_read_is_rejected_on_the_next_read() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("read-version.sqlite3");
        let mut database = Database::open(&path).unwrap();
        database
            .connection
            .pragma_update(None, "journal_mode", "WAL")
            .unwrap();
        let state = settled_list_with_image(&mut database);
        let before = serde_json::to_value(database.list_summaries().unwrap()).unwrap();
        let mut other = test_connection(&path).unwrap();
        let completed = std::rc::Rc::new(std::cell::RefCell::new(None));
        let observed = completed.clone();

        let summaries = after_schema_read(
            &mut database,
            move || {
                *observed.borrow_mut() =
                    Some(upgrade_to_future_schema(&mut other).and_then(|()| {
                        other
                            .execute("UPDATE lists SET name = 'Changed by future app'", [])
                            .map(|_| ())
                            .map_err(db_error)
                    }));
            },
            |database| database.list_summaries(),
        )
        .unwrap();

        assert_eq!(*completed.borrow(), Some(Ok(())));
        assert_eq!(serde_json::to_value(summaries).unwrap(), before);
        for result in read_operations(&database, state.id) {
            assert_future_schema_error(result);
        }
        assert!(database.connection.is_autocommit());
    }

    #[cfg(unix)]
    #[test]
    fn initialization_preserves_replacement_app_data_contents_and_permissions() {
        use std::os::unix::fs::PermissionsExt;

        for existing in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("app-data");
            let original = root.path().join("original");
            let replacement = root.path().join("replacement");
            std::fs::create_dir(&replacement).unwrap();
            let filename = std::ffi::OsStr::new("pairrank.sqlite3");
            if existing {
                std::fs::write(replacement.join(filename), []).unwrap();
                std::fs::set_permissions(
                    replacement.join(filename),
                    std::fs::Permissions::from_mode(0o640),
                )
                .unwrap();
            }
            let prepared = Arc::new(crate::storage::PreparedAppData::open(path.clone()).unwrap());
            let result = Database::open_in_with(prepared, filename, || {
                std::fs::rename(&path, &original).unwrap();
                std::fs::rename(&replacement, &path).unwrap();
            });
            assert!(result.is_err());
            if existing {
                assert!(std::fs::read(path.join(filename)).unwrap().is_empty());
                assert_eq!(
                    std::fs::metadata(path.join(filename))
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o640
                );
            } else {
                assert!(
                    !path.join(filename).exists(),
                    "initialization created a DB in the replacement directory"
                );
            }
            assert!(!path.join("pairrank.sqlite3-journal").exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn database_open_rejects_a_hardlinked_file_without_changing_the_external_database() {
        use std::os::unix::fs::PermissionsExt;

        for original_mode in [0o600, 0o644] {
            let directory = tempfile::tempdir().unwrap();
            let external = directory.path().join("external.sqlite3");
            let managed = directory.path().join("pairrank.sqlite3");
            test_connection(&external)
                .unwrap()
                .execute_batch("VACUUM")
                .unwrap();
            std::fs::set_permissions(&external, std::fs::Permissions::from_mode(original_mode))
                .unwrap();
            let before = std::fs::read(&external).unwrap();
            assert!(!before.is_empty());
            std::fs::hard_link(&external, &managed).unwrap();

            let result = Database::open(&managed);
            assert!(result.is_err());
            assert_eq!(std::fs::read(&external).unwrap(), before);
            assert_eq!(
                std::fs::metadata(&external).unwrap().permissions().mode() & 0o777,
                original_mode
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_hardlink_added_after_preparation_is_rejected_before_migration() {
        for opened in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let managed = directory.path().join("pairrank.sqlite3");
            let external = directory.path().join("external.sqlite3");
            std::fs::write(&managed, []).unwrap();
            let result = Database::open_with(&managed, |sqlite_opened| {
                if sqlite_opened == opened {
                    std::fs::hard_link(&managed, &external).unwrap();
                }
            });
            assert!(result.is_err());
            assert!(std::fs::read(&external).unwrap().is_empty());
        }
    }

    #[cfg(unix)]
    fn check_ordinary_database_replacement(restore_before_validation: bool) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pairrank.sqlite3");
        let previous = directory.path().join("previous.sqlite3");
        let replacement = directory.path().join("replacement.sqlite3");
        {
            let mut database = Database::open(&path).unwrap();
            database.create_list("Saved rankings".to_owned()).unwrap();
        }
        let original = std::fs::read(&path).unwrap();
        std::fs::write(&replacement, []).unwrap();
        let result = Database::open_with(&path, |opened| {
            if !opened {
                std::fs::rename(&path, &previous).unwrap();
                std::fs::rename(&replacement, &path).unwrap();
            } else if restore_before_validation {
                std::fs::rename(&path, &replacement).unwrap();
                std::fs::rename(&previous, &path).unwrap();
            }
        });
        assert!(result.is_err());
        let (original_path, replacement_path) = if restore_before_validation {
            (&path, &replacement)
        } else {
            (&previous, &path)
        };
        assert_eq!(std::fs::read(original_path).unwrap(), original);
        assert!(std::fs::read(replacement_path).unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn ordinary_database_replacement_after_preparation_is_rejected_before_migration() {
        check_ordinary_database_replacement(false);
    }

    #[cfg(unix)]
    #[test]
    fn ordinary_database_replacement_restored_after_sqlite_open_is_still_rejected() {
        check_ordinary_database_replacement(true);
    }

    #[cfg(unix)]
    #[test]
    fn a_prepared_database_removed_before_sqlite_open_is_not_recreated() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pairrank.sqlite3");
        std::fs::write(&path, []).unwrap();
        let result = Database::open_with(&path, |opened| {
            if !opened {
                std::fs::remove_file(&path).unwrap();
            }
        });
        assert!(result.is_err());
        assert!(!path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn database_preparation_preserves_an_existing_connections_process_lock() {
        const PROBE_PATH: &str = "PAIRRANK_DATABASE_LOCK_PROBE_PATH";
        if let Some(path) = std::env::var_os(PROBE_PATH) {
            let connection = test_connection(std::path::PathBuf::from(path)).unwrap();
            connection.busy_timeout(Duration::ZERO).unwrap();
            let error = connection.execute_batch("BEGIN IMMEDIATE").unwrap_err();
            assert!(matches!(error, rusqlite::Error::SqliteFailure(error, _)
                if error.code == rusqlite::ErrorCode::DatabaseBusy));
            return;
        }

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pairrank.sqlite3");
        let database = Database::open(&path).unwrap();
        database
            .connection
            .execute_batch("BEGIN IMMEDIATE")
            .unwrap();
        {
            let reopened = crate::sqlite_vfs::open(
                database.app_data().unwrap(),
                std::ffi::OsStr::new("pairrank.sqlite3"),
            )
            .unwrap();
            drop(reopened);
        }
        // A different process observes the OS lock, independent of SQLite's
        // in-process bookkeeping for its own connections.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "database::tests::database_preparation_preserves_an_existing_connections_process_lock", "--nocapture"])
            .env(PROBE_PATH, &path)
            .output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(unix)]
    #[test]
    fn sqlite_open_rejects_symlink_replacement_after_file_preparation() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pairrank.sqlite3");
        std::fs::write(&path, []).unwrap();
        let external = directory.path().join("external.sqlite3");
        std::fs::write(&external, []).unwrap();
        std::fs::set_permissions(&external, std::fs::Permissions::from_mode(0o644)).unwrap();
        let result = Database::open_with(&path, |opened| {
            if !opened {
                std::fs::rename(&path, directory.path().join("previous.sqlite3")).unwrap();
                std::os::unix::fs::symlink(&external, &path).unwrap();
            }
        });
        assert!(result.is_err());
        assert!(std::fs::read(&external).unwrap().is_empty());
        assert_eq!(
            std::fs::metadata(&external).unwrap().permissions().mode() & 0o777,
            0o644
        );
        assert!(!directory.path().join("external.sqlite3-journal").exists());
    }

    #[cfg(unix)]
    #[test]
    fn database_opens_through_a_legitimate_parent_directory_alias() {
        let directory = tempfile::tempdir().unwrap();
        let actual = directory.path().join("actual");
        let alias = directory.path().join("alias");
        std::fs::create_dir(&actual).unwrap();
        std::os::unix::fs::symlink(&actual, &alias).unwrap();
        let path = alias.join("pairrank.sqlite3");
        {
            let mut database = Database::open(&path).unwrap();
            database
                .create_list("Saved through alias".to_owned())
                .unwrap();
        }
        let reopened = Database::open(&path).unwrap();
        assert_eq!(
            reopened.list_summaries().unwrap()[0].name,
            "Saved through alias"
        );
        assert!(actual.join("pairrank.sqlite3").is_file());
    }

    fn memory_database() -> Database {
        Database::open(Path::new(":memory:")).unwrap()
    }

    #[test]
    fn native_storage_recovers_hot_journals_and_uncheckpointed_wal_after_exit() {
        const PROBE_PATH: &str = "PAIRRANK_RECOVERY_PROBE_PATH";
        const PROBE_MODE: &str = "PAIRRANK_RECOVERY_PROBE_MODE";
        const PROBE_COMMIT: &str = "PAIRRANK_RECOVERY_PROBE_COMMIT";
        if let Some(path) = std::env::var_os(PROBE_PATH) {
            let database = Database::open(Path::new(&path)).unwrap();
            assert_eq!(database.list_summaries().unwrap()[0].name, "original");
            let mode = std::env::var(PROBE_MODE).unwrap();
            database
                .connection
                .pragma_update(None, "journal_mode", &mode)
                .unwrap();
            database
                .connection
                .pragma_update(None, "wal_autocheckpoint", 0)
                .unwrap();
            if std::env::var(PROBE_COMMIT).unwrap() == "true" {
                database
                    .connection
                    .execute_batch("UPDATE lists SET name='committed in WAL'")
                    .unwrap();
            } else {
                // Spill dirty pages before exiting without a commit.
                database
                    .connection
                    .execute_batch(
                        "PRAGMA cache_size=1;
                         BEGIN IMMEDIATE;
                         UPDATE lists SET name='uncommitted';
                         CREATE TABLE crash_payload(data BLOB);
                         WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100)
                         INSERT INTO crash_payload SELECT randomblob(4096) FROM n;",
                    )
                    .unwrap();
            }
            // Exit without running Connection::drop: leave SQLite's recovery files intact.
            std::process::exit(0);
        }
        for (mode, commit) in [("DELETE", false), ("WAL", true), ("WAL", false)] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("pairrank.sqlite3");
            {
                let mut database = Database::open(&path).unwrap();
                database.create_list("original".to_owned()).unwrap();
            }
            let sidecar = directory.path().join(if mode == "DELETE" {
                "pairrank.sqlite3-journal"
            } else {
                "pairrank.sqlite3-wal"
            });
            let crash = |commit: bool| {
                let output = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "database::tests::native_storage_recovers_hot_journals_and_uncheckpointed_wal_after_exit", "--nocapture"])
                    .env(PROBE_PATH, &path)
                    .env(PROBE_MODE, mode)
                    .env(PROBE_COMMIT, commit.to_string())
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                assert!(std::fs::metadata(&sidecar).unwrap().len() > 32);
            };
            crash(commit);
            if mode == "WAL" && !commit {
                // Recover a WAL with no committed frames, then verify that the next
                // commit survives another crash without an intervening checkpoint.
                crash(true);
            }
            let database = Database::open(&path).unwrap();
            assert_eq!(
                database.list_summaries().unwrap()[0].name,
                if mode == "DELETE" {
                    "original"
                } else {
                    "committed in WAL"
                }
            );
            let integrity: String = database
                .connection
                .query_row("PRAGMA integrity_check", [], |row| row.get(0))
                .unwrap();
            assert_eq!(integrity, "ok");
            assert_eq!(
                database
                    .connection
                    .query_row(
                        "SELECT count(*) FROM sqlite_schema WHERE name='crash_payload'",
                        [],
                        |row| row.get::<_, u32>(0)
                    )
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn a_shared_storage_namespace_survives_the_first_connection_closing() {
        for mode in ["DELETE", "WAL"] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("pairrank.sqlite3");
            let first = Database::open(&path).unwrap();
            first
                .connection
                .pragma_update(None, "journal_mode", mode)
                .unwrap();
            let mut second = Database::open(&path).unwrap();
            // Establish the WAL shared-memory node before releasing its first connection.
            first.list_summaries().unwrap();
            second.list_summaries().unwrap();
            drop(first);
            second
                .create_list("remaining connection".to_owned())
                .unwrap();
            assert_eq!(
                second.list_summaries().unwrap()[0].name,
                "remaining connection"
            );
            drop(second);
            assert_eq!(
                Database::open(&path).unwrap().list_summaries().unwrap()[0].name,
                "remaining connection"
            );
        }
    }

    fn populated_list(database: &mut Database, name: &str) -> ListState {
        let list = database.create_list(name.to_owned()).unwrap();
        database
            .add_items(list.id, vec!["A".to_owned(), "B".to_owned()])
            .unwrap()
    }

    #[test]
    fn deletion_waits_for_another_writer_before_reading_validation() {
        use std::cell::RefCell;
        use std::sync::mpsc;

        enum Event {
            Waiting,
            Finished(Result<(), String>),
        }
        thread_local! {
            static NOTIFY_BUSY: RefCell<Option<mpsc::Sender<Event>>> = const { RefCell::new(None) };
        }

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shared.sqlite3");
        let mut database = Database::open(&path).unwrap();
        let list = populated_list(&mut database, "Delete after another writer");
        let mut other = test_connection(&path).unwrap();
        let writer = other
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        writer
            .execute("UPDATE lists SET name = 'Changed' WHERE id = ?1", [list.id])
            .unwrap();
        let (sender, receiver) = mpsc::channel();
        let delete = std::thread::spawn(move || {
            NOTIFY_BUSY.with(|notify| *notify.borrow_mut() = Some(sender.clone()));
            database
                .connection
                .busy_handler(Some(|_| {
                    NOTIFY_BUSY.with(|notify| {
                        if let Some(sender) = notify.borrow_mut().take() {
                            sender.send(Event::Waiting).unwrap();
                        }
                    });
                    std::thread::sleep(Duration::from_millis(1));
                    true
                }))
                .unwrap();
            sender
                .send(Event::Finished(
                    database.delete_list(list.id).map(|change| change.value),
                ))
                .unwrap();
        });
        let first = receiver.recv_timeout(Duration::from_secs(5)).unwrap();
        writer.commit().unwrap();
        delete.join().unwrap();
        assert!(
            matches!(first, Event::Waiting),
            "deletion must wait for the writer before validation"
        );
        let Event::Finished(result) = receiver.recv_timeout(Duration::from_secs(5)).unwrap() else {
            panic!("missing deletion result");
        };
        result.unwrap();
        assert_eq!(
            other
                .query_row("SELECT count(*) FROM lists", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    fn snapshot_count(database: &Database, list_id: i64) -> i64 {
        database
            .connection
            .query_row(
                "SELECT count(*) FROM rank_snapshots WHERE list_id = ?1",
                [list_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn answer_once(database: &mut Database, state: &ListState) -> ListState {
        database
            .answer(
                state.id,
                state.items[0].id,
                state.items[1].id,
                Preference::AWeak,
                state.revision,
            )
            .unwrap()
    }

    #[test]
    fn new_database_is_initialized_once_and_reopens_without_data_loss() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("rankings.sqlite3");
        let expected = {
            let mut database = Database::open(&path).unwrap();
            assert_eq!(schema_version(&database.connection).unwrap(), 2);
            let state = populated_list(&mut database, "お気に入り");
            let state = answer_once(&mut database, &state);
            let state = database
                .set_image(
                    state.id,
                    state.items[0].id,
                    Some(ImageAsset {
                        path: "/assets/one.png".to_owned(),
                        source_url: Some("https://example.org/one".to_owned()),
                    }),
                )
                .unwrap()
                .value;
            serde_json::to_value(state).unwrap()
        };
        let database = Database::open(&path).unwrap();
        let id = expected["id"].as_i64().unwrap();
        assert_eq!(
            serde_json::to_value(database.get_list(id).unwrap()).unwrap(),
            expected
        );
        assert_eq!(snapshot_count(&database, id), 2);
    }

    #[test]
    fn version_one_database_upgrades_without_losing_list_data() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("upgrade.sqlite3");
        {
            let mut connection = test_connection(&path).unwrap();
            migrate(&mut connection, &MIGRATIONS[..1]).unwrap();
            connection
                .execute(
                    "INSERT INTO lists (name, model_version, model_parameters) VALUES (?1, ?2, ?3)",
                    params!["以前のリスト", MODEL_VERSION, MODEL_PARAMETERS_JSON],
                )
                .unwrap();
            for name in ["A", "B"] {
                connection
                    .execute(
                        "INSERT INTO items (list_id, name, mu, sigma) VALUES (1, ?1, 25, 8)",
                        [name],
                    )
                    .unwrap();
            }
            connection
                .execute("INSERT INTO comparisons (list_id, a_id, b_id, preference) VALUES (1, 1, 2, 'equal')", [])
                .unwrap();
            connection
                .execute(
                    "INSERT INTO rank_snapshots (list_id, ranking) VALUES (1, '[1,2]')",
                    [],
                )
                .unwrap();
            assert_eq!(schema_version(&connection).unwrap(), 1);
        }
        let database = Database::open(&path).unwrap();
        assert_eq!(schema_version(&database.connection).unwrap(), 2);
        let state = database.get_list(1).unwrap();
        assert_eq!(state.name, "以前のリスト");
        assert_eq!(state.items.len(), 2);
        assert_eq!(state.comparison_count, 1);
        assert!(state.tags.is_empty());
        assert!(state.items.iter().all(|item| item.tag_ids.is_empty()));
        assert_eq!(snapshot_count(&database, 1), 1);
    }

    #[test]
    fn tags_persist_multiple_memberships_without_resetting_ranking_progress() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tags.sqlite3");
        let (list_id, item_id, other_id, first_tag, second_tag, progress) = {
            let mut database = Database::open(&path).unwrap();
            let state = populated_list(&mut database, "Tagged");
            let state = answer_once(&mut database, &state);
            let progress = serde_json::to_value(&state.convergence).unwrap();
            let item_id = state.items[0].id;
            let other_id = state.items[1].id;
            let state = database
                .create_tag(state.id, " First ".into(), Some(item_id))
                .unwrap();
            let first_tag = state.tags[0].id;
            let state = database
                .create_tag(state.id, "Second".into(), None)
                .unwrap();
            let second_tag = state.tags[1].id;
            let state = database
                .set_item_tag(state.id, item_id, second_tag, true)
                .unwrap();
            let state = database
                .set_item_tag(state.id, item_id, first_tag, true)
                .unwrap();
            assert_eq!(
                state
                    .items
                    .iter()
                    .find(|item| item.id == item_id)
                    .unwrap()
                    .tag_ids,
                vec![first_tag, second_tag]
            );
            assert_eq!(state.tags[0].name, "First");
            assert_eq!(state.comparison_count, 1);
            assert_eq!(snapshot_count(&database, state.id), 2);
            assert_eq!(serde_json::to_value(&state.convergence).unwrap(), progress);
            (state.id, item_id, other_id, first_tag, second_tag, progress)
        };
        let mut database = Database::open(&path).unwrap();
        let state = database.get_list(list_id).unwrap();
        assert_eq!(state.tags.len(), 2);
        assert_eq!(
            state
                .items
                .iter()
                .find(|item| item.id == item_id)
                .unwrap()
                .tag_ids,
            vec![first_tag, second_tag]
        );
        let state = database
            .rename_tag(list_id, first_tag, " Renamed ".into())
            .unwrap();
        assert_eq!(state.tags[0].name, "Renamed");
        let state = database
            .set_item_tag(list_id, other_id, first_tag, true)
            .unwrap();
        assert_eq!(
            state
                .items
                .iter()
                .find(|item| item.id == other_id)
                .unwrap()
                .tag_ids,
            vec![first_tag]
        );
        let state = database.delete_tag(list_id, first_tag).unwrap();
        assert_eq!(state.tags.len(), 1);
        assert_eq!(
            state
                .items
                .iter()
                .find(|item| item.id == item_id)
                .unwrap()
                .tag_ids,
            vec![second_tag]
        );
        assert!(
            state
                .items
                .iter()
                .find(|item| item.id == other_id)
                .unwrap()
                .tag_ids
                .is_empty()
        );
        assert_eq!(serde_json::to_value(&state.convergence).unwrap(), progress);
        assert_eq!(snapshot_count(&database, list_id), 2);
    }

    #[test]
    fn tag_toggle_from_stale_instance_preserves_other_memberships() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shared-tags.sqlite3");
        let mut first = Database::open(&path).unwrap();
        let list = populated_list(&mut first, "Shared tags");
        let item_id = list.items[0].id;
        let list = first.create_tag(list.id, "First".into(), None).unwrap();
        let list = first.create_tag(list.id, "Second".into(), None).unwrap();
        let first_tag = list.tags[0].id;
        let second_tag = list.tags[1].id;
        let mut second = Database::open(&path).unwrap();
        let stale = second.get_list(list.id).unwrap();
        assert!(stale.items[0].tag_ids.is_empty());

        first
            .set_item_tag(list.id, item_id, first_tag, true)
            .unwrap();
        let state = second
            .set_item_tag(stale.id, item_id, second_tag, true)
            .unwrap();
        assert_eq!(state.items[0].tag_ids, vec![first_tag, second_tag]);

        let state = first
            .set_item_tag(stale.id, item_id, first_tag, false)
            .unwrap();
        assert_eq!(state.items[0].tag_ids, vec![second_tag]);
        assert_eq!(
            second.get_list(list.id).unwrap().items[0].tag_ids,
            vec![second_tag]
        );
    }

    #[test]
    fn rename_deleted_tag_reports_missing_even_when_name_is_taken() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shared-tag-rename.sqlite3");
        let mut first = Database::open(&path).unwrap();
        let list = first.create_list("Shared tags".into()).unwrap();
        let list = first.create_tag(list.id, "Old".into(), None).unwrap();
        let old_tag_id = list.tags[0].id;
        let list = first.create_tag(list.id, "Taken".into(), None).unwrap();
        let mut second = Database::open(&path).unwrap();
        let stale = second.get_list(list.id).unwrap();
        assert!(stale.tags.iter().any(|tag| tag.id == old_tag_id));

        let current = first.delete_tag(list.id, old_tag_id).unwrap();
        assert_eq!(
            second
                .rename_tag(stale.id, old_tag_id, "Taken".into())
                .unwrap_err(),
            "タグが見つかりません。"
        );
        assert_eq!(second.get_list(list.id).unwrap().revision, current.revision);
    }

    #[test]
    fn tag_operations_reject_invalid_names_and_cross_list_or_deleted_items() {
        let mut database = memory_database();
        let first = populated_list(&mut database, "First");
        let second = populated_list(&mut database, "Second");
        let item_id = first.items[0].id;
        let other_item_id = second.items[0].id;
        let state = database
            .create_tag(first.id, "Same".into(), Some(item_id))
            .unwrap();
        let tag_id = state.tags[0].id;
        let other = database.create_tag(second.id, "Same".into(), None).unwrap();
        let other_tag_id = other.tags[0].id;
        let before = serde_json::to_value(database.get_list(first.id).unwrap()).unwrap();
        assert!(database.create_tag(first.id, "  ".into(), None).is_err());
        assert!(
            database
                .create_tag(first.id, " Same ".into(), None)
                .is_err()
        );
        assert!(database.rename_tag(first.id, tag_id, "  ".into()).is_err());
        assert!(
            database
                .rename_tag(first.id, other_tag_id, "Changed".into())
                .is_err()
        );
        assert!(database.delete_tag(first.id, other_tag_id).is_err());
        assert!(
            database
                .create_tag(first.id, "New".into(), Some(other_item_id))
                .is_err()
        );
        assert!(
            database
                .set_item_tag(first.id, item_id, other_tag_id, true)
                .is_err()
        );
        assert!(
            database
                .set_item_tag(first.id, other_item_id, tag_id, true)
                .is_err()
        );
        assert_eq!(
            serde_json::to_value(database.get_list(first.id).unwrap()).unwrap(),
            before
        );
        let deleted = database.delete_item(first.id, item_id).unwrap().value;
        assert!(
            database
                .set_item_tag(first.id, item_id, tag_id, false)
                .is_err()
        );
        assert!(
            database
                .create_tag(first.id, "New".into(), Some(item_id))
                .is_err()
        );
        assert_eq!(
            database
                .connection
                .query_row(
                    "SELECT count(*) FROM item_tags WHERE item_id = ?1",
                    [item_id],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        assert_eq!(deleted.tags.len(), 1);
    }

    #[test]
    fn tag_names_are_limited_to_30_unicode_characters_after_trimming() {
        let mut database = memory_database();
        let list = database.create_list("Tags".into()).unwrap();
        let valid_name = format!("{}😀", "あ".repeat(29));
        let too_long = format!("{}😀", "あ".repeat(30));
        let state = database
            .create_tag(list.id, format!(" {valid_name} "), None)
            .unwrap();
        let tag_id = state.tags[0].id;
        assert_eq!(state.tags[0].name, valid_name);
        assert_eq!(
            database
                .create_tag(list.id, too_long.clone(), None)
                .unwrap_err(),
            "タグ名は30文字以内にしてください。"
        );
        assert_eq!(
            database.rename_tag(list.id, tag_id, too_long).unwrap_err(),
            "タグ名は30文字以内にしてください。"
        );
        assert_eq!(database.get_list(list.id).unwrap().tags[0].name, valid_name);
        let renamed = format!("{}😀", "い".repeat(29));
        let state = database
            .rename_tag(list.id, tag_id, format!(" {renamed} "))
            .unwrap();
        assert_eq!(state.tags[0].name, renamed);
    }

    #[test]
    fn existing_long_tag_names_remain_readable_and_deletable() {
        let mut database = memory_database();
        let list = database.create_list("Tags".into()).unwrap();
        let old_name = format!("https://example.com/{}", "long-segment".repeat(8));
        database
            .connection
            .execute(
                "INSERT INTO tags (list_id, name) VALUES (?1, ?2)",
                params![list.id, old_name],
            )
            .unwrap();
        let state = database.get_list(list.id).unwrap();
        assert_eq!(state.tags[0].name, old_name);

        let state = database.delete_tag(list.id, state.tags[0].id).unwrap();
        assert!(state.tags.is_empty());
    }

    #[test]
    fn concurrent_initial_migration_does_not_misclassify_the_database_as_unmanaged() {
        use std::cell::RefCell;
        use std::rc::Rc;

        thread_local! {
            static MIGRATE_AFTER_VERSION: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
        }
        fn after_version(event: rusqlite::trace::TraceEvent<'_>) {
            if let rusqlite::trace::TraceEvent::Profile(statement, _) = event
                && statement.sql().contains("user_version")
            {
                let migrate = MIGRATE_AFTER_VERSION.with(|pending| pending.borrow_mut().take());
                if let Some(migrate) = migrate {
                    migrate();
                }
            }
        }

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("initial-migration.sqlite3");
        let mut first = test_connection(&path).unwrap();
        first.pragma_update(None, "journal_mode", "WAL").unwrap();
        let mut second = test_connection(&path).unwrap();
        let result = Rc::new(RefCell::new(None));
        let completed = result.clone();
        MIGRATE_AFTER_VERSION.with(|pending| {
            *pending.borrow_mut() = Some(Box::new(move || {
                *completed.borrow_mut() = Some(migrate(&mut second, MIGRATIONS).and_then(|()| {
                    second.execute(
                        "INSERT INTO lists (name, model_version, model_parameters) VALUES (?1, ?2, ?3)",
                        params!["Created by another instance", MODEL_VERSION, MODEL_PARAMETERS_JSON],
                    ).map(|_| ()).map_err(db_error)
                }));
            }));
        });
        set_profile_trace(&mut first, Some(after_version));
        let migrated = migrate(&mut first, MIGRATIONS);
        set_profile_trace(&mut first, None);
        MIGRATE_AFTER_VERSION.with(|pending| pending.borrow_mut().take());
        assert_eq!(*result.borrow(), Some(Ok(())));
        migrated.unwrap();
        assert_eq!(schema_version(&first).unwrap(), 2);
        let name: String = first
            .query_row("SELECT name FROM lists", [], |row| row.get(0))
            .unwrap();
        assert_eq!(name, "Created by another instance");
    }

    #[test]
    fn concurrent_upgrade_is_rechecked_after_an_initial_same_version_read() {
        use std::cell::RefCell;
        use std::rc::Rc;

        thread_local! {
            static UPGRADE_AFTER_VERSION: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
        }
        fn after_version(event: rusqlite::trace::TraceEvent<'_>) {
            if let rusqlite::trace::TraceEvent::Profile(statement, _) = event
                && statement.sql().contains("user_version")
            {
                let upgrade = UPGRADE_AFTER_VERSION.with(|pending| pending.borrow_mut().take());
                if let Some(upgrade) = upgrade {
                    upgrade();
                }
            }
        }

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("concurrent-upgrade.sqlite3");
        let mut first = test_connection(&path).unwrap();
        first.pragma_update(None, "journal_mode", "WAL").unwrap();
        migrate(&mut first, MIGRATIONS).unwrap();
        let mut second = test_connection(&path).unwrap();
        let result = Rc::new(RefCell::new(None));
        let completed = result.clone();
        UPGRADE_AFTER_VERSION.with(|pending| {
            *pending.borrow_mut() = Some(Box::new(move || {
                let migrations = [
                    Migration { version: 1, sql: MIGRATIONS[0].sql },
                    Migration { version: 2, sql: MIGRATIONS[1].sql },
                    Migration {
                        version: 3,
                        sql: "CREATE TABLE future_data (value TEXT); INSERT INTO future_data VALUES ('saved by v3');",
                    },
                ];
                *completed.borrow_mut() = Some(migrate(&mut second, &migrations));
            }));
        });
        set_profile_trace(&mut first, Some(after_version));
        let migrated = migrate(&mut first, MIGRATIONS);
        set_profile_trace(&mut first, None);
        UPGRADE_AFTER_VERSION.with(|pending| pending.borrow_mut().take());
        assert_eq!(*result.borrow(), Some(Ok(())));
        assert!(migrated.unwrap_err().contains("バージョン 3"));
        assert_eq!(schema_version(&first).unwrap(), 3);
        let saved: String = first
            .query_row("SELECT value FROM future_data", [], |row| row.get(0))
            .unwrap();
        assert_eq!(saved, "saved by v3");
        assert!(first.is_autocommit());
    }

    #[test]
    fn pending_migrations_preserve_data_and_apply_in_order_as_one_upgrade() {
        let mut connection = test_connection(Path::new(":memory:")).unwrap();
        migrate(&mut connection, &MIGRATIONS[..1]).unwrap();
        connection
            .execute(
                "INSERT INTO lists (name, model_version, model_parameters) VALUES ('before', 1, '{}')",
                [],
            )
            .unwrap();
        let migrations = [
            Migration {
                version: 1,
                sql: MIGRATIONS[0].sql,
            },
            Migration {
                version: 2,
                sql: "ALTER TABLE lists ADD COLUMN note TEXT NOT NULL DEFAULT 'kept';",
            },
            Migration {
                version: 3,
                sql: "UPDATE lists SET name = name || '-after', note = note || '-updated';",
            },
        ];
        migrate(&mut connection, &migrations).unwrap();
        assert_eq!(schema_version(&connection).unwrap(), 3);
        let values: (String, String) = connection
            .query_row("SELECT name, note FROM lists", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(
            values,
            ("before-after".to_owned(), "kept-updated".to_owned())
        );
        migrate(&mut connection, &migrations).unwrap();
        let name: String = connection
            .query_row("SELECT name FROM lists", [], |row| row.get(0))
            .unwrap();
        assert_eq!(name, "before-after");
    }

    #[test]
    fn failed_upgrade_rolls_back_every_pending_schema_data_and_version_change() {
        let mut connection = test_connection(Path::new(":memory:")).unwrap();
        migrate(&mut connection, &MIGRATIONS[..1]).unwrap();
        connection.execute(
            "INSERT INTO lists (name, model_version, model_parameters) VALUES ('original', 1, '{}')",
            [],
        ).unwrap();
        let migrations = [
            Migration {
                version: 1,
                sql: MIGRATIONS[0].sql,
            },
            Migration {
                version: 2,
                sql: "ALTER TABLE lists ADD COLUMN note TEXT; UPDATE lists SET name = 'changed';",
            },
            Migration {
                version: 3,
                sql: "CREATE TABLE temporary_upgrade (id INTEGER); INSERT INTO missing_table VALUES (1);",
            },
        ];
        assert!(migrate(&mut connection, &migrations).is_err());
        assert_eq!(schema_version(&connection).unwrap(), 1);
        let name: String = connection
            .query_row("SELECT name FROM lists", [], |row| row.get(0))
            .unwrap();
        assert_eq!(name, "original");
        assert!(connection.prepare("SELECT note FROM lists").is_err());
        assert!(
            connection
                .prepare("SELECT * FROM temporary_upgrade")
                .is_err()
        );
        assert!(connection.is_autocommit());
        migrate(&mut connection, MIGRATIONS).unwrap();
    }

    #[test]
    fn failed_initial_migration_leaves_an_empty_unversioned_database() {
        let mut connection = test_connection(Path::new(":memory:")).unwrap();
        let migrations = [Migration {
            version: 1,
            sql: "CREATE TABLE partial (id INTEGER); INSERT INTO missing_table VALUES (1);",
        }];
        assert!(migrate(&mut connection, &migrations).is_err());
        assert_eq!(schema_version(&connection).unwrap(), 0);
        assert!(connection.prepare("SELECT * FROM partial").is_err());
        migrate(&mut connection, MIGRATIONS).unwrap();
    }

    #[test]
    fn migration_rejects_broken_references_before_commit() {
        let mut connection = test_connection(Path::new(":memory:")).unwrap();
        migrate(&mut connection, &MIGRATIONS[..1]).unwrap();
        // Table-rebuild migrations may run with immediate foreign key enforcement disabled.
        connection
            .pragma_update(None, "foreign_keys", false)
            .unwrap();
        let migrations = [
            Migration {
                version: 1,
                sql: MIGRATIONS[0].sql,
            },
            Migration {
                version: 2,
                sql: "INSERT INTO items (list_id, name, mu, sigma) VALUES (999, 'orphan', 25, 8);",
            },
        ];
        assert!(
            migrate(&mut connection, &migrations)
                .unwrap_err()
                .contains("参照関係")
        );
        assert_eq!(schema_version(&connection).unwrap(), 1);
        let count: i64 = connection
            .query_row("SELECT count(*) FROM items", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn newer_or_unmanaged_databases_are_not_changed() {
        let mut connection = test_connection(Path::new(":memory:")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE existing (value TEXT); INSERT INTO existing VALUES ('saved');",
            )
            .unwrap();
        assert!(
            migrate(&mut connection, MIGRATIONS)
                .unwrap_err()
                .contains("未管理")
        );
        assert_eq!(schema_version(&connection).unwrap(), 0);
        connection.pragma_update(None, "user_version", 99).unwrap();
        assert!(
            migrate(&mut connection, MIGRATIONS)
                .unwrap_err()
                .contains("アプリを更新")
        );
        assert_eq!(schema_version(&connection).unwrap(), 99);
        let value: String = connection
            .query_row("SELECT value FROM existing", [], |row| row.get(0))
            .unwrap();
        assert_eq!(value, "saved");
        assert!(connection.prepare("SELECT * FROM lists").is_err());
    }

    #[test]
    fn unmanaged_table_with_similar_sqlite_prefix_is_not_mistaken_for_internal_metadata() {
        let mut connection = test_connection(Path::new(":memory:")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE sqliteBackup (value TEXT); INSERT INTO sqliteBackup VALUES ('saved');",
            )
            .unwrap();
        assert!(
            migrate(&mut connection, MIGRATIONS)
                .unwrap_err()
                .contains("未管理")
        );
        assert_eq!(schema_version(&connection).unwrap(), 0);
        let value: String = connection
            .query_row("SELECT value FROM sqliteBackup", [], |row| row.get(0))
            .unwrap();
        assert_eq!(value, "saved");
        let object_count: i64 = connection
            .query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))
            .unwrap();
        assert_eq!(object_count, 1);
        assert!(connection.prepare("SELECT * FROM lists").is_err());
    }

    #[test]
    fn lists_and_items_are_independent_and_names_are_validated() {
        let mut database = memory_database();
        assert!(database.create_list("  \n".to_owned()).is_err());
        let first = database.create_list(" first ".to_owned()).unwrap();
        assert_eq!(first.name, "first");
        assert_eq!(first.revision, 0);
        assert!(database.add_items(first.id, vec![" ".to_owned()]).is_err());
        let first = database
            .add_items(
                first.id,
                vec![" same ".to_owned(), "".to_owned(), "same".to_owned()],
            )
            .unwrap();
        assert_eq!(first.items.len(), 2);
        assert_eq!(first.items[0].name, "same");
        assert!(first.items[0].id < first.items[1].id);
        assert_eq!(first.items[0].rating.sigma, Rating::default().sigma);
        let second = populated_list(&mut database, "second");
        assert!(
            database
                .rename_item(first.id, second.items[0].id, "wrong".to_owned())
                .is_err()
        );
        assert!(database.delete_item(first.id, second.items[0].id).is_err());
        assert!(
            database
                .set_image(first.id, second.items[0].id, None)
                .is_err()
        );
        let changed = database
            .rename_item(first.id, first.items[0].id, "renamed".to_owned())
            .unwrap();
        assert_eq!(changed.revision, first.revision + 1);
        assert_eq!(
            database.get_list(second.id).unwrap().revision,
            second.revision
        );
        let renamed = database
            .rename_list(first.id, "new list".to_owned())
            .unwrap();
        assert_eq!(renamed.name, "new list");
        assert_eq!(database.list_summaries().unwrap().len(), 2);
        database.delete_list(first.id).unwrap();
        assert!(database.get_list(first.id).is_err());
        assert_eq!(database.list_summaries().unwrap().len(), 1);
        assert_eq!(database.get_list(second.id).unwrap().items.len(), 2);
        let remaining: i64 = database
            .connection
            .query_row(
                "SELECT count(*) FROM items WHERE list_id = ?1",
                [first.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[test]
    fn duplicate_list_copies_content_but_starts_comparisons_from_scratch() {
        let mut database = memory_database();
        let source = database.create_list("好きな果物".into()).unwrap();
        let source = database
            .add_items(source.id, vec!["A".into(), "B".into(), "Removed".into()])
            .unwrap();
        let a_id = source.items[0].id;
        let b_id = source.items[1].id;
        let removed_id = source.items[2].id;
        let source = database
            .create_tag(source.id, "Group".into(), Some(a_id))
            .unwrap();
        let group_id = source.tags[0].id;
        let source = database
            .create_tag(source.id, "A only".into(), Some(a_id))
            .unwrap();
        let source = database
            .set_item_tag(source.id, b_id, group_id, true)
            .unwrap();
        let image = ImageAsset {
            path: "saved.png".into(),
            source_url: Some("https://example.org/saved".into()),
        };
        let source = database
            .set_image(source.id, a_id, Some(image.clone()))
            .unwrap()
            .value;
        let source = database.delete_item(source.id, removed_id).unwrap().value;
        let source = database
            .answer(source.id, a_id, b_id, Preference::BStrong, source.revision)
            .unwrap();
        assert_eq!(source.items[0].id, b_id);
        assert_eq!(source.comparison_count, 1);

        let copy = database.duplicate_list(source.id).unwrap();
        assert_eq!(copy.name, "好きな果物 のコピー");
        assert_ne!(copy.id, source.id);
        assert_eq!(copy.revision, 0);
        assert_eq!(copy.comparison_count, 0);
        assert!(!copy.convergence.converged);
        assert_eq!(copy.convergence.observed_answers, 0);
        assert_eq!(snapshot_count(&database, copy.id), 1);
        assert_eq!(copy.items.len(), 2);
        assert_eq!(copy.items[0].name, "A");
        assert_eq!(copy.items[1].name, "B");
        assert_eq!(copy.items[0].image.as_ref().unwrap().path, image.path);
        assert_eq!(
            copy.items[0].image.as_ref().unwrap().source_url,
            image.source_url
        );
        assert!(copy.items.iter().all(|item| {
            item.list_id == copy.id
                && item.id != a_id
                && item.id != b_id
                && item.rating == Rating::default()
                && item.comparison_count == 0
        }));
        assert_eq!(copy.tags.len(), 2);
        assert!(copy.tags.iter().all(|tag| tag.list_id == copy.id));
        assert!(
            copy.tags
                .iter()
                .all(|tag| !source.tags.iter().any(|old| old.id == tag.id))
        );
        let copy_group = copy.tags.iter().find(|tag| tag.name == "Group").unwrap().id;
        let copy_a_only = copy
            .tags
            .iter()
            .find(|tag| tag.name == "A only")
            .unwrap()
            .id;
        assert_eq!(copy.items[0].tag_ids, vec![copy_group, copy_a_only]);
        assert_eq!(copy.items[1].tag_ids, vec![copy_group]);
        let comparisons: i64 = database
            .connection
            .query_row(
                "SELECT count(*) FROM comparisons WHERE list_id = ?1",
                [copy.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(comparisons, 0);
        assert_eq!(database.get_list(source.id).unwrap().comparison_count, 1);

        database
            .rename_item(copy.id, copy.items[0].id, "Changed".into())
            .unwrap();
        assert_eq!(database.get_list(source.id).unwrap().items[1].name, "A");
    }

    #[test]
    fn duplicate_list_chooses_an_unused_name_and_rejects_missing_source() {
        let mut database = memory_database();
        let source = database.create_list("A".into()).unwrap();
        database.create_list("A のコピー".into()).unwrap();
        let first = database.duplicate_list(source.id).unwrap();
        let second = database.duplicate_list(source.id).unwrap();
        assert_eq!(first.name, "A のコピー (2)");
        assert_eq!(second.name, "A のコピー (3)");
        assert_eq!(first.items.len(), 0);
        assert_eq!(
            database.duplicate_list(-1).unwrap_err(),
            "リストが見つかりません。"
        );
        assert_eq!(database.list_summaries().unwrap().len(), 4);
    }

    #[test]
    fn duplicate_list_rolls_back_all_rows_if_membership_copy_fails() {
        let mut database = memory_database();
        let source = populated_list(&mut database, "Source");
        database
            .create_tag(source.id, "Group".into(), Some(source.items[0].id))
            .unwrap();
        database
            .connection
            .execute_batch(&format!(
                "CREATE TRIGGER reject_duplicate_membership BEFORE INSERT ON item_tags
                 WHEN NEW.list_id != {} BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
                source.id
            ))
            .unwrap();
        assert!(database.duplicate_list(source.id).is_err());
        for table in ["lists", "items", "tags", "item_tags", "rank_snapshots"] {
            let count: i64 = database
                .connection
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            let expected = match table {
                "lists" => 1,
                "items" => 2,
                "tags" | "item_tags" | "rank_snapshots" => 1,
                _ => unreachable!(),
            };
            assert_eq!(count, expected, "{table}");
        }
    }

    fn portable_list(state: &ListState) -> crate::transfer::PortableList {
        let names: HashMap<_, _> = state
            .tags
            .iter()
            .map(|tag| (tag.id, tag.name.clone()))
            .collect();
        let mut items: Vec<_> = state.items.iter().collect();
        items.sort_by_key(|item| item.id);
        crate::transfer::PortableList {
            format: "mizu-pairrank-list".into(),
            version: 1,
            name: state.name.clone(),
            tags: state.tags.iter().map(|tag| tag.name.clone()).collect(),
            items: items
                .into_iter()
                .map(|item| crate::transfer::PortableItem {
                    name: item.name.clone(),
                    tags: item.tag_ids.iter().map(|id| names[id].clone()).collect(),
                    image: None,
                })
                .collect(),
        }
    }

    #[test]
    fn import_list_round_trip_preserves_content_and_starts_comparisons_from_scratch() {
        let mut database = memory_database();
        let source = database.create_list("好きな果物".into()).unwrap();
        let source = database
            .add_items(source.id, vec!["A".into(), "B".into(), "Removed".into()])
            .unwrap();
        let a_id = source.items[0].id;
        let b_id = source.items[1].id;
        let removed_id = source.items[2].id;
        let source = database
            .create_tag(source.id, "Group".into(), Some(a_id))
            .unwrap();
        let group_id = source.tags[0].id;
        let source = database
            .create_tag(source.id, "A only".into(), Some(a_id))
            .unwrap();
        let source = database
            .create_tag(source.id, "Unused".into(), None)
            .unwrap();
        let source = database
            .set_item_tag(source.id, b_id, group_id, true)
            .unwrap();
        let source = database
            .set_image(
                source.id,
                a_id,
                Some(ImageAsset {
                    path: "source.png".into(),
                    source_url: Some("https://example.org/private-source".into()),
                }),
            )
            .unwrap()
            .value;
        let source = database.delete_item(source.id, removed_id).unwrap().value;
        let source = database
            .answer(source.id, a_id, b_id, Preference::BStrong, source.revision)
            .unwrap();
        assert_eq!(source.items[0].id, b_id);
        assert_ne!(source.items[0].rating, Rating::default());
        let source_before = serde_json::to_value(&source).unwrap();
        let json =
            crate::transfer::encode(database.get_list(source.id).unwrap(), false, None).unwrap();
        let portable = serde_json::from_slice(&json).unwrap();

        let imported = database
            .import_list(
                portable,
                vec![
                    Some(ImageAsset {
                        path: "imported.png".into(),
                        source_url: Some("https://example.org/private-source".into()),
                    }),
                    None,
                ],
            )
            .unwrap();
        assert_eq!(imported.name, source.name);
        assert_ne!(imported.id, source.id);
        assert_eq!(imported.revision, 0);
        assert_eq!(imported.comparison_count, 0);
        assert!(!imported.convergence.converged);
        assert_eq!(imported.convergence.observed_answers, 0);
        assert_eq!(snapshot_count(&database, imported.id), 1);
        assert_eq!(imported.items.len(), 2);
        assert_eq!(imported.items[0].name, "A");
        assert_eq!(imported.items[1].name, "B");
        let image = imported.items[0].image.as_ref().unwrap();
        assert_eq!(image.path, "imported.png");
        assert!(image.source_url.is_none());
        assert!(imported.items[1].image.is_none());
        assert!(imported.items.iter().all(|item| {
            item.list_id == imported.id
                && item.id != a_id
                && item.id != b_id
                && item.rating == Rating::default()
                && item.comparison_count == 0
        }));
        assert_eq!(imported.tags.len(), 3);
        assert!(imported.tags.iter().all(|tag| {
            tag.list_id == imported.id && !source.tags.iter().any(|old| old.id == tag.id)
        }));
        let tag_ids: HashMap<_, _> = imported
            .tags
            .iter()
            .map(|tag| (tag.name.as_str(), tag.id))
            .collect();
        assert_eq!(
            imported.items[0].tag_ids,
            vec![tag_ids["Group"], tag_ids["A only"]]
        );
        assert_eq!(imported.items[1].tag_ids, vec![tag_ids["Group"]]);
        assert!(
            !imported
                .items
                .iter()
                .any(|item| item.tag_ids.contains(&tag_ids["Unused"]))
        );
        assert!(
            database
                .comparison_state(imported.id)
                .unwrap()
                .pair_counts
                .is_empty()
        );
        assert_eq!(
            serde_json::to_value(database.get_list(source.id).unwrap()).unwrap(),
            source_before
        );

        database
            .rename_item(imported.id, imported.items[0].id, "Changed".into())
            .unwrap();
        assert_eq!(
            serde_json::to_value(database.get_list(source.id).unwrap()).unwrap(),
            source_before
        );
    }

    #[test]
    fn import_list_can_repeat_the_same_name_and_import_an_empty_list() {
        let mut database = memory_database();
        let source = database.create_list("Same".into()).unwrap();
        let first = database
            .import_list(portable_list(&source), vec![])
            .unwrap();
        let second = database
            .import_list(portable_list(&source), vec![])
            .unwrap();
        assert_eq!(first.name, "Same");
        assert_eq!(second.name, "Same");
        assert_ne!(first.id, source.id);
        assert_ne!(second.id, first.id);
        assert!(first.items.is_empty());
        assert_eq!(snapshot_count(&database, first.id), 1);
        assert_eq!(database.list_summaries().unwrap().len(), 3);
    }

    #[test]
    fn import_list_rejects_invalid_data_and_image_count_before_writing() {
        let mut database = memory_database();
        let source = populated_list(&mut database, "Source");
        let mut invalid = portable_list(&source);
        invalid.items[0].tags.push("Missing".into());
        assert!(database.import_list(invalid, vec![None; 2]).is_err());
        assert!(
            database
                .import_list(portable_list(&source), vec![None])
                .is_err()
        );
        assert!(database.connection.is_autocommit());
        assert_eq!(database.list_summaries().unwrap().len(), 1);
        assert_eq!(database.get_list(source.id).unwrap().items.len(), 2);
    }

    #[test]
    fn import_list_rolls_back_all_rows_if_a_later_membership_insert_fails() {
        let mut database = memory_database();
        let source = populated_list(&mut database, "Source");
        let source = database
            .create_tag(source.id, "Group".into(), Some(source.items[0].id))
            .unwrap();
        let source = database
            .set_item_tag(source.id, source.items[1].id, source.tags[0].id, true)
            .unwrap();
        database
            .connection
            .execute_batch(&format!(
                "CREATE TRIGGER reject_import_membership BEFORE INSERT ON item_tags
                 WHEN NEW.list_id != {} AND (SELECT name FROM items WHERE id = NEW.item_id) = 'B'
                 BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
                source.id
            ))
            .unwrap();
        let tables = [
            "lists",
            "items",
            "tags",
            "item_tags",
            "rank_snapshots",
            "comparisons",
            "sqlite_sequence",
        ];
        let read_rows = |database: &Database| {
            tables.map(|table| {
                let mut statement = database
                    .connection
                    .prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))
                    .unwrap();
                let columns = statement.column_count();
                statement
                    .query_map([], |row| (0..columns).map(|index| row.get(index)).collect())
                    .unwrap()
                    .collect::<rusqlite::Result<StoredRows>>()
                    .unwrap()
            })
        };
        let before = read_rows(&database);
        assert!(
            database
                .import_list(portable_list(&source), vec![None; 2])
                .is_err()
        );
        assert_eq!(read_rows(&database), before);
        assert!(database.connection.is_autocommit());
    }

    #[test]
    fn answers_are_revision_guarded_and_reject_invalid_pairs() {
        let mut database = memory_database();
        let first = populated_list(&mut database, "first");
        let second = populated_list(&mut database, "second");
        let a = first.items[0].id;
        let b = first.items[1].id;
        for (a_id, b_id) in [(a, a), (a, second.items[0].id), (a, i64::MAX)] {
            assert!(
                database
                    .answer(first.id, a_id, b_id, Preference::Equal, first.revision)
                    .is_err()
            );
        }
        assert_eq!(
            database.get_list(first.id).unwrap().revision,
            first.revision
        );
        let answered = answer_once(&mut database, &first);
        assert_eq!(answered.comparison_count, 1);
        assert!(answered.items.iter().all(|item| item.comparison_count == 1));
        assert_eq!(answered.revision, first.revision + 1);
        assert!(
            database
                .answer(first.id, a, b, Preference::AWeak, first.revision)
                .is_err()
        );
        let answered = database
            .answer(first.id, b, a, Preference::BWeak, answered.revision)
            .unwrap();
        assert_eq!(
            database.comparison_state(first.id).unwrap().pair_counts[&(a.min(b), a.max(b))],
            2
        );
        assert_eq!(answered.comparison_count, 2);
        assert_eq!(database.get_list(second.id).unwrap().comparison_count, 0);
    }

    #[test]
    fn recent_pairs_follow_saved_answers_in_the_current_list_only() {
        let mut database = memory_database();
        let list = populated_list(&mut database, "first");
        let list = database.add_items(list.id, vec!["C".into()]).unwrap();
        let (a, b, c) = (list.items[0].id, list.items[1].id, list.items[2].id);
        let recent = |db: &Database| db.comparison_state(list.id).unwrap().recent_pairs;
        let first = database
            .answer(list.id, b, a, Preference::Equal, list.revision)
            .unwrap();
        let other = populated_list(&mut database, "other");
        answer_once(&mut database, &other);
        let second = database
            .answer(list.id, c, a, Preference::Equal, first.revision)
            .unwrap();
        assert_eq!(recent(&database), [(a, c), (a, b)]);

        let third = database
            .answer(list.id, b, c, Preference::Equal, second.revision)
            .unwrap();
        assert_eq!(recent(&database), [(b, c), (a, c)]);
        database.undo_answer(list.id, third.revision).unwrap();
        assert_eq!(recent(&database), [(a, c), (a, b)]);
        database.reset_comparisons(list.id).unwrap();
        assert!(recent(&database).is_empty());
    }

    #[test]
    fn failed_answer_does_not_save_partial_ratings_history_or_revision() {
        let mut database = memory_database();
        let state = populated_list(&mut database, "test");
        let before = serde_json::to_value(&state).unwrap();
        database.connection.execute_batch(
            "CREATE TRIGGER reject_answer BEFORE INSERT ON comparisons BEGIN SELECT RAISE(ABORT, 'test failure'); END;"
        ).unwrap();
        assert!(
            database
                .answer(
                    state.id,
                    state.items[0].id,
                    state.items[1].id,
                    Preference::AStrong,
                    state.revision
                )
                .is_err()
        );
        assert_eq!(
            serde_json::to_value(database.get_list(state.id).unwrap()).unwrap(),
            before
        );
        assert_eq!(snapshot_count(&database, state.id), 1);
        assert!(
            database
                .comparison_state(state.id)
                .unwrap()
                .pair_counts
                .is_empty()
        );
    }

    fn assert_restored_answer(before: &ListState, restored: &ListState) {
        let mut expected = serde_json::to_value(before).unwrap();
        expected["revision"] = serde_json::json!(restored.revision);
        assert_eq!(serde_json::to_value(restored).unwrap(), expected);
        assert_eq!(restored.revision, before.revision + 2);
    }

    fn answer_rows(database: &Database, list_id: i64) -> (StoredRows, StoredRows) {
        let rows = |sql| {
            let mut statement = database.connection.prepare(sql).unwrap();
            let columns = statement.column_count();
            statement
                .query_map([list_id], |row| {
                    (0..columns).map(|index| row.get(index)).collect()
                })
                .unwrap()
                .collect::<rusqlite::Result<StoredRows>>()
                .unwrap()
        };
        (
            rows("SELECT * FROM comparisons WHERE list_id = ?1 ORDER BY id"),
            rows("SELECT * FROM rank_snapshots WHERE list_id = ?1 ORDER BY id"),
        )
    }

    #[test]
    fn undo_restores_only_the_latest_answer_once_and_allows_reanswering() {
        let mut database = memory_database();
        let original = settled_list_with_image(&mut database);
        let first = answer_once(&mut database, &original);
        let rows = answer_rows(&database, original.id);
        let latest = answer_once(&mut database, &first);
        let restored = database.undo_answer(latest.id, latest.revision).unwrap();
        assert_restored_answer(&first, &restored);
        assert_eq!(answer_rows(&database, original.id), rows);
        assert_eq!(
            database
                .undo_answer(restored.id, restored.revision)
                .unwrap_err(),
            "取り消せる回答がありません。"
        );
        assert_eq!(
            serde_json::to_value(database.get_list(restored.id).unwrap()).unwrap(),
            serde_json::to_value(&restored).unwrap()
        );
        assert!(
            database
                .answer(
                    restored.id,
                    restored.items[0].id,
                    restored.items[1].id,
                    Preference::BStrong,
                    first.revision
                )
                .is_err()
        );
        let corrected = database
            .answer(
                restored.id,
                restored.items[0].id,
                restored.items[1].id,
                Preference::BStrong,
                restored.revision,
            )
            .unwrap();
        assert_eq!(corrected.comparison_count, latest.comparison_count);
        let restored_again = database
            .undo_answer(corrected.id, corrected.revision)
            .unwrap();
        let mut expected = serde_json::to_value(&restored).unwrap();
        expected["revision"] = serde_json::json!(restored_again.revision);
        assert_eq!(serde_json::to_value(restored_again).unwrap(), expected);
    }

    #[test]
    fn undo_of_the_first_answer_restores_an_empty_history() {
        let mut database = memory_database();
        let before = populated_list(&mut database, "test");
        assert_eq!(
            database
                .undo_answer(before.id, before.revision)
                .unwrap_err(),
            "取り消せる回答がありません。"
        );
        let answered = answer_once(&mut database, &before);
        let restored = database
            .undo_answer(answered.id, answered.revision)
            .unwrap();
        assert_restored_answer(&before, &restored);
        assert!(
            database
                .comparison_state(before.id)
                .unwrap()
                .pair_counts
                .is_empty()
        );
        assert_eq!(snapshot_count(&database, before.id), 1);
    }

    #[test]
    fn undo_restores_convergence_and_a_resumed_comparison_window() {
        let mut database = memory_database();
        let mut state = populated_list(&mut database, "test");
        for _ in 0..19 {
            state = database
                .answer(
                    state.id,
                    state.items[0].id,
                    state.items[1].id,
                    Preference::Equal,
                    state.revision,
                )
                .unwrap();
        }
        assert!(!state.convergence.converged);
        let settled = database
            .answer(
                state.id,
                state.items[0].id,
                state.items[1].id,
                Preference::Equal,
                state.revision,
            )
            .unwrap();
        assert!(settled.convergence.converged);
        let restored = database.undo_answer(settled.id, settled.revision).unwrap();
        assert_restored_answer(&state, &restored);
        let settled = database
            .answer(
                restored.id,
                restored.items[0].id,
                restored.items[1].id,
                Preference::Equal,
                restored.revision,
            )
            .unwrap();
        let resumed = database.resume_list(settled.id).unwrap();
        assert_eq!(resumed.convergence.observed_answers, 0);
        let answered = answer_once(&mut database, &resumed);
        let restored = database
            .undo_answer(answered.id, answered.revision)
            .unwrap();
        assert_restored_answer(&resumed, &restored);
        assert_eq!(snapshot_count(&database, restored.id), 1);
    }

    #[test]
    fn failed_undo_rolls_back_the_evicted_window_and_preserves_the_receipt_for_retry() {
        let mut database = memory_database();
        let mut before = populated_list(&mut database, "test");
        for _ in 0..27 {
            before = answer_once(&mut database, &before);
        }
        let rows = answer_rows(&database, before.id);
        let answered = answer_once(&mut database, &before);
        let answered_rows = answer_rows(&database, before.id);
        database.connection.execute_batch(
            "CREATE TRIGGER reject_undo BEFORE INSERT ON rank_snapshots BEGIN SELECT RAISE(ABORT, 'test failure'); END;"
        ).unwrap();
        assert!(
            database
                .undo_answer(answered.id, answered.revision)
                .is_err()
        );
        assert_eq!(answer_rows(&database, before.id), answered_rows);
        assert_eq!(
            serde_json::to_value(database.get_list(before.id).unwrap()).unwrap(),
            serde_json::to_value(&answered).unwrap()
        );
        assert!(database.connection.is_autocommit());
        database
            .connection
            .execute_batch("DROP TRIGGER reject_undo")
            .unwrap();
        let restored = database
            .undo_answer(answered.id, answered.revision)
            .unwrap();
        assert_restored_answer(&before, &restored);
        assert_eq!(answer_rows(&database, before.id), rows);
        assert_eq!(snapshot_count(&database, before.id), 21);
    }

    #[test]
    fn a_failed_new_answer_does_not_replace_the_previous_undo_receipt() {
        let mut database = memory_database();
        let before = populated_list(&mut database, "test");
        let answered = answer_once(&mut database, &before);
        database.connection.execute_batch(
            "CREATE TRIGGER reject_answer BEFORE INSERT ON comparisons BEGIN SELECT RAISE(ABORT, 'test failure'); END;"
        ).unwrap();
        assert!(
            database
                .answer(
                    answered.id,
                    answered.items[0].id,
                    answered.items[1].id,
                    Preference::BWeak,
                    answered.revision
                )
                .is_err()
        );
        let restored = database
            .undo_answer(answered.id, answered.revision)
            .unwrap();
        assert_restored_answer(&before, &restored);
    }

    #[test]
    fn undo_rejects_every_intervening_list_mutation_without_overwriting_it() {
        for operation in [
            WriteOperation::RenameList,
            WriteOperation::AddItems,
            WriteOperation::CreateTag,
            WriteOperation::RenameTag,
            WriteOperation::DeleteTag,
            WriteOperation::SetItemTag,
            WriteOperation::RenameItem,
            WriteOperation::DeleteItem,
            WriteOperation::SetImage,
            WriteOperation::RemoveImage,
            WriteOperation::ResetComparisons,
            WriteOperation::ResumeList,
        ] {
            let mut database = memory_database();
            let before = settled_list_with_image(&mut database);
            let answered = database
                .answer(
                    before.id,
                    before.items[0].id,
                    before.items[1].id,
                    Preference::Equal,
                    before.revision,
                )
                .unwrap();
            operation.apply(&mut database, &answered).unwrap();
            let changed = database.get_list(before.id).unwrap();
            let rows = answer_rows(&database, before.id);
            for revision in [answered.revision, changed.revision] {
                assert!(
                    database.undo_answer(before.id, revision).is_err(),
                    "{operation:?}"
                );
                assert_eq!(answer_rows(&database, before.id), rows, "{operation:?}");
                assert_eq!(
                    serde_json::to_value(database.get_list(before.id).unwrap()).unwrap(),
                    serde_json::to_value(&changed).unwrap(),
                    "{operation:?}"
                );
            }
        }
    }

    #[test]
    fn undo_is_session_local_and_rejects_another_instances_answer_or_edit() {
        for another_answer in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("undo.sqlite3");
            let mut first = Database::open(&path).unwrap();
            let before = populated_list(&mut first, "shared");
            let answered = answer_once(&mut first, &before);
            let mut second = Database::open(&path).unwrap();
            assert_eq!(
                second
                    .undo_answer(answered.id, answered.revision)
                    .unwrap_err(),
                "取り消せる回答がありません。"
            );
            let changed = if another_answer {
                answer_once(&mut second, &answered)
            } else {
                second
                    .rename_item(answered.id, answered.items[0].id, "Changed".into())
                    .unwrap()
            };
            let rows = answer_rows(&second, before.id);
            assert!(first.undo_answer(answered.id, answered.revision).is_err());
            assert_eq!(answer_rows(&second, before.id), rows);
            assert_eq!(
                serde_json::to_value(first.get_list(before.id).unwrap()).unwrap(),
                serde_json::to_value(changed).unwrap()
            );
        }
    }

    #[test]
    fn undo_rechecks_revision_after_waiting_for_a_competing_writer() {
        use std::cell::RefCell;
        use std::sync::mpsc;

        thread_local! {
            static UNDO_WAITING: RefCell<Option<mpsc::Sender<()>>> = const { RefCell::new(None) };
        }
        for mode in ["DELETE", "WAL"] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("undo-waiting.sqlite3");
            let mut first = Database::open(&path).unwrap();
            first
                .connection
                .pragma_update(None, "journal_mode", mode)
                .unwrap();
            let before = populated_list(&mut first, "shared");
            let answered = answer_once(&mut first, &before);
            let mut second = Database::open(&path).unwrap();
            let writer = second.write_transaction().unwrap();
            writer
                .execute(
                    "UPDATE lists SET name = 'Changed', revision = revision + 1 WHERE id = ?1",
                    [before.id],
                )
                .unwrap();
            let (waiting, notified) = mpsc::channel();
            let id = answered.id;
            let worker = std::thread::spawn(move || {
                UNDO_WAITING.with(|signal| *signal.borrow_mut() = Some(waiting));
                first
                    .connection
                    .busy_handler(Some(|_| {
                        UNDO_WAITING.with(|signal| {
                            if let Some(waiting) = signal.borrow_mut().take() {
                                let _ = waiting.send(());
                            }
                        });
                        std::thread::sleep(Duration::from_millis(1));
                        true
                    }))
                    .unwrap();
                let result = first.undo_answer(answered.id, answered.revision);
                (first, result)
            });
            let did_wait = notified.recv_timeout(Duration::from_secs(5));
            writer.commit().unwrap();
            let (first, result) = worker.join().unwrap();
            did_wait.unwrap();
            assert_eq!(
                result.unwrap_err(),
                "リストが更新されています。最新の比較を読み直してください。"
            );
            let changed = second.get_list(id).unwrap();
            assert_eq!(changed.name, "Changed");
            assert_eq!(changed.comparison_count, 1);
            assert_eq!(
                serde_json::to_value(first.get_list(id).unwrap()).unwrap(),
                serde_json::to_value(changed).unwrap()
            );
            assert_eq!(answer_rows(&first, id), answer_rows(&second, id));
            assert!(first.connection.is_autocommit());
        }
    }

    #[test]
    fn an_answer_on_another_list_replaces_the_single_undo_receipt() {
        let mut database = memory_database();
        let first = populated_list(&mut database, "first");
        let second = populated_list(&mut database, "second");
        let first = answer_once(&mut database, &first);
        let second = answer_once(&mut database, &second);
        assert_eq!(
            database.undo_answer(first.id, first.revision).unwrap_err(),
            "取り消せる回答がありません。"
        );
        assert_eq!(database.get_list(first.id).unwrap().comparison_count, 1);
        assert_eq!(
            database
                .undo_answer(second.id, second.revision)
                .unwrap()
                .comparison_count,
            0
        );
    }

    #[test]
    fn membership_changes_reset_window_but_preserve_ratings_and_history() {
        let mut database = memory_database();
        let state = populated_list(&mut database, "test");
        let answered = answer_once(&mut database, &state);
        assert_eq!(answered.convergence.observed_answers, 1);
        assert_eq!(snapshot_count(&database, state.id), 2);
        let existing = answered.items[0].clone();
        let added = database
            .add_items(state.id, vec!["new".to_owned()])
            .unwrap();
        assert_eq!(added.convergence.observed_answers, 0);
        assert_eq!(snapshot_count(&database, state.id), 1);
        let retained = added
            .items
            .iter()
            .find(|item| item.id == existing.id)
            .unwrap();
        assert_eq!(retained.rating.mu, existing.rating.mu);
        assert_eq!(retained.rating.sigma, existing.rating.sigma);
        assert_eq!(
            added
                .items
                .iter()
                .find(|item| item.name == "new")
                .unwrap()
                .rating
                .sigma,
            Rating::default().sigma
        );
        let answered = answer_once(&mut database, &added);
        let deleted = database.delete_item(state.id, existing.id).unwrap().value;
        assert_eq!(deleted.items.len(), 2);
        assert_eq!(deleted.comparison_count, answered.comparison_count);
        assert_eq!(deleted.convergence.observed_answers, 0);
        assert!(
            !database
                .comparison_state(state.id)
                .unwrap()
                .pair_counts
                .is_empty()
        );
        let kept_row: i64 = database
            .connection
            .query_row(
                "SELECT deleted FROM items WHERE id = ?1",
                [existing.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(kept_row, 1);
    }

    #[test]
    fn comparison_window_distinguishes_resets_from_ordinary_progress() {
        let mut database = memory_database();
        let initial = populated_list(&mut database, "First");
        assert_eq!(initial.comparison_count, 0);
        let reset = database.reset_comparisons(initial.id).unwrap();
        assert_eq!(reset.comparison_count, 0);
        assert!(reset.comparison_window[0] > initial.comparison_window[1]);
        let mut current = reset;
        for _ in 0..25 {
            let previous = current;
            // Snapshot IDs can have gaps due to another list's progress.
            let other = populated_list(&mut database, "Other");
            answer_once(&mut database, &other);
            current = answer_once(&mut database, &previous);
            assert_eq!(current.comparison_count, previous.comparison_count + 1);
            assert!(current.comparison_window[0] <= previous.comparison_window[1]);
            assert!(current.comparison_window[1] > previous.comparison_window[1]);
        }
        let renamed = database.rename_list(current.id, "Renamed".into()).unwrap();
        assert_eq!(renamed.comparison_window, current.comparison_window);
        let mut reset = database.reset_comparisons(current.id).unwrap();
        for _ in 0..current.comparison_count {
            reset = answer_once(&mut database, &reset);
        }
        assert_eq!(reset.comparison_count, current.comparison_count);
        assert!(reset.comparison_window[0] > current.comparison_window[1]);
        assert_eq!(
            database.get_list(reset.id).unwrap().comparison_window,
            reset.comparison_window
        );
    }

    #[test]
    fn reset_comparisons_preserves_content_and_restarts_ranking_progress() {
        let mut database = memory_database();
        let state = database.create_list("好きな果物".into()).unwrap();
        let state = database
            .add_items(state.id, vec!["A".into(), "B".into(), "Removed".into()])
            .unwrap();
        let [a, b, removed] = [state.items[0].id, state.items[1].id, state.items[2].id];
        let state = database
            .create_tag(state.id, "Group".into(), Some(a))
            .unwrap();
        let state = database
            .set_item_tag(state.id, b, state.tags[0].id, true)
            .unwrap();
        let state = database
            .set_image(
                state.id,
                a,
                Some(ImageAsset {
                    path: "saved.png".into(),
                    source_url: Some("https://example.org/saved".into()),
                }),
            )
            .unwrap()
            .value;
        let state = database
            .answer(state.id, a, removed, Preference::AWeak, state.revision)
            .unwrap();
        let state = database.delete_item(state.id, removed).unwrap().value;
        let before = database
            .answer(state.id, a, b, Preference::BStrong, state.revision)
            .unwrap();
        assert_eq!(before.items[0].id, b);
        assert_eq!(before.comparison_count, 2);
        assert_eq!(before.convergence.observed_answers, 1);
        let other = populated_list(&mut database, "Other");
        let other = answer_once(&mut database, &other);
        let other_before = serde_json::to_value(&other).unwrap();

        let reset = database.reset_comparisons(before.id).unwrap();
        assert_eq!(reset.id, before.id);
        assert_eq!(reset.name, before.name);
        assert_eq!(reset.revision, before.revision + 1);
        assert_eq!(
            serde_json::to_value(&reset.tags).unwrap(),
            serde_json::to_value(&before.tags).unwrap()
        );
        assert_eq!(
            reset.items.iter().map(|item| item.id).collect::<Vec<_>>(),
            vec![a, b]
        );
        for item in &reset.items {
            let previous = before.items.iter().find(|old| old.id == item.id).unwrap();
            assert_eq!(item.list_id, previous.list_id);
            assert_eq!(item.name, previous.name);
            assert_eq!(
                serde_json::to_value(&item.image).unwrap(),
                serde_json::to_value(&previous.image).unwrap()
            );
            assert_eq!(item.tag_ids, previous.tag_ids);
            assert_eq!(item.rating, Rating::default());
            assert_eq!(item.comparison_count, 0);
        }
        assert_eq!(reset.comparison_count, 0);
        assert!(!reset.convergence.converged);
        assert_eq!(reset.convergence.observed_answers, 0);
        assert_eq!(reset.convergence.max_sigma, Rating::default().sigma);
        assert_eq!(snapshot_count(&database, before.id), 1);
        let baseline: String = database
            .connection
            .query_row(
                "SELECT ranking FROM rank_snapshots WHERE list_id = ?1",
                [before.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Vec<i64>>(&baseline).unwrap(),
            vec![a, b]
        );
        assert!(
            database
                .comparison_state(before.id)
                .unwrap()
                .pair_counts
                .is_empty()
        );
        let deleted: i64 = database
            .connection
            .query_row(
                "SELECT deleted FROM items WHERE id = ?1",
                [removed],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(
            serde_json::to_value(database.get_list(other.id).unwrap()).unwrap(),
            other_before
        );
        assert_eq!(snapshot_count(&database, other.id), 2);
        assert!(
            database
                .answer(before.id, a, b, Preference::Equal, before.revision)
                .is_err()
        );
        let answered = database
            .answer(reset.id, a, b, Preference::AWeak, reset.revision)
            .unwrap();
        assert_eq!(answered.comparison_count, 1);
        assert!(answered.items.iter().all(|item| item.comparison_count == 1));
        assert_eq!(answered.convergence.observed_answers, 1);
        assert_eq!(
            database.comparison_state(reset.id).unwrap().pair_counts[&(a, b)],
            1
        );
        assert_eq!(
            database.reset_comparisons(i64::MAX).unwrap_err(),
            "リストが見つかりません。"
        );
    }

    #[test]
    fn reset_comparisons_persists_after_reopening_a_settled_list() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("reset.sqlite3");
        let mut database = Database::open(&path).unwrap();
        let before = settled_list_with_image(&mut database);
        assert!(before.convergence.converged);
        let reset = database.reset_comparisons(before.id).unwrap();
        assert!(!reset.convergence.converged);
        assert_eq!(reset.convergence.observed_answers, 0);
        assert_eq!(reset.comparison_count, 0);
        let expected = serde_json::to_value(&reset).unwrap();
        drop(database);

        let mut reopened = Database::open(&path).unwrap();
        assert_eq!(
            serde_json::to_value(reopened.get_list(reset.id).unwrap()).unwrap(),
            expected
        );
        assert_eq!(snapshot_count(&reopened, reset.id), 1);
        assert!(
            reopened
                .comparison_state(reset.id)
                .unwrap()
                .pair_counts
                .is_empty()
        );
        let summary = reopened.list_summaries().unwrap().remove(0);
        assert_eq!(summary.comparison_count, 0);
        assert!(!summary.converged);
        assert_eq!(answer_once(&mut reopened, &reset).comparison_count, 1);
    }

    #[test]
    fn failed_reset_rolls_back_ratings_history_snapshots_and_revision() {
        let mut database = memory_database();
        let before = settled_list_with_image(&mut database);
        let expected = serde_json::to_value(&before).unwrap();
        let counts = database.comparison_state(before.id).unwrap().pair_counts;
        database.connection.execute_batch(
            "CREATE TRIGGER reject_reset BEFORE INSERT ON rank_snapshots BEGIN SELECT RAISE(ABORT, 'test failure'); END;"
        ).unwrap();
        assert!(database.reset_comparisons(before.id).is_err());
        assert_eq!(
            serde_json::to_value(database.get_list(before.id).unwrap()).unwrap(),
            expected
        );
        assert_eq!(snapshot_count(&database, before.id), 21);
        assert_eq!(
            database.comparison_state(before.id).unwrap().pair_counts,
            counts
        );
        assert!(database.connection.is_autocommit());
    }

    #[cfg(unix)]
    #[test]
    fn reset_comparisons_rejects_replaced_storage_without_changing_either_directory() {
        let root = tempfile::tempdir().unwrap();
        let storage = root.path().join("storage");
        let original = root.path().join("original");
        std::fs::create_dir(&storage).unwrap();
        let mut database = Database::open(&storage.join("rankings.sqlite3")).unwrap();
        let before = populated_list(&mut database, "Saved");
        let before = answer_once(&mut database, &before);
        let expected = serde_json::to_value(&before).unwrap();
        std::fs::rename(&storage, &original).unwrap();
        std::fs::create_dir(&storage).unwrap();

        assert_eq!(
            database.reset_comparisons(before.id).unwrap_err(),
            "保存先が変更されました。アプリを再起動してください。"
        );
        assert!(std::fs::read_dir(&storage).unwrap().next().is_none());
        drop(database);
        let reopened = Database::open(&original.join("rankings.sqlite3")).unwrap();
        assert_eq!(
            serde_json::to_value(reopened.get_list(before.id).unwrap()).unwrap(),
            expected
        );
    }

    #[test]
    fn resume_uses_current_convergence_and_preserves_another_instances_progress() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("resume.sqlite3");
        let mut first = Database::open(&path).unwrap();
        let initial = populated_list(&mut first, "shared");
        let mut second = Database::open(&path).unwrap();
        let mut settled = second.get_list(initial.id).unwrap();
        for _ in 0..20 {
            settled = second
                .answer(
                    settled.id,
                    settled.items[0].id,
                    settled.items[1].id,
                    Preference::Equal,
                    settled.revision,
                )
                .unwrap();
        }
        assert!(settled.convergence.converged);
        let resumed = first.resume_list(initial.id).unwrap();
        assert!(!resumed.convergence.converged);
        assert_eq!(resumed.convergence.observed_answers, 0);
        assert_eq!(resumed.revision, settled.revision + 1);
        assert_eq!(resumed.comparison_count, settled.comparison_count);
        assert_eq!(
            serde_json::to_value(&resumed.items).unwrap(),
            serde_json::to_value(&settled.items).unwrap()
        );
        let progress = answer_once(&mut second, &resumed);
        let unchanged = first.resume_list(settled.id).unwrap();
        assert_eq!(
            serde_json::to_value(unchanged).unwrap(),
            serde_json::to_value(progress).unwrap()
        );
        assert_eq!(snapshot_count(&first, initial.id), 2);
    }

    #[test]
    fn ranking_window_keeps_exactly_required_answers_and_baseline() {
        let mut database = memory_database();
        let mut state = populated_list(&mut database, "test");
        for _ in 0..27 {
            state = database
                .answer(
                    state.id,
                    state.items[0].id,
                    state.items[1].id,
                    Preference::Equal,
                    state.revision,
                )
                .unwrap();
        }
        assert_eq!(state.comparison_count, 27);
        assert_eq!(state.convergence.observed_answers, 20);
        assert_eq!(snapshot_count(&database, state.id), 21);
        let state = database
            .add_items(
                state.id,
                (0..23).map(|number| format!("item {number}")).collect(),
            )
            .unwrap();
        assert_eq!(state.convergence.required_answers, 25);
        assert_eq!(snapshot_count(&database, state.id), 1);
    }

    #[test]
    fn incompatible_model_version_or_parameters_are_rejected() {
        let mut database = memory_database();
        let state = populated_list(&mut database, "test");
        database
            .connection
            .execute(
                "UPDATE lists SET model_version = model_version + 1 WHERE id = ?1",
                [state.id],
            )
            .unwrap();
        assert!(
            database
                .get_list(state.id)
                .unwrap_err()
                .contains("評価モデル")
        );
        assert!(
            database
                .rename_list(state.id, "changed".to_owned())
                .is_err()
        );
        assert!(
            database
                .reset_comparisons(state.id)
                .unwrap_err()
                .contains("評価モデル")
        );
        database
            .connection
            .execute(
                "UPDATE lists SET model_version = ?1, model_parameters = '{}' WHERE id = ?2",
                params![MODEL_VERSION, state.id],
            )
            .unwrap();
        assert!(
            database
                .get_list(state.id)
                .unwrap_err()
                .contains("評価モデル")
        );
        assert!(database.list_summaries().is_err());
        assert!(
            database
                .reset_comparisons(state.id)
                .unwrap_err()
                .contains("評価モデル")
        );
    }
    thread_local! {
        static WRITE_AFTER_SELECT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    }

    struct ConcurrentReadWrite<'a> {
        reader: &'a mut Database,
        result: std::rc::Rc<std::cell::RefCell<Option<Result<(), String>>>>,
    }

    impl ConcurrentReadWrite<'_> {
        fn assert_committed(&self) {
            assert_eq!(
                *self.result.borrow(),
                Some(Ok(())),
                "the second connection must commit during the read"
            );
        }
    }

    impl Drop for ConcurrentReadWrite<'_> {
        fn drop(&mut self) {
            set_profile_trace(&mut self.reader.connection, None);
            WRITE_AFTER_SELECT.with(|pending| pending.borrow_mut().take());
        }
    }

    fn write_after_first_select(
        reader: &mut Database,
        write: impl FnOnce() -> Result<(), String> + 'static,
    ) -> ConcurrentReadWrite<'_> {
        fn after_select(event: rusqlite::trace::TraceEvent<'_>) {
            if let rusqlite::trace::TraceEvent::Profile(statement, _) = event
                && statement.sql().trim_start().starts_with("SELECT")
            {
                let write = WRITE_AFTER_SELECT.with(|pending| pending.borrow_mut().take());
                if let Some(write) = write {
                    write();
                }
            }
        }
        let result = std::rc::Rc::new(std::cell::RefCell::new(None));
        let completed = result.clone();
        WRITE_AFTER_SELECT.with(|pending| {
            assert!(pending.borrow().is_none());
            *pending.borrow_mut() = Some(Box::new(move || {
                *completed.borrow_mut() = Some(write());
            }));
        });
        set_profile_trace(&mut reader.connection, Some(after_select));
        ConcurrentReadWrite { reader, result }
    }

    #[test]
    fn comparison_state_keeps_list_and_pair_counts_in_one_snapshot() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("comparison-snapshots.sqlite3");
        let mut reader = Database::open(&path).unwrap();
        let before = populated_list(&mut reader, "Before");
        reader
            .connection
            .pragma_update(None, "journal_mode", "WAL")
            .unwrap();
        let mut writer = Database::open(&path).unwrap();
        let (list_id, revision) = (before.id, before.revision);
        let (a, b) = (before.items[0].id, before.items[1].id);
        let concurrent = write_after_first_select(&mut reader, move || {
            writer
                .answer(list_id, a, b, Preference::AWeak, revision)
                .map(|_| ())
        });

        let observed = concurrent.reader.comparison_state(list_id).unwrap();
        concurrent.assert_committed();
        drop(concurrent);
        assert_eq!(
            serde_json::to_value(observed.list).unwrap(),
            serde_json::to_value(&before).unwrap()
        );
        assert!(
            observed.pair_counts.is_empty(),
            "pair counts must come from the same pre-answer snapshot as the list"
        );
        assert!(observed.recent_pairs.is_empty());

        let next = reader.comparison_state(list_id).unwrap();
        assert_eq!(next.list.revision, revision + 1);
        assert_eq!(next.list.comparison_count, 1);
        assert_eq!(next.pair_counts, HashMap::from([((a.min(b), a.max(b)), 1)]));
        assert_eq!(next.recent_pairs, [(a.min(b), a.max(b))]);
    }

    #[test]
    fn get_list_keeps_model_validation_and_state_in_one_snapshot() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("snapshots.sqlite3");
        let mut reader = Database::open(&path).unwrap();
        let before = populated_list(&mut reader, "Before");
        reader
            .connection
            .pragma_update(None, "journal_mode", "WAL")
            .unwrap();
        let writer = Database::open(&path).unwrap();
        let concurrent = write_after_first_select(&mut reader, move || {
            writer.connection.execute_batch("BEGIN IMMEDIATE; UPDATE lists SET model_version = 99, name = 'Changed'; UPDATE items SET name = 'Changed'; COMMIT;").map_err(db_error)
        });
        let observed = concurrent.reader.get_list(before.id).unwrap();
        concurrent.assert_committed();
        drop(concurrent);
        assert_eq!(
            serde_json::to_value(observed).unwrap(),
            serde_json::to_value(&before).unwrap()
        );
        assert!(
            reader
                .get_list(before.id)
                .unwrap_err()
                .contains("評価モデル")
        );
    }

    #[test]
    fn list_summaries_keep_list_membership_and_each_summary_in_one_snapshot() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("summary-snapshots.sqlite3");
        let mut reader = Database::open(&path).unwrap();
        let first = populated_list(&mut reader, "First");
        let second = populated_list(&mut reader, "Second");
        let before = serde_json::to_value(reader.list_summaries().unwrap()).unwrap();
        reader
            .connection
            .pragma_update(None, "journal_mode", "WAL")
            .unwrap();
        let mut writer = Database::open(&path).unwrap();
        let concurrent = write_after_first_select(&mut reader, move || {
            writer.delete_list(second.id).map(|change| change.value)
        });
        let observed = concurrent.reader.list_summaries();
        concurrent.assert_committed();
        drop(concurrent);
        assert_eq!(serde_json::to_value(observed.unwrap()).unwrap(), before);
        let next = reader.list_summaries().unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].id, first.id);
    }

    #[test]
    fn conditional_image_registration_preserves_concurrent_changes_without_revision_bumps() {
        let mut database = Database::open(Path::new(":memory:")).unwrap();
        let list = database.create_list("Images".into()).unwrap();
        let list = database
            .add_items(list.id, vec!["One".into(), "Two".into(), "Three".into()])
            .unwrap();
        let [first, second, third] = [list.items[0].id, list.items[1].id, list.items[2].id];
        assert_eq!(
            database.unregistered_item_name(list.id, first).unwrap(),
            Some("One".into())
        );
        let manual = ImageAsset {
            path: "manual.png".into(),
            source_url: None,
        };
        let state = database
            .set_image(list.id, first, Some(manual.clone()))
            .unwrap()
            .value;
        assert_eq!(
            database.unregistered_item_name(list.id, first).unwrap(),
            None
        );
        let attempted = ImageAsset {
            path: "auto.png".into(),
            source_url: Some("https://example.com/auto".into()),
        };
        let change = database
            .set_image_if_missing(list.id, first, "One".into(), attempted.clone())
            .unwrap();
        assert!(!change.value);
        assert_eq!(change.cleanup_paths, ["auto.png"]);
        assert_eq!(database.get_list(list.id).unwrap().revision, state.revision);
        assert_eq!(
            database.get_list(list.id).unwrap().items[0]
                .image
                .as_ref()
                .unwrap()
                .path,
            manual.path
        );

        let state = database
            .rename_item(list.id, second, "Renamed".into())
            .unwrap();
        let change = database
            .set_image_if_missing(list.id, second, "Two".into(), attempted.clone())
            .unwrap();
        assert!(!change.value);
        assert_eq!(database.get_list(list.id).unwrap().revision, state.revision);
        let change = database
            .set_image_if_missing(list.id, second, "Renamed".into(), attempted.clone())
            .unwrap();
        assert!(change.value);
        assert!(change.cleanup_paths.is_empty());
        assert_eq!(
            database.get_list(list.id).unwrap().revision,
            state.revision + 1
        );

        let state = database.delete_item(list.id, third).unwrap().value;
        let change = database
            .set_image_if_missing(list.id, third, "Three".into(), attempted)
            .unwrap();
        assert!(!change.value);
        assert_eq!(database.get_list(list.id).unwrap().revision, state.revision);
    }
}
