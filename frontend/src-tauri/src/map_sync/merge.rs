//! Reconcile complete, verified snapshots in order. Only the resulting full
//! map goes into the existing decision queue; the current projection is untouched.
use crate::{content_merge, content_resolution::Inputs, map_codec as codec};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

mod order;
type Items = BTreeMap<String, Value>;

fn strings(value: &Value) -> Option<Vec<String>> {
    if value.is_null() {
        return Some(Vec::new());
    }
    value
        .as_array()?
        .iter()
        .map(|v| v.as_str().map(str::to_owned))
        .collect()
}

fn merge_strings(base: &Value, versions: &[&Value]) -> Option<Value> {
    let ids = strings(base)?;
    let lists: Vec<_> = versions.iter().map(|v| strings(v)).collect::<Option<_>>()?;
    // Tags and icons are identified by their value. Preserve intentional
    // duplicates as a whole field when they cannot be identified separately.
    if std::iter::once(&ids)
        .chain(&lists)
        .any(|list| list.iter().collect::<BTreeSet<_>>().len() != list.len())
    {
        return Some(content_merge::field(base, versions));
    }
    let old: BTreeSet<_> = ids.iter().collect();
    let keep = lists
        .iter()
        .flatten()
        .filter(|s| !old.contains(s) || lists.iter().all(|list| list.contains(s)))
        .cloned()
        .collect();
    Some(json!(order::merge(
        &ids,
        lists.iter().map(Vec::as_slice),
        &keep
    )))
}

fn fields(base: &Value, versions: &[&Value]) -> Option<Value> {
    let mut out = serde_json::Map::new();
    let keys: BTreeSet<_> = versions
        .iter()
        .filter_map(|v| v.as_object())
        .flat_map(|o| o.keys())
        .collect();
    for key in keys {
        let old = &base[key];
        let values: Vec<_> = versions.iter().map(|v| &v[key]).collect();
        let value = match key.as_str() {
            "topic" | "text" | "label" | "title"
                if old.is_string() && values.iter().all(|v| v.is_string()) =>
            {
                let revisions = values
                    .iter()
                    .map(|v| v.as_str())
                    .collect::<Option<Vec<_>>>()?;
                Value::String(content_merge::text(old.as_str()?, &revisions)?)
            }
            "tags" | "icons" => merge_strings(old, &values)?,
            "arrows" | "summaries" | "nfprogressFloatingLinks" | "checklist" => {
                records(old, &values, false)?
            }
            "nfprogressFloatingItems" => records(old, &values, true)?,
            "note_id" | "created_at"
                if values.iter().any(|v| v != &values[0])
                    || (!old.is_null() && values[0] != old) =>
            {
                return None;
            }
            _ if values.iter().any(|v| v.is_object())
                && (old.is_null() || values.iter().all(|v| v.is_object())) =>
            {
                let present: Vec<_> = values.into_iter().filter(|v| v.is_object()).collect();
                fields(old, &present)?
            }
            _ => content_merge::field(old, &values),
        };
        if !value.is_null() {
            out.insert(key.clone(), value);
        }
    }
    Some(Value::Object(out))
}

// Old identities must survive in every branch. An identity introduced since
// the common ancestor need only appear on the device that created it.
fn items(base: &Items, versions: &[&Items]) -> Option<Items> {
    let ids: BTreeSet<_> = versions.iter().flat_map(|v| v.keys()).collect();
    let mut out = Items::new();
    for id in ids {
        let rows: Vec<_> = versions.iter().filter_map(|v| v.get(id)).collect();
        let old = base.get(id);
        if old.is_some() && rows.len() != versions.len() {
            continue;
        }
        let value = fields(old.unwrap_or(&Value::Null), &rows)?;
        out.insert(id.clone(), value);
    }
    Some(out)
}

fn list(value: &Value) -> Option<(Vec<String>, Items)> {
    let mut rows = Items::new();
    let mut ids = Vec::new();
    if !value.is_null() {
        for row in value.as_array()? {
            let id = row["id"].as_str()?.to_owned();
            ids.push(id.clone());
            rows.insert(id, row.clone());
        }
    }
    Some((ids, rows))
}

