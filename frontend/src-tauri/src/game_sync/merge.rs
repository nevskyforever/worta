//! Replay each event against its own parents first. Only
//! effects outside the selected history participate in the second pass.
//! V20 rejects ambiguous effects. V21 keeps them in the authenticated history
//! but excludes them from the projection, including during later merges.
use super::*;

const CONFLICT: &str = "game_noncommutative_conflict";
const INVALID: &str = "invalid_game_payload";
const LIMIT: &str = "game_resource_limit";

#[derive(Default)]
pub(super) struct Plan {
    missing: HashMap<String, Vec<String>>,
    needed: HashSet<String>,
    effects: HashMap<String, Effect>,
    // Only the decisions made at each individual join are retained. The
    // normal linear path never builds any of these maps.
    archived: HashMap<String, HashSet<String>>,
    bytes: usize,
}

enum Effect {
    Reward(Value),
    Change(Delta),
    Incompatible,
}

// Web and Desktop use slightly different default representations. Compare
// all portable fields, so a zero balance with real progress is not "empty".
fn empty_profile(base: &Value) -> Result<bool> {
    let mut defaults =
        crate::game_projection::account_base(&json!({"gamer":crate::game_projection::defaults()}))?;
    if *base == defaults {
        return Ok(true);
    }
    defaults["creative_event_pending"] = json!("none");
    defaults["global_streak"]["enabled"] = json!(true);
    Ok(*base == defaults)
}

// A new device can earn its first reward before it learns about the
// imported save. Keep the import as the baseline and add the reward to it.
// The full graph is already in memory for verification. A common origin
// needs no extra traversal, and no path issues additional database reads.
pub(super) fn prefer_existing_profile(
    proposal: &mut Value,
    events: &HashMap<String, Value>,
) -> Result<()> {
    let roots = events.values().filter(|e| e["action"]["kind"] == "genesis");
    if roots.take(2).count() < 2 {
        return Ok(());
    }
    let selected = text(&proposal["action"], "selected_event_id")?;
    let mut populated = HashMap::new();
    let mut best = None;
    for tip in ids(proposal)? {
        let mut path = vec![];
        let mut id = tip.as_str();
        let mut last_action = None;
        let imported = loop {
            let node = events.get(id).ok_or("game_parent_unknown")?;
            let kind = text(&node["action"], "kind")?;
            let wrapped = matches!(kind, "merge" | "resolution");
            if !wrapped {
                last_action.get_or_insert(text(&node["header"], "updated_at")?);
            }
            if let Some(&known) = populated.get(id) {
                break known;
            }
            if path.len() >= events.len() {
                return Err("game_parent_unknown".into());
            }
            path.push(id.to_owned());
            let parents = node["header"]["parents"].as_array().ok_or(INVALID)?;
            if wrapped {
                id = text(&node["action"], "selected_event_id")?;
            } else if parents.len() == 1 {
                id = parents[0].as_str().ok_or(INVALID)?;
            } else {
                break !empty_profile(&node["action"]["base"])?;
            }
        };
        for id in path {
            populated.insert(id, imported);
        }
        if imported {
            if tip == selected {
                return Ok(());
            }
            best = best.max(Some((last_action, tip)));
        }
    }
    if let Some((_, tip)) = best {
        proposal["action"]["selected_event_id"] = json!(tip);
    }
    Ok(())
}

// A legacy resolution continues only the selected branch. A multi-tip
// legacy snapshot has no attributable per-event delta.
pub(super) fn effective_parents(node: &Value) -> Result<Vec<String>> {
    match text(&node["action"], "kind")? {
        "resolution" => Ok(vec![text(&node["action"], "selected_event_id")?.to_owned()]),
        "adopt_local" if node["header"]["parents"].as_array().ok_or(INVALID)?.len() != 1 => {
            Ok(vec![])
        }
        _ => ids(node),
    }
}

