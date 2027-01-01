//! Rebuild the series without mutating a protocol snapshot or replaying rewards.
//! Only the selected project history and its matching account debits count.
use super::*;
use crate::{game_projection, progress_sync, streaks::date_days};

pub(crate) struct ProjectSeries {
    pub(crate) head: String,
    pub(crate) fields: Value,
    pub(crate) plan: CumulativePlan,
}

/// Use the balance at the start of the first writing day under the current
/// settings. Portable metadata deliberately carries no mutable plan cache.
#[derive(Default)]
pub(crate) struct CumulativePlan {
    settings: Value,
    start: i64,
    baseline: f64,
    rate: f64,
    totals: BTreeMap<i64, f64>,
    // Independent of the plan revision: changing a target cannot reopen a paid day.
    last_goal: Option<i64>,
}

impl CumulativePlan {
    fn matches(&self, entity: &Value) -> bool {
        !self.settings.is_null()
            && entity["infinite"] != true
            && matches!(entity["status"].as_str(), Some("активен" | "active"))
            && self.settings["unit"] == entity["unit"]
            && self.settings["deadline"] == entity["deadline"]
            && ["personal_goal", "goal"].iter().all(|k| {
                self.settings[k].as_f64().unwrap_or(0.0) == entity[k].as_f64().unwrap_or(0.0)
            })
    }
    fn observe(&mut self, settings: &Value, day: i64, total: i128, added: i128) -> Result<()> {
        let factor = crate::unit_factor(text(settings, "unit")?).ok_or("game_invalid_rule")?;
        if !self.matches(settings) {
            self.settings = settings.clone();
            self.totals.clear();
            self.start = day;
            self.baseline = ((total - added) as f64 / 1e6 / factor).max(0.0);
            self.rate = settings["personal_goal"].as_f64().unwrap_or(0.0);
            if self.rate <= 0.0 {
                let end = settings["deadline"]
                    .as_str()
                    .and_then(date_days)
                    .unwrap_or(day);
                self.rate = (settings["goal"].as_f64().unwrap_or(0.0) - self.baseline).max(0.0)
                    / (end - day + 1).max(1) as f64;
            }
        }
        self.totals.insert(day, total as f64 / 1e6 / factor);
        Ok(())
    }
    fn target(&self, day: i64) -> f64 {
        let target = self.baseline + (day - self.start + 1) as f64 * self.rate;
        if let Some(end) = self.settings["deadline"].as_str().and_then(date_days) {
            let goal = self.settings["goal"].as_f64().unwrap_or(0.0);
            if day >= end {
                goal
            } else {
                target.min(goal)
            }
        } else {
            target
        }
    }
    fn writing_day(
        &mut self,
        plan: &WritingPlan,
        event: &Value,
        totals: &DayTotals,
        enabled: bool,
    ) -> Result<(bool, f64)> {
        let a = &event["action"];
        let fact = &a["fact"];
        let day = date_days(text(fact, "writing_day")?).ok_or("invalid_game_payload")?;
        let settings = &plan.settings;
        self.observe(settings, day, totals.total, totals.added)?;
        let active = enabled
            && settings["streak_enabled"] != false
            && matches!(settings["status"].as_str(), Some("active" | "активен"));
        let activity = active
            && a["activity_threshold"]
                .as_u64()
                .is_some_and(|minimum| totals.activity >= i128::from(minimum) * 1_000_000);
        let covered = active
            && self.covered(day)
            && (event["version"] == 24
                || plan.reached(day, totals.total as f64 / 1e6, totals.added as f64 / 1e6)?);
        let delta = amount(&fact["delta"])?;
        let mut goal = 0.;
        if covered
            && settings["deadline"].is_string()
            && delta > 0
            && self.last_goal.is_none_or(|last| last < day)
        {
            let factor = crate::unit_factor(text(settings, "unit")?).ok_or("game_invalid_rule")?;
            let target = self.target(day);
            let before = (totals.total - delta) as f64 / 1e6 / factor;
            if before + 1e-9 < target {
                let baseline = (totals.total - totals.added) as f64 / 1e6 / factor;
                goal = self.rate.min((target - baseline).max(0.)) * factor;
                if decimal(goal)? != "0.000000" {
                    self.last_goal = Some(day);
                }
            }
        }
        Ok((activity || covered, goal))
    }