fn records(base: &Value, versions: &[&Value], floating: bool) -> Option<Value> {
    let (ids, old) = list(base)?;
    let lists = versions
        .iter()
        .map(|v| list(v))
        .collect::<Option<Vec<_>>>()?;
    let inputs: Vec<_> = lists.iter().map(|(_, rows)| rows).collect();
    let mut rows = items(&old, &inputs)?;
    if floating {
        repair_parents(&mut rows, &old, &inputs, "");
    }
    let keep = rows.keys().cloned().collect();
    let order = order::merge(&ids, lists.iter().map(|(ids, _)| ids.as_slice()), &keep);
    Some(Value::Array(
        order
            .into_iter()
            .map(|id| rows.remove(&id))
            .collect::<Option<_>>()?,
    ))
}

fn parent(row: &Value) -> &str {
    row["parentId"].as_str().unwrap_or("")
}

// Parent and text changes are independent. If the selected parent disappeared,
// promote new children to the nearest surviving ancestor. In a cycle only the
// oldest competing move is rolled back, retaining the rest of the subtree.
fn repair_parents(rows: &mut Items, old: &Items, versions: &[&Items], root: &str) {
    let mut edges = BTreeMap::new();
    let mut rank = BTreeMap::new();
    // Floating parents may form very long chains. Resolve each deleted
    // ancestor just once, even when many children need promotion.
    let mut promoted = BTreeMap::<&str, &str>::new();
    for (id, row) in rows.iter() {
        let mut target = parent(row);
        let mut removed = Vec::new();
        while !target.is_empty() && !rows.contains_key(target) {
            if let Some(known) = promoted.get(target) {
                target = known;
                break;
            }
            removed.push(target);
            target = old.get(target).map(parent).unwrap_or(root);
        }
        promoted.extend(removed.into_iter().map(|id| (id, target)));
        let prior = old.get(id).map(parent);
        let last = versions
            .iter()
            .rposition(|v| v.get(id).is_some_and(|item| parent(item) == parent(row)));
        if prior != Some(target) {
            rank.insert(id.clone(), last);
        }
        edges.insert(id.clone(), target.to_owned());
    }
    let mut done = BTreeSet::new();
    for id in rows.keys() {
        let mut current = id.as_str();
        let mut path = BTreeSet::new();
        while !current.is_empty() && !done.contains(current) {
            if !path.insert(current.to_owned()) {
                let mut cycle = BTreeSet::new();
                while cycle.insert(current.to_owned()) {
                    current = &edges[current];
                }
                let pivot = cycle
                    .iter()
                    .filter(|id| rank.contains_key(*id))
                    .min_by_key(|id| rank[*id])
                    .unwrap_or(id);
                let fallback = old
                    .get(pivot)
                    .map(parent)
                    .filter(|id| id.is_empty() || done.contains(*id) || *id == root)
                    .unwrap_or(root);
                edges.insert(pivot.clone(), fallback.to_owned());
                break;
            }
            current = &edges[current];
        }
        done.extend(path);
    }
    for (id, target) in edges {
        let row = rows.get_mut(&id).unwrap().as_object_mut().unwrap();
        if target.is_empty() {
            row.remove("parentId");
        } else {
            row.insert("parentId".into(), Value::String(target));
        }
    }
}

#[derive(Default)]
struct Snapshot {
    data: Value,
    nodes: Items,
    // Empty parent is the ordered list of free roots. Real IDs cannot be empty.
    children: BTreeMap<String, Vec<String>>,
    annotations: Items,
}