impl Plan {
    // Walk both sides backwards, newest revision first. Once all outstanding
    // paths from the other tips are shared, the common prefix needs no scan.
    pub(super) fn prepare(&mut self, e: &Value, events: &HashMap<String, Value>) -> Result<()> {
        const SELECTED: u8 = 1;
        const OTHER: u8 = 2;
        let selected = text(&e["action"], "selected_event_id")?;
        let mut frontier = BTreeMap::new();
        let mut outstanding = 0usize;
        let mut missing = vec![];
        let visit = |frontier: &mut BTreeMap<(u64, String), u8>,
                     id: String,
                     mask: u8,
                     child: u64,
                     pending: &mut usize|
         -> Result<()> {
            let revision = events.get(&id).ok_or("game_parent_unknown")?["header"]["revision"]
                .as_u64()
                .ok_or(INVALID)?;
            if revision >= child {
                return Err("game_parent_unknown".into());
            }
            let flags = frontier.entry((revision, id)).or_insert(0u8);
            if *flags == OTHER {
                *pending -= 1;
            }
            *flags |= mask;
            if *flags == OTHER {
                *pending += 1;
            }
            Ok(())
        };
        let revision = e["header"]["revision"].as_u64().ok_or(INVALID)?;
        for id in ids(e)? {
            let mask = if id == selected { SELECTED } else { OTHER };
            visit(&mut frontier, id, mask, revision, &mut outstanding)?;
        }
        while outstanding > 0 {
            let ((revision, id), flags) = frontier.pop_last().ok_or("game_parent_unknown")?;
            let node = &events[&id];
            let kind = text(&node["action"], "kind")?;
            let parents = effective_parents(node)?;
            if flags == OTHER {
                outstanding -= 1;
                if parents.is_empty() {
                    // Independent starting balances may overlap. Only count
                    // the selected baseline and replay attributable actions.
                    if e["version"] != 21 {
                        return Err(CONFLICT.into());
                    }
                    continue;
                }
                let marker = kind == "merge" && node["version"] == 21;
                if marker || !matches!(kind, "merge" | "resolution") {
                    self.bytes += id.len();
                    if self.bytes > MAX_HISTORY_BYTES {
                        return Err(LIMIT.into());
                    }
                    if !marker {
                        self.needed.insert(id.clone());
                    }
                    missing.push(id);
                }
            }
            for parent in parents {
                visit(&mut frontier, parent, flags, revision, &mut outstanding)?;
            }
        }
        missing.sort_unstable_by(|a, b| {
            let left = &events[a]["header"];
            let right = &events[b]["header"];
            left["revision"]
                .as_u64()
                .cmp(&right["revision"].as_u64())
                .then_with(|| {
                    left["updated_at"]
                        .as_str()
                        .cmp(&right["updated_at"].as_str())
                })
                .then_with(|| a.cmp(b))
        });
        self.missing
            .insert(text(&e["header"], "event_id")?.into(), missing);
        Ok(())
    }

    pub(super) fn archived_count(&self, id: &str) -> usize {
        self.archived.get(id).map_or(0, HashSet::len)
    }

    pub(super) fn needed(&self, id: &str) -> bool {
        self.needed.contains(id)
    }

    pub(super) fn record(
        &mut self,
        id: &str,
        parents: &BTreeMap<String, Value>,
        state: &Value,
        source: Option<Value>,
    ) -> Result<()> {
        let effect = if let Some(source) = source.filter(|s| s["header"]["scope"] == "project") {
            self.bytes += canonical(&source).len();
            Effect::Reward(source)
        } else {
            let before = parents.values().next().ok_or("game_parent_unknown")?;
            match Delta::between(before, state, &mut self.bytes) {
                Ok(delta) => Effect::Change(delta),
                Err(code) if code == CONFLICT => Effect::Incompatible,
                Err(code) => return Err(code),
            }
        };
        if self.bytes > MAX_HISTORY_BYTES {
            return Err(LIMIT.into());
        }
        self.effects.insert(id.into(), effect);
        Ok(())
    }