    pub(crate) fn anchor(&self, entity: &mut Value) {
        if self.matches(entity) && self.rate > 0.0 {
            entity["planning_date"] = json!(crate::streaks::date_from_days(self.start));
            entity["plan_daily_goal"] = json!(self.rate);
            entity["today_goal"] = json!(self.target(self.start));
        }
    }
    fn covered(&self, day: i64) -> bool {
        let target = self.target(day);
        (self.settings["deadline"].is_string()
            || self.settings["personal_goal"].as_f64().unwrap_or(0.) > 0.)
            && self.settings["infinite"] != true
            && self.start <= day
            && self.settings["deadline"]
                .as_str()
                .and_then(date_days)
                .is_none_or(|end| day <= end)
            && target > 0.0
            && self
                .totals
                .range(..=day)
                .next_back()
                .is_some_and(|(_, volume)| *volume + 1e-9 >= target)
    }
    pub(crate) fn earned(&self, entity: &Value, day: i64) -> bool {
        self.matches(entity)
            && self.covered(day)
            && entity["total"].as_f64().unwrap_or_default() + 1e-9 >= self.target(day)
    }
}

pub(super) struct WritingDay {
    pub previous: Value,
    pub length: usize,
    pub goal: Value,
}

#[derive(Default)]
pub(crate) struct FreezeHistory {
    // Owner -> missed day -> Game head that proved the right to continue.
    days: HashMap<String, BTreeMap<String, (String, bool)>>,
}

fn current_head(db: &Connection, account: &str, key: &str) -> Result<Option<String>> {
    db.prepare_cached(
        "SELECT p.head_event_id FROM cloud_game_projection p
         JOIN cloud_game_tips t USING(account_id,owner_key)
         WHERE p.account_id=?1 AND p.owner_key=?2 AND t.event_id=p.head_event_id
         AND NOT EXISTS (SELECT 1 FROM cloud_game_tips other WHERE other.account_id=p.account_id
             AND other.owner_key=p.owner_key AND other.event_id<>p.head_event_id)",
    )
    .map_err(sql)?
    .query_row(params![account, key], |r| r.get(0))
    .optional()
    .map_err(sql)
}