impl Snapshot {
    fn read(mut map: Value) -> Option<Self> {
        if map.is_null() {
            return Some(Self::default());
        }
        let mut data = map["data"].take();
        let mut nodes = Items::new();
        let mut children = BTreeMap::new();
        let root = data.as_object_mut()?.remove("nodeData")?;
        let root_id = root["id"].as_str()?.to_owned();
        data["nodeData"] = Value::String(root_id);
        let mut pending = vec![(String::new(), root)];
        let mut free = Vec::new();
        if let Some(roots) = data.as_object_mut()?.remove("freeNodes") {
            for node in roots.as_array()? {
                free.push(node["id"].as_str()?.to_owned());
            }
            for node in match roots {
                Value::Array(values) => values,
                _ => return None,
            } {
                pending.push((String::new(), node));
            }
            data["freeNodes"] = json!([]);
        }
        children.insert(String::new(), free);
        while let Some((parent, mut node)) = pending.pop() {
            let id = node["id"].as_str()?.to_owned();
            let Value::Array(list) = node.as_object_mut()?.remove("children")? else {
                return None;
            };
            let mut ids = Vec::new();
            for child in list {
                ids.push(child["id"].as_str()?.to_owned());
                pending.push((id.clone(), child));
            }
            if !parent.is_empty() {
                node["parentId"] = Value::String(parent);
            }
            children.insert(id.clone(), ids);
            nodes.insert(id, node);
        }
        // Positions are only meaningful inside one snapshot. Translate the
        // endpoints to stable identities before combining labels and layouts.
        if let Some(summaries) = data.get_mut("summaries").and_then(Value::as_array_mut) {
            for item in summaries {
                if item["nfprogressFreeSelf"] != true {
                    let ids = children.get(item["parent"].as_str()?)?;
                    for key in ["start", "end"] {
                        item[key] = json!(ids.get(item[key].as_u64()? as usize)?);
                    }
                }
            }
        }
        if let Some(links) = data
            .get_mut("nfprogressFloatingLinks")
            .and_then(Value::as_array_mut)
        {
            for link in links {
                for (id, kind) in [("from", "fromType"), ("to", "toType")] {
                    link[id] = json!([link[kind], link[id]]);
                }
            }
        }
        let annotations = map["annotations"]
            .as_object_mut()?
            .iter_mut()
            .map(|(id, v)| (id.clone(), v.take()))
            .collect();
        Some(Self {
            data,
            nodes,
            children,
            annotations,
        })
    }