    pub(super) fn combine(
        &mut self,
        e: &Value,
        parents: &BTreeMap<String, Value>,
        events: &HashMap<String, Value>,
    ) -> Result<Value> {
        let selected = text(&e["action"], "selected_event_id")?;
        let mut state = parents.get(selected).ok_or("game_parent_unknown")?.clone();
        let decision = text(&e["header"], "event_id")?;
        let reconcile = e["version"] == 21;
        let missing = &self.missing[decision];
        let mut archived = HashSet::new();
        // An item acquired later cannot make an earlier duplicate sale valid.
        // Only consult the joins on paths outside the selected history.
        let excluded: HashSet<_> = missing
            .iter()
            .filter_map(|id| self.archived.get(id))
            .flatten()
            .collect();
        for id in missing {
            let node = &events[id];
            if node["action"]["kind"] == "merge" || excluded.contains(id) {
                continue;
            }
            let result = match self.effects.get(id).ok_or("game_parent_unknown")? {
                // Prices and credited days depend on the exact selected history.
                Effect::Reward(_) | Effect::Change(_)
                    if matches!(node["version"].as_u64(), Some(23 | 24)) =>
                {
                    Err(CONFLICT.to_owned())
                }
                Effect::Reward(source) => {
                    let duplicate = source["action"]["kind"] == "completion"
                        && state["completion_claims"]
                            .as_array()
                            .ok_or(INVALID)?
                            .contains(&completion_claim(source)?);
                    if duplicate && reconcile {
                        Err(CONFLICT.to_owned())
                    } else {
                        // Apply the original reward once. Level, challenge and
                        // session thresholds depend on the *combined* state.
                        let parent = node["header"]["parents"][0].as_str().ok_or(INVALID)?;
                        state = transition_checked(
                            node,
                            &BTreeMap::from([(parent.into(), state)]),
                            Some(source),
                            true,
                        )?;
                        Ok(())
                    }
                }
                Effect::Incompatible => Err(CONFLICT.to_owned()),
                // Project days are bound to the selected account history.
                // Replaying only a delta could spend twice for one missed day
                // or credit a day on the wrong branch.
                Effect::Change(_) if matches!(node["version"].as_u64(), Some(22 | 25)) => {
                    Err(CONFLICT.to_owned())
                }
                Effect::Change(delta) => {
                    delta.apply(&mut state, text(&node["action"], "kind")?, reconcile)
                }
            };
            if let Err(code) = result {
                // Invalid input, missing proof and resource limits always
                // abort. Only a verified, competing effect can be excluded.
                if !reconcile || code != CONFLICT {
                    return Err(code);
                }
                archived.insert(id.clone());
            }
        }
        codec::validate_projection(&state)?;
        if !archived.is_empty() {
            self.archived.insert(decision.to_owned(), archived);
        }
        Ok(state)
    }
}

type Item = (String, String);

#[derive(Default)]
struct Delta {
    amounts: [i128; 4],
    skills: [i64; 3],
    points: i64,
    inventory: BTreeMap<Item, i64>,
    claims: Vec<String>,
    fields: Vec<(String, Option<Value>, Option<Value>)>,
}

const RESOURCES: [&str; 4] = ["coins", "experience", "health", "inspiration"];
const SKILLS: [&str; 3] = ["productivity", "profitability", "endurance"];

fn count(v: &Value) -> Result<i64> {
    v.as_i64().ok_or(INVALID.into())
}

fn items(v: &Value, out: &mut BTreeMap<Item, i64>, sign: i64) -> Result<()> {
    for row in v["inventory"].as_array().ok_or(INVALID)? {
        let item = (text(row, "category")?.into(), text(row, "item_id")?.into());
        *out.entry(item).or_default() += sign * count(&row["count"])?;
    }
    Ok(())
}