// A waiting event or a receipt alone cannot establish a day. Desktop can also
// display a locally committed write before upload. A concurrent auto-freeze
// outside the selected baseline is never applied by reconciliation.
fn selected_history(
    db: &Connection,
    account: &str,
    key: &str,
    head: &str,
    local: bool,
    mut visit: impl FnMut(Value) -> Result<()>,
) -> Result<HashSet<String>> {
    let mut query = db
        .prepare_cached(
            "SELECT e.canonical_frame, b.canonical_user_id,
            CASE WHEN l.event_id IS NULL THEN e.server_sequence END
         FROM cloud_game_events e
         JOIN cloud_account_bindings b ON b.local_account_id=e.account_id
         LEFT JOIN cloud_game_apply_ledger l ON l.account_id=e.account_id
           AND l.event_id=e.event_id AND l.outcome=e.state
           AND l.server_sequence=e.server_sequence AND l.canonical_frame=e.canonical_frame
           AND l.nonce=e.nonce AND l.ciphertext=e.ciphertext
         WHERE e.account_id=?1 AND e.owner_key=?2 AND e.event_id=?3
         AND (l.event_id IS NOT NULL OR (e.scope='account' AND e.state IN ('applied','conflict_preserved')
                AND e.server_sequence IS NOT NULL)
           OR (?4 AND e.state IN ('unsealed','sealed') AND (e.scope='account' OR EXISTS (
              SELECT 1 FROM cloud_sync_outbox o WHERE o.account_id=e.account_id
              AND o.event_id=e.event_id AND o.entity_type='project_game'
              AND o.lifecycle IN ('unsealed','sealed','accepted')))))",
        )
        .map_err(sql)?;
    let mut id = head.to_owned();
    let mut bytes = 0;
    let mut seen = HashSet::new();
    loop {
        if seen.len() >= MAX_ANCESTRY || !seen.insert(id.clone()) {
            return Err("game_resource_limit".into());
        }
        let (frame, user, peer): (Vec<u8>, String, Option<i64>) = query
            .query_row(params![account, key, id, local], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()
            .map_err(sql)?
            .ok_or(if key == "account" {
                "game_parent_unknown"
            } else {
                "game_dependency_project_action_missing"
            })?;
        if let Some(sequence) = peer {
            if !ack_proven(db, account, sequence).map_err(sql)? {
                return Err("game_parent_unknown".into());
            }
        }
        bytes += frame.len();
        if bytes > MAX_HISTORY_BYTES {
            return Err("game_resource_limit".into());
        }
        let event = codec::unframe(&frame, key != "account")?;
        let h = &event["header"];
        if h["account_id"] != user || h["event_id"] != id || owner(&event) != key {
            return Err("game_scope_mismatch".into());
        }
        let action = &event["action"];
        match action["kind"].as_str() {
            Some("genesis" | "adopt_local") => {
                visit(event)?;
                return Ok(seen);
            }
            Some("resolution" | "merge") => id = text(action, "selected_event_id")?.to_owned(),
            _ => {
                id = h["parents"][0]
                    .as_str()
                    .ok_or("game_parent_unknown")?
                    .to_owned()
            }
        }
        visit(event)?;
    }
}

/// Older clients could record a loss before learning that the following day
/// was already covered. Rejoin only an adjacent, proved planned day on the
/// selected account path. Never rewrite a signed snapshot or replay rewards.
pub(crate) fn display_global_streak(db: &Connection, fields: &Value) -> Result<Option<Value>> {
    if fields["global_streak_status"] == "Off" || fields["global_streaks"][0].is_null() {
        return Ok(None);
    }
    let active: Option<(String, String)> = db
        .query_row(
            "SELECT account_id,json_extract(p.snapshot_json,'$.global_streak')
             FROM cloud_game_migrations m JOIN cloud_game_projection p USING(account_id,owner_key)
             WHERE owner_key='account' AND lifecycle='active'
             AND EXISTS (SELECT 1 FROM cloud_game_events e WHERE e.account_id=m.account_id
               AND e.scope='account' AND instr(e.canonical_frame, CAST(?1 AS BLOB))>0)",
            [r#""kind":"planned_day""#],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(sql)?;
    let Some((account, snapshot)) = active else {
        return Ok(None);
    };
    let Some(head) = current_head(db, &account, "account")? else {
        return Ok(None);
    };
    let mut base = game_projection::streak_base(fields, true)?;
    if base != serde_json::from_str::<Value>(&snapshot).map_err(|_| "invalid_game_payload")? {
        return Ok(None);
    }
    let mut first = base["history"][0]["day"].as_str().and_then(date_days);
    let mut proved = false;
    let mut prefix = Vec::new();
    selected_history(db, &account, "account", &head, true, |event| {
        let Some(day) = first else { return Ok(()) };
        let a = &event["action"];
        match a["kind"].as_str() {
            Some("global_streak") if event["version"] == 2 => {
                if !proved || last_day(&a["before"]).and_then(date_days) != Some(day - 1) {
                    first = None;
                    return Ok(());
                }
                let history = a["before"]["history"]
                    .as_array()
                    .ok_or("invalid_game_payload")?;
                prefix.extend(history.iter().rev().cloned());
                first = history[0]["day"].as_str().and_then(date_days);
                proved = false;
            }
            Some("planned_day" | "global_streak")
                if a["writing_day"].as_str().and_then(date_days) == Some(day) =>
            {
                proved = a["kind"] == "planned_day";
            }
            _ => {}
        }
        Ok(())
    })?;
    if prefix.is_empty() {
        return Ok(None);
    }
    prefix.reverse();
    prefix.append(
        base["history"]
            .as_array_mut()
            .ok_or("invalid_game_payload")?,
    );
    base["maximum"] = json!(base["maximum"]
        .as_u64()
        .unwrap_or(0)
        .max(prefix.len() as u64));
    base["history"] = Value::Array(prefix);
    game_projection::streak_fields(&base, true).map(Some)
}

impl FreezeHistory {
    /// Rebuild the owner's streak and both daily claims at the two original
    /// predecessor tips. Never use a later mutable project or account state.
    pub(super) fn activity(
        db: &Connection,
        account: &str,
        source: &Value,
        previous: &str,
        local: bool,
    ) -> Result<Option<WritingDay>> {
        let h = &source["header"];
        let Some(plan) = source_plan(db, account, h)? else {
            return Ok(None);
        };
        let project = text(h, "project_id")?;
        let stage = h["stage_id"].as_str();
        if source["version"] == 24 && stage.is_some() && plan.aggregate_only {
            let root = json!({"project_id":project,"metadata_event_id":h["metadata_event_id"]});
            if aggregate_owner(&owner_settings(db, account, &root)?) {
                return Ok(None);
            }
        }
        let freezes = Self::at(db, account, previous, local)?;
        let (mut series, mut cumulative) = freezes.series(
            db,
            account,
            project,
            stage,
            streak_rewards::parent(source)?,
            local,
        )?;
        let fact = &source["action"]["fact"];
        let day = text(fact, "writing_day")?;
        let totals = day_totals(db, account, project, stage, std::slice::from_ref(source))?;
        let (_, volume) = totals
            .get(text(fact, "entry_id")?)
            .ok_or("game_dependency_progress_missing")?;
        let (eligible, goal) =
            cumulative.writing_day(&plan, source, volume, series["enabled"] == true)?;
        if !eligible {
            return Ok(None);
        }
        let previous = series.clone();
        let rewards = source["action"]["rewards_enabled"] == true;
        let length = if rewards && last_day(&series).is_none_or(|d| d < day) {
            extend(&mut series, day, false)?;
            series["history"]
                .as_array()
                .ok_or("invalid_game_payload")?
                .len()
        } else {
            0
        };
        Ok(Some(WritingDay {
            previous,
            length,
            goal: decimal(if rewards { goal } else { 0. })?,
        }))
    }

    /// A v23 credit can only claim a streak reconstructed from the two
    /// exact predecessor tips. Neither newer freezes nor a changed goal count.
    /// None means the goal was not met. Some(0) means this writing day
    /// already counts locally but a global award may still be due.
    pub(crate) fn reward_days(
        db: &Connection,
        account: &str,
        source: &Value,
        previous: &str,
        local: bool,
    ) -> Result<Option<usize>> {
        let h = &source["header"];
        let action = &source["action"];
        let completion = action["kind"] == "completion";
        let Some(plan) = (if completion {
            source_plan(db, account, h)?
        } else {
            writing_plan(db, account, h)?
        }) else {
            return Ok(None);
        };
        let deadline = plan.settings["deadline"].as_str().and_then(date_days);
        if plan.settings["streak_enabled"] == false
            || (deadline.is_none()
                && (completion || plan.settings["personal_goal"].as_f64().unwrap_or(0.) <= 0.))
        {
            return Ok(None);
        }
        let project = text(h, "project_id")?;
        let stage = h["stage_id"].as_str();
        let freezes = Self::at(db, account, previous, local)?;
        let (mut series, mut cumulative) = freezes.series(
            db,
            account,
            project,
            stage,
            streak_rewards::parent(source)?,
            local,
        )?;
        if series["enabled"] != true {
            return Ok(None);
        }
        if !completion {
            let fact = &action["fact"];
            let day = text(fact, "writing_day")?;
            let date = date_days(day).ok_or("invalid_game_payload")?;
            let total = amount(&fact["new_total"])?;
            let added = day_totals(db, account, project, stage, std::slice::from_ref(source))?
                .get(text(fact, "entry_id")?)
                .ok_or("game_dependency_progress_missing")?
                .1
                .added;
            cumulative.observe(&plan.settings, date, total, added)?;
            if !cumulative.covered(date)
                || !plan.reached(date, total as f64 / 1e6, added as f64 / 1e6)?
            {
                return Ok(None);
            }
            if last_day(&series).is_some_and(|last| last >= day) {
                return Ok(Some(0));
            }
            extend(&mut series, day, false)?;
        }
        Ok(Some(
            series["history"]
                .as_array()
                .ok_or("invalid_game_payload")?
                .len(),
        ))
    }

    pub(crate) fn current(db: &Connection, account: &str) -> Result<Self> {
        let Some(head) = current_head(db, account, "account")? else {
            return Ok(Self::default());
        };
        Self::at(db, account, &head, true)
    }

    fn at(db: &Connection, account: &str, head: &str, local: bool) -> Result<Self> {
        let mut history = Self::default();
        // Pre-v22 accounts need no walk of the (often long) account graph.
        let any: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_game_events WHERE account_id=?1 AND scope='account'
             AND (instr(canonical_frame, CAST(?2 AS BLOB))>0 OR instr(canonical_frame, CAST(?3 AS BLOB))>0))",
            params![account,r#""kind":"auto_freeze""#,r#""kind":"planned_day""#],
            |r|r.get(0),
        ).map_err(sql)?;
        if any {
            selected_history(db, account, "account", head, local, |event| {
                let a = &event["action"];
                if a["kind"] == "auto_freeze" || a["kind"] == "planned_day" {
                    let day = text(a, "writing_day")?;
                    for target in a["targets"].as_array().ok_or("invalid_game_payload")? {
                        let key = canonical(&json!([a["project_id"], target["stage_id"]]));
                        let head = text(target, "project_event_id")?;
                        history.days.entry(key).or_default().insert(
                            day.to_string(),
                            (head.to_string(), a["kind"] == "auto_freeze"),
                        );
                    }
                }
                Ok(())
            })?;
        }
        Ok(history)
    }

    pub(crate) fn display(
        &self,
        db: &Connection,
        account: &str,
        project: &str,
        stage: Option<&str>,
    ) -> Result<Option<ProjectSeries>> {
        let key = canonical(&json!([project, stage]));
        let Some(head) = current_head(db, account, &key)? else {
            return Ok(None);
        };
        let (base, plan) = self.series(db, account, project, stage, &head, true)?;
        Ok(Some(ProjectSeries {
            head,
            fields: game_projection::streak_fields(&base, false)?,
            plan,
        }))
    }

    pub(super) fn recovered_series(
        db: &Connection,
        account: &str,
        project: &str,
        stage: Option<&str>,
        head: &str,
    ) -> Result<Option<Value>> {
        // The account projection may still be waiting for this same import.
        // Include proved planned days and freezes, never an unsealed draft.
        let history = match tips(db, account, "account")?.as_slice() {
            [] => Self::default(),
            [tip] => Self::at(db, account, tip, false)?,
            _ => return Ok(None),
        };
        Ok(Some(
            history.series(db, account, project, stage, head, false)?.0,
        ))
    }

    fn series(
        &self,
        db: &Connection,
        account: &str,
        project: &str,
        stage: Option<&str>,
        head: &str,
        local: bool,
    ) -> Result<(Value, CumulativePlan)> {
        let key = canonical(&json!([project, stage]));
        let mut writes = Vec::new();
        let mut base = Value::Null;
        let seen = selected_history(db, account, &key, head, local, |event| {
            let action = &event["action"];
            match action["kind"].as_str() {
                Some("genesis" | "adopt_local") => base = action["base"].clone(),
                Some("writing") => writes.push(event),
                Some("completion" | "resolution") => {}
                _ => return Err("game_unsupported_local_mutation".into()),
            }
            Ok(())
        })?;
        let mut cumulative = CumulativePlan::default();
        let mut freezes = self
            .days
            .get(&key)
            .into_iter()
            .flatten()
            .filter(|(_, (id, _))| seen.contains(id))
            .map(|(day, (_, frozen))| (day.as_str(), *frozen))
            .peekable();
        let added = day_totals(db, account, project, stage, &writes)?;
        let mut previous = None;
        for event in writes.iter().rev() {
            let h = &event["header"];
            let fact = &event["action"]["fact"];
            let day = text(fact, "writing_day")?;
            while let Some((missed, frozen)) = freezes.next_if(|(missed, _)| *missed < day) {
                extend(&mut base, missed, frozen)?;
            }
            let revision = (
                &h["metadata_event_id"],
                &h["stage_event_ids"],
                &event["version"],
            );
            if previous.as_ref().is_none_or(|(key, _)| *key != revision) {
                let plan = if event["version"] == 24 {
                    source_plan(db, account, h)?
                } else {
                    writing_plan(db, account, h)?
                };
                previous = Some((revision, plan));
            }
            let Some((_, Some(plan))) = &previous else {
                cumulative = CumulativePlan {
                    last_goal: cumulative.last_goal,
                    ..Default::default()
                };
                continue;
            };
            let (_, volume) = added
                .get(text(fact, "entry_id")?)
                .ok_or("game_dependency_progress_missing")?;
            if cumulative
                .writing_day(plan, event, volume, base["enabled"] == true)?
                .0
            {
                extend(&mut base, day, false)?;
            }
        }
        for (missed, frozen) in freezes {
            extend(&mut base, missed, frozen)?;
        }
        Ok((base, cumulative))
    }
}

fn last_day(base: &Value) -> Option<&str> {
    base["history"].as_array()?.last()?["day"].as_str()
}

/// The account debit and the days it buys are one event. Verify against
/// the referenced tips, never against a newer local plan or mutable total.
pub(crate) fn validate_calendar_day(
    db: &Connection,
    account: &str,
    event: &Value,
    local: bool,
) -> Result<()> {
    let a = &event["action"];
    let project = text(a, "project_id")?;
    let day = text(a, "writing_day")?;
    let previous = event["header"]["parents"][0]
        .as_str()
        .ok_or("game_parent_unknown")?;
    let freezes = FreezeHistory::at(db, account, previous, local)?;
    for target in a["targets"].as_array().ok_or("invalid_game_payload")? {
        let stage = target["stage_id"].as_str();
        let head = text(target, "project_event_id")?;
        let (series, plan) = freezes.series(db, account, project, stage, head, local)?;
        if series["enabled"] != true
            || (a["kind"] == "planned_day"
                && !plan.covered(date_days(day).ok_or("invalid_game_payload")?))
            || last_day(&series).and_then(date_days).map(|d| d + 1) != date_days(day)
        {
            return Err("game_invalid_rule".into());
        }
    }
    Ok(())
}

#[derive(Default, Clone, Copy)]
struct DayTotals {
    total: i128,
    added: i128,
    activity: i128,
}
impl DayTotals {
    fn add(&mut self, entry: &progress_codec::Fact) -> Result<()> {
        let delta = progress_codec::delta_symbols(entry)?;
        self.added += delta;
        self.activity += entry
            .edited_symbols
            .map_or(delta.abs(), |n| i128::from(n) * 1_000_000);
        Ok(())
    }
}

fn stage_totals(
    db: &Connection,
    account: &str,
    project: &str,
    refs: &[Value],
    fact: &progress_codec::Fact,
) -> Result<DayTotals> {
    let mut totals = DayTotals::default();
    let mut found = false;
    for item in refs {
        let scope = progress_codec::scope_id(Some(text(item, "stage_id")?));
        let chain = progress_sync::chain(
            db,
            account,
            project,
            &scope,
            text(item, "progress_event_id")?,
        )?;
        if !chain.migration_complete() {
            return Err("game_dependency_progress_missing".into());
        }
        found |= chain.entries.last() == Some(fact);
        totals.total += chain.total()?;
        for entry in chain
            .entries
            .iter()
            .filter(|entry| entry.writing_day == fact.writing_day)
        {
            totals.add(entry)?;
        }
    }
    if !found {
        return Err("game_dependency_progress_missing".into());
    }
    Ok(totals)
}

// One pass over Progress normally covers the whole Game history. A later
// correction/tombstone replaces suffix IDs. For those facts use the original
// introducing revision, never the edited total. Include negative changes too.
fn day_totals(
    db: &Connection,
    account: &str,
    project: &str,
    stage: Option<&str>,
    writes: &[Value],
) -> Result<HashMap<String, (progress_codec::Fact, DayTotals)>> {
    let scope = progress_codec::scope_id(stage);
    let mut totals = HashMap::new();
    for e in writes {
        let action = &e["action"];
        let fact: progress_codec::Fact =
            serde_json::from_value(action["fact"].clone()).map_err(|_| "invalid_game_payload")?;
        if let Some(refs) = action["stage_progress"].as_array() {
            let volume = stage_totals(db, account, project, refs, &fact)?;
            totals.insert(fact.entry_id.clone(), (fact, volume));
            continue;
        }
        if action["progress_entity_id"] != scope {
            return Err("game_scope_mismatch".into());
        }
        if !totals.contains_key(&fact.entry_id) {
            let chain = progress_sync::chain(
                db,
                account,
                project,
                &scope,
                text(action, "progress_event_id")?,
            )?;
            if !chain.migration_complete() || chain.entries.last() != Some(&fact) {
                return Err("game_dependency_progress_missing".into());
            }
            let mut days = HashMap::<String, DayTotals>::new();
            for entry in chain.entries {
                let added = days.entry(entry.writing_day.clone()).or_default();
                added.total = progress_codec::symbols(&entry)?;
                added.add(&entry)?;
                totals
                    .entry(entry.entry_id.clone())
                    .or_insert((entry, *added));
            }
        }
        if totals
            .get(&fact.entry_id)
            .is_none_or(|(entry, _)| entry != &fact)
        {
            return Err("game_dependency_progress_missing".into());
        }
    }
    Ok(totals)
}

fn extend(base: &mut Value, day: &str, frozen: bool) -> Result<()> {
    let days = date_days(day).ok_or("invalid_game_payload")?;
    let last = last_day(base).and_then(date_days);
    if last.is_some_and(|d| d >= days) || (frozen && last != Some(days - 1)) {
        return Ok(());
    }
    let history = base["history"]
        .as_array_mut()
        .ok_or("invalid_game_payload")?;
    if last != Some(days - 1) {
        history.clear();
    }
    history.push(json!({"day":day,"frozen":frozen}));
    let length = history.len() as u64;
    base["maximum"] = json!(base["maximum"].as_u64().unwrap_or(0).max(length));
    if length == 1 {
        base["freezes"] = json!(0);
    }
    if frozen {
        base["freezes"] = json!(base["freezes"].as_u64().unwrap_or_default() + 1);
    }
    base["lost_day"] = Value::Null;
    base["lost_length"] = json!(0);
    Ok(())
}