    fn order(&self, parent: &str) -> &[String] {
        self.children
            .get(parent)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    // Keep promoted children in the slot occupied by the deleted parent,
    // with the sibling order chosen by the author still intact.
    fn promote(&mut self, live: &Items) {
        let owners: Vec<_> = self
            .children
            .iter()
            .filter(|(owner, ids)| {
                (owner.is_empty() || live.contains_key(*owner))
                    && ids.iter().any(|id| !live.contains_key(id))
            })
            .map(|(owner, _)| owner.clone())
            .collect();
        for owner in owners {
            let mut list = Vec::new();
            let mut stack: Vec<_> = self.order(&owner).iter().rev().collect();
            while let Some(id) = stack.pop() {
                if live.contains_key(id) {
                    list.push(id.clone());
                } else {
                    stack.extend(self.order(id).iter().rev());
                }
            }
            self.children.insert(owner, list);
        }
    }
}

fn assemble(
    id: &str,
    nodes: &mut Items,
    order: &BTreeMap<String, Vec<String>>,
    depth: usize,
) -> Option<Value> {
    if depth > codec::MAX_DEPTH {
        return None;
    }
    let mut node = nodes.remove(id)?;
    node.as_object_mut()?.remove("parentId");
    let children = order
        .get(id)
        .into_iter()
        .flatten()
        .map(|child| assemble(child, nodes, order, depth + 1))
        .collect::<Option<Vec<_>>>()?;
    node["children"] = Value::Array(children);
    Some(node)
}

fn restore_references(
    data: &mut Value,
    nodes: &Items,
    order: &BTreeMap<String, Vec<String>>,
) -> Option<()> {
    let exists = |id: &Value| id.as_str().is_some_and(|id| nodes.contains_key(id));
    if let Some(arrows) = data.get_mut("arrows") {
        arrows
            .as_array_mut()?
            .retain(|item| exists(&item["from"]) && exists(&item["to"]));
    }
    let floating: BTreeSet<_> = data["nfprogressFloatingItems"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["id"].as_str().map(str::to_owned))
        .collect();
    if let Some(links) = data.get_mut("nfprogressFloatingLinks") {
        links.as_array_mut()?.retain_mut(|link| {
            for (id, kind) in [("from", "fromType"), ("to", "toType")] {
                let target = link[id].take();
                link[kind] = target[0].clone();
                link[id] = target[1].clone();
                if link[kind] == "node" {
                    if !exists(&link[id]) {
                        return false;
                    }
                } else if !link[id].as_str().is_some_and(|id| floating.contains(id)) {
                    return false;
                }
            }
            true
        });
    }
    if let Some(summaries) = data.get_mut("summaries") {
        let positions: BTreeMap<_, _> = order
            .iter()
            .flat_map(|(p, ids)| {
                ids.iter()
                    .enumerate()
                    .map(move |(i, id)| (id.as_str(), (p.as_str(), i)))
            })
            .collect();
        let summaries = summaries.as_array_mut()?;
        summaries.retain(|row| exists(&row["parent"]));
        for row in summaries {
            if row["nfprogressFreeSelf"] == true {
                continue;
            }
            let (p, start) = *positions.get(row["start"].as_str()?)?;
            let (q, end) = *positions.get(row["end"].as_str()?)?;
            if p != q || row["parent"] != p {
                return None;
            }
            row["start"] = json!(start.min(end));
            row["end"] = json!(start.max(end));
        }
    }
    Some(())
}

fn merged(base: Value, versions: Vec<Value>) -> Option<Value> {
    if !base.is_null() && versions.iter().any(Value::is_null) {
        return Some(Value::Null);
    }
    let base = Snapshot::read(base)?;
    let mut versions: Vec<_> = versions
        .into_iter()
        .filter(|v| !v.is_null())
        .map(Snapshot::read)
        .collect::<Option<_>>()?;
    if versions.is_empty() {
        return Some(Value::Null);
    }
    let root = versions.first()?.data["nodeData"].as_str()?.to_owned();
    if (!base.data.is_null() && base.data["nodeData"] != root)
        || versions.iter().any(|v| v.data["nodeData"] != root)
    {
        return None;
    }
    let mut data = fields(
        &base.data,
        &versions.iter().map(|v| &v.data).collect::<Vec<_>>(),
    )?;
    let inputs: Vec<_> = versions.iter().map(|v| &v.nodes).collect();
    let mut nodes = items(&base.nodes, &inputs)?;
    if nodes.len() > codec::MAX_NODES {
        return None;
    }
    repair_parents(&mut nodes, &base.nodes, &inputs, &root);
    for version in &mut versions {
        version.promote(&nodes);
    }
    let mut children = BTreeMap::<String, BTreeSet<String>>::new();
    for (id, row) in &nodes {
        if id != &root {
            children
                .entry(parent(row).to_owned())
                .or_default()
                .insert(id.clone());
        }
    }
    let mut orders = BTreeMap::new();
    for (key, keep) in children {
        let order = order::merge(
            base.order(&key),
            versions.iter().map(|v| v.order(&key)),
            &keep,
        );
        orders.insert(key, order);
    }
    restore_references(&mut data, &nodes, &orders)?;
    data["nodeData"] = assemble(&root, &mut nodes, &orders, 0)?;
    if let Some(ids) = orders.get("") {
        let free = ids
            .iter()
            .map(|id| assemble(id, &mut nodes, &orders, 0))
            .collect::<Option<Vec<_>>>()?;
        data["freeNodes"] = Value::Array(free);
    }
    if !nodes.is_empty() {
        return None;
    }
    let annotations = items(
        &base.annotations,
        &versions.iter().map(|v| &v.annotations).collect::<Vec<_>>(),
    )?;
    let annotations = Value::Object(annotations.into_iter().collect());
    codec::validate_map(&data, &annotations).ok()?;
    let mut map = Value::Object(Default::default());
    map["data"] = data;
    map["annotations"] = annotations;
    Some(map)
}

pub(super) fn combine(inputs: Inputs) -> Result<Value, String> {
    codec::bounded_stack(move || {
        merged(inputs.base, inputs.versions).ok_or_else(|| "map_merge_ambiguous".into())
    })
}