// Loan payments and deposit transactions are independent. Settlement and
// its receipt, on the other hand, must always move together.
fn combine_bank(
    current: Option<&Value>,
    before: Option<&Value>,
    after: Option<&Value>,
) -> Result<Value> {
    let empty = json!({"credit":null,"deposit":null,"history":[]});
    let (current, before, after) = (
        current.unwrap_or(&empty),
        before.unwrap_or(&empty),
        after.unwrap_or(&empty),
    );
    let mut result = current.clone();
    for fields in [&["credit"][..], &["deposit", "history"][..]] {
        if fields.iter().all(|key| before[*key] == after[*key]) {
            continue;
        }
        if fields.iter().any(|key| current[*key] != before[*key]) {
            return Err(CONFLICT.into());
        }
        for key in fields {
            result[*key] = after[*key].clone();
        }
    }
    Ok(if result == empty { Value::Null } else { result })
}

#[test]
fn game_merge_bank_keeps_a_loan_and_a_deposit_but_never_pays_twice() {
    let loan = json!({"credit":{"opened":"2026-12-01T10:00:00Z","principal":500,"days":3,"paid":0},
        "deposit":null,"history":[]});
    let deposit = json!({"credit":null,"deposit":{"opened":"2026-12-02T10:00:00Z",
        "principal":700,"days":3,"withdraw":false},"history":[]});
    let both = combine_bank(Some(&loan), None, Some(&deposit)).unwrap();
    crate::game_bank::validate(&both).unwrap();
    assert_eq!(both["credit"], loan["credit"]);
    assert_eq!(both["deposit"], deposit["deposit"]);
    assert_eq!(
        combine_bank(Some(&deposit), None, Some(&loan)).unwrap(),
        both
    );
    assert_eq!(
        combine_bank(Some(&both), Some(&deposit), None).unwrap(),
        loan
    );
    assert_eq!(
        combine_bank(Some(&loan), Some(&deposit), None).unwrap_err(),
        CONFLICT
    );
    assert_eq!(
        combine_bank(Some(&loan), None, Some(&loan)).unwrap_err(),
        CONFLICT
    );
}

impl Delta {
    fn between(before: &Value, after: &Value, bytes: &mut usize) -> Result<Self> {
        let mut delta = Self::default();
        for (i, key) in RESOURCES.iter().enumerate() {
            delta.amounts[i] = amount(&after[key])? - amount(&before[key])?;
        }
        for (i, key) in SKILLS.iter().enumerate() {
            delta.skills[i] = count(&after["skills"][key])? - count(&before["skills"][key])?;
        }
        delta.points =
            count(&after["available_skill_points"])? - count(&before["available_skill_points"])?;
        let from = count(&before["level"])?;
        let to = count(&after["level"])?;
        if to < from {
            return Err(CONFLICT.into());
        }
        // Unwrap level rewards before recomputing thresholds on the new base.
        for level in from..to {
            let level = i128::from(level);
            delta.amounts[0] -= level * 250 * (100 + (level - 1) * 15) * 10_000;
            delta.amounts[1] += 8000 * level * level * 1_000_000;
            delta.amounts[2] = 0;
            delta.points -= 2;
        }
        if before["inventory"] != after["inventory"] {
            items(before, &mut delta.inventory, -1)?;
            items(after, &mut delta.inventory, 1)?;
            delta.inventory.retain(|_, n| *n != 0);
            for (category, item) in delta.inventory.keys() {
                *bytes += category.len() + item.len() + 8;
            }
        }
        if before["completion_claims"] != after["completion_claims"] {
            let mut prior = before["completion_claims"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .map(|x| x.as_str().ok_or(INVALID))
                .collect::<std::result::Result<HashSet<_>, _>>()?;
            for claim in after["completion_claims"].as_array().ok_or(INVALID)? {
                let key = claim.as_str().ok_or(INVALID)?;
                if !prior.remove(key) {
                    *bytes += key.len();
                    delta.claims.push(key.into());
                }
            }
            if !prior.is_empty() {
                return Err(CONFLICT.into());
            }
        }
        let left = before.as_object().ok_or(INVALID)?;
        let right = after.as_object().ok_or(INVALID)?;
        for key in left
            .keys()
            .chain(right.keys().filter(|k| !left.contains_key(*k)))
        {
            if left.get(key) == right.get(key)
                || RESOURCES.contains(&key.as_str())
                || matches!(
                    key.as_str(),
                    "inventory"
                        | "completion_claims"
                        | "skills"
                        | "level"
                        | "available_skill_points"
                )
                || key == "max_health" && from != to
            {
                continue;
            }
            *bytes += key.len() + canonical(&before[key]).len() + canonical(&after[key]).len();
            delta
                .fields
                .push((key.clone(), left.get(key).cloned(), right.get(key).cloned()));
        }
        Ok(delta)
    }

    fn apply(&self, state: &mut Value, kind: &str, reconcile: bool) -> Result<()> {
        // Preflight every competing effect before mutating anything. A second
        // sale cannot credit money, lose an item or partially change a claim.
        let claims = state["completion_claims"].as_array().ok_or(INVALID)?;
        if self.claims.iter().any(|id| claims.iter().any(|c| c == id)) {
            if !reconcile && self.claims.len() == 1 {
                return Ok(());
            }
            return Err(CONFLICT.into());
        }
        let mut bank = None;
        for (key, before, after) in &self.fields {
            if state.get(key) == before.as_ref() {
                continue;
            }
            if reconcile && kind == "bank" && key == "bank" {
                bank = Some(combine_bank(
                    state.get(key),
                    before.as_ref(),
                    after.as_ref(),
                )?);
                continue;
            }
            let prefer_selected = matches!(
                key.as_str(),
                "productive_actions" | "creative_event_pending" | "global_streak" | "writing_bonus"
            );
            let streak = key == "global_streak" && matches!(kind, "global_streak" | "freeze");
            if reconcile && streak
                || !prefer_selected && (reconcile || state.get(key) != after.as_ref())
            {
                return Err(CONFLICT.into());
            }
        }
        if reconcile {
            // Each branch was valid in isolation, but a patch can cross a
            // constraint between two independently changed profile fields.
            let projected = |key: &str| {
                self.fields
                    .iter()
                    .find(|(k, _, _)| k == key)
                    .map_or_else(|| state.get(key), |(_, _, after)| after.as_ref())
                    .unwrap_or(&Value::Null)
            };
            let legacy = projected("legacy");
            let savings = &legacy["savings"];
            if !bank.as_ref().unwrap_or_else(|| projected("bank")).is_null()
                && !savings.is_null()
                && savings.get("closed").is_none()
                || projected("active_quests")
                    .as_object()
                    .is_some_and(|quests| {
                        quests
                            .keys()
                            .any(|key| legacy["completed"].get(key).is_some())
                    })
                || projected("equipment")["ink"].as_u64().unwrap_or(0) > 0
                    && projected("sessions")["spark"] != true
            {
                return Err(CONFLICT.into());
            }
            if count(&state["available_skill_points"])? + self.points < 0
                || amount(&state["experience"])? + self.amounts[1] < 0
            {
                return Err(CONFLICT.into());
            }
            for (i, key) in SKILLS.iter().enumerate() {
                if count(&state["skills"][key])? + self.skills[i] < 0 {
                    return Err(CONFLICT.into());
                }
            }
        }
        let stock = if !self.inventory.is_empty() {
            let mut stock = self.inventory.clone();
            items(state, &mut stock, 1)?;
            if stock.values().any(|n| *n < 0) {
                return Err(CONFLICT.into());
            }
            Some(stock)
        } else {
            None
        };

        if let Some(value) = bank {
            if value.is_null() {
                state.as_object_mut().ok_or(INVALID)?.remove("bank");
            } else {
                state["bank"] = value;
            }
        }
        if let Some(stock) = stock {
            let mut inventory = Vec::new();
            for ((category, item), n) in stock {
                if n > 0 {
                    inventory.push(json!({"category":category,"item_id":item,"count":n}));
                }
            }
            inventory.sort_by_cached_key(|row| {
                format!(
                    "{}\0{}",
                    row["category"].as_str().unwrap(),
                    row["item_id"].as_str().unwrap()
                )
                .encode_utf16()
                .collect::<Vec<_>>()
            });
            state["inventory"] = Value::Array(inventory);
        }
        if !self.claims.is_empty() {
            let claims = state["completion_claims"].as_array_mut().ok_or(INVALID)?;
            claims.extend(self.claims.iter().map(|s| json!(s)));
            claims.sort_by(|a, b| {
                a.as_str()
                    .unwrap()
                    .encode_utf16()
                    .cmp(b.as_str().unwrap().encode_utf16())
            });
        }
        for (key, before, after) in &self.fields {
            if state.get(key) == before.as_ref() {
                if let Some(value) = after {
                    state[key] = value.clone();
                } else {
                    state.as_object_mut().ok_or(INVALID)?.remove(key);
                }
            }
        }
        for (i, key) in SKILLS.iter().enumerate() {
            state["skills"][key] = json!(count(&state["skills"][key])? + self.skills[i]);
        }
        state["available_skill_points"] =
            json!(count(&state["available_skill_points"])? + self.points);
        for (i, key) in RESOURCES.iter().enumerate() {
            let n = amount(&state[key])? + self.amounts[i];
            let n = match *key {
                "health" => n.clamp(0, amount(&state["max_health"])?),
                "inspiration" => n.clamp(0, 100_000_000),
                _ => n,
            };
            state[key] = json!(progress_codec::decimal(n));
        }
        if self.amounts[1] > 0 && matches!(kind, "adopt_local" | "session_finish") {
            apply_levels(state)?;
        }
        codec::validate_projection(state)
    }
}

// Retain sparse changes while the evidence cursor is already open. Never
// store a second copy of the local snapshots or query the ledger per edit.
#[derive(Default)]
pub(super) struct LocalChanges {
    steps: Vec<([u8; 32], Delta)>,
    bytes: usize,
}

impl LocalChanges {
    pub(super) fn record(&mut self, before: &Value, after: &Value) -> Result<()> {
        let delta = Delta::between(before, after, &mut self.bytes)?;
        if self.bytes > MAX_HISTORY_BYTES {
            return Err(LIMIT.into());
        }
        self.steps
            .push((Sha256::digest(canonical(after)).into(), delta));
        Ok(())
    }

    fn replay(&self, remote: &mut Value, frozen: Option<&Value>) -> Result<usize> {
        let mut archived = 0;
        let mut steps = self.steps.as_slice();
        if let Some(base) = frozen {
            let digest: [u8; 32] = Sha256::digest(canonical(base)).into();
            let end = steps
                .iter()
                .position(|(hash, _)| hash == &digest)
                .ok_or("game_exact_replay_mismatch")?;
            steps = &steps[..end];
        }
        for (_, delta) in steps.iter().rev() {
            // Discard the whole sale if its stock was already consumed.
            if delta.inventory.values().any(|n| *n < 0) {
                let mut stock = delta.inventory.clone();
                items(remote, &mut stock, 1)?;
                if stock.values().any(|n| *n < 0) {
                    archived += 1;
                    continue;
                }
            }
            delta.apply(remote, "adopt_local", true)?;
        }
        Ok(archived)
    }
}

// Called only after verified_local_evidence reproduced all outstanding edits.
// The echo must reproduce exactly the same base against the same parent.
pub(super) fn rebase_local(
    db: &Connection,
    account: &str,
    current: &Value,
    parent: &str,
    changes: &LocalChanges,
) -> Result<(Value, usize)> {
    let portable = crate::game_projection::account_base(current)?;
    let (head, raw): (String, String) = db.query_row(
        "SELECT head_event_id,snapshot_json FROM cloud_game_projection WHERE account_id=?1 AND owner_key='account'",
        [account], |r| Ok((r.get(0)?, r.get(1)?))
    ).map_err(sql)?;
    if head == parent {
        return Ok((portable, 0));
    }
    // A previous upload can be in the confirmed history even though its
    // echo lost the local compare-and-swap to the next edit. Subtract the
    // frozen payload from that upload, not the older materialized projection.
    let echoed: Option<(String, String, i64)> = db.query_row(
        "SELECT e.event_id, d.expected_payload_json, e.server_sequence
         FROM cloud_game_decisions d JOIN cloud_game_events e USING(account_id,event_id)
         JOIN cloud_game_events prev ON prev.account_id=d.account_id AND prev.event_id=?2
         WHERE d.account_id=?1 AND e.owner_key='account' AND e.state='conflict_preserved'
           AND e.server_sequence>prev.server_sequence AND d.expected_local_json=?3
           AND json_extract(CAST(substr(e.canonical_frame,21) AS TEXT),'$.action.kind')='adopt_local'
         ORDER BY e.server_sequence DESC LIMIT 1",
        params![account, head, raw], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))
    ).optional().map_err(sql)?;
    let has_echo = echoed.is_some();
    let (anchor, base) = if let Some((id, payload, sequence)) = echoed {
        if !ack_proven(db, account, sequence).map_err(sql)? {
            return Err("game_exact_replay_mismatch".into());
        }
        let frozen = serde_json::from_str::<Value>(&payload).map_err(|_| INVALID)?;
        (id, crate::game_projection::account_base(&frozen)?)
    } else {
        (
            head,
            serde_json::from_str::<Value>(&raw).map_err(|_| INVALID)?,
        )
    };
    if !covers_history(db, account, "account", parent, &anchor, true)? {
        return Err(CONFLICT.into());
    }
    let mut remote = rebuild_chain(db, account, "account", parent)?;
    if remote == base {
        return Ok((portable, 0));
    }
    let archived = changes.replay(&mut remote, has_echo.then_some(&base))?;
    Ok((remote, archived))
}

// A loss received on a fork did not materialize until this merge. Build the
// notice from that loss's own parent, never from unrelated merged HP changes.
pub(super) fn notify_loss(
    db: &Connection,
    scope: &metadata::MetadataScope,
    current: &Value,
    snapshot: &Value,
    output: &mut Value,
) -> Result<()> {
    let streak = &snapshot["global_streak"];
    if streak["lost_day"].is_null() {
        return Ok(());
    }
    let previous = crate::game_projection::streak_base(&current["global_streak"], true)?;
    if previous["lost_day"] == streak["lost_day"] {
        return Ok(());
    }
    let id = loss_id(&scope.canonical_user_id, &previous);
    let loss: Option<(Vec<u8>,String)> = db.query_row(
        "SELECT l.canonical_frame, s.snapshot_json FROM cloud_game_apply_ledger l
         JOIN cloud_game_events e USING(account_id,event_id)
         JOIN cloud_game_snapshots s ON s.account_id=e.account_id AND s.event_id=json_extract(e.parents_json,'$[0]')
         WHERE e.account_id=?1 AND e.event_id=?2 AND e.owner_key='account' AND l.outcome='conflict_preserved'",
        params![scope.account_id,id], |r| Ok((r.get(0)?,r.get(1)?))
    ).optional().map_err(sql)?;
    let Some((frame, raw)) = loss else {
        return Ok(());
    };
    let event = codec::unframe(&frame, false)?;
    if event["version"] != 2
        || event["action"]["kind"] != "global_streak"
        || event["action"]["before"] != previous
        || event["action"]["after"] != *streak
    {
        return Ok(());
    }
    let base: Value = serde_json::from_str(&raw).map_err(|_| INVALID)?;
    let before = crate::game_projection::materialize_account(current, &base)?;
    let parent = event["header"]["parents"][0].as_str().ok_or(INVALID)?;
    let result = transition(&event, &BTreeMap::from([(parent.into(), base)]))?;
    let mut after = crate::game_projection::materialize_account(&before, &result)?;
    let at = text(&event["header"], "updated_at")?;
    crate::game::append_loss_notifications(
        &before,
        &mut after,
        &id,
        at,
        text(&event["action"], "writing_day")?,
    )?;
    output["notifications"] = after["notifications"].take();
    output["gamer"]["last_health_recovery_at"] = json!({"__type__":"datetime","value":at});
    Ok(())
}
