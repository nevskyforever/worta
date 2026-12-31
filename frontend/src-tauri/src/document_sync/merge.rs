//! Align whole Tiptap blocks first. Within a changed paragraph align Unicode
//! scalars, treating hard breaks as distinct tokens and marks as attributes.
use crate::{
    content_merge::{self as diff, field},
    content_resolution::Inputs,
    document_codec as codec,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

fn children(v: &Value) -> &[Value] {
    v["content"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn attributes(base: &Value, versions: &[&Value]) -> Value {
    let keys = std::iter::once(base)
        .chain(versions.iter().copied())
        .filter_map(Value::as_object)
        .flat_map(|m| m.keys())
        .collect::<BTreeSet<_>>();
    let mut result = json!({});
    for key in keys {
        let v = versions
            .iter()
            .rev()
            .map(|v| v.get(key))
            .find(|v| *v != base.get(key))
            .unwrap_or_else(|| base.get(key));
        if let Some(value) = v {
            result[key] = value.clone();
        }
    }
    result
}

fn marks(base: &Value, versions: &[&Value]) -> Value {
    let index = |v: &Value| {
        let mut map = json!({});
        for mark in v.as_array().into_iter().flatten() {
            map[mark["type"].as_str().unwrap()] = mark.clone();
        }
        map
    };
    let original = index(base);
    let variants: Vec<_> = versions.iter().map(|v| index(v)).collect();
    let mut merged = attributes(&original, &variants.iter().collect::<Vec<_>>());
    for (name, mark) in merged.as_object_mut().unwrap() {
        let attrs = variants
            .iter()
            .map(|v| &v[name.as_str()]["attrs"])
            .collect::<Vec<_>>();
        let combined = attributes(&original[name.as_str()]["attrs"], &attrs);
        if combined != json!({}) {
            mark["attrs"] = combined;
        }
    }
    Value::Array(merged.as_object().unwrap().values().cloned().collect())
}

#[derive(Clone, Copy)]
struct Glyph {
    ch: Option<char>,
    style: usize,
}
impl PartialEq for Glyph {
    fn eq(&self, other: &Self) -> bool {
        self.ch == other.ch
    }
}
impl Eq for Glyph {}

fn inline(base: &Value, versions: &[&Value]) -> Option<Vec<Value>> {
    let mut styles = vec![];
    let mut glyphs = |v: &Value| {
        let mut out = Vec::new();
        for n in children(v) {
            let style = styles.len();
            styles.push(n.get("marks").cloned().unwrap_or_else(|| json!([])));
            match n["type"].as_str()? {
                "text" => out.extend(n["text"].as_str()?.chars().map(|ch| Glyph {
                    ch: Some(ch),
                    style,
                })),
                "hardBreak" => out.push(Glyph { ch: None, style }),
                _ => return None,
            }
        }
        Some(out)
    };
    let a = glyphs(base)?;
    let b = versions
        .iter()
        .map(|v| glyphs(v))
        .collect::<Option<Vec<_>>>()?;
    let refs = b.iter().map(Vec::as_slice).collect::<Vec<_>>();
    let scripts = refs
        .iter()
        .map(|v| diff::changes(&a, v, true))
        .collect::<Option<Vec<_>>>()?;
    let mut last = Vec::new();
    let mut key = Vec::new();
    let mut style = 0;
    let result = diff::combine(&a, &refs, &scripts, |i, pos| {
        key.clear();
        key.push(a[i].style);
        key.extend(b.iter().zip(pos).map(|(v, j)| v[*j].style));
        if key != last {
            let merged = marks(
                &styles[key[0]],
                &key[1..].iter().map(|k| &styles[*k]).collect::<Vec<_>>(),
            );
            style = styles.len();
            styles.push(merged);
            last.clone_from(&key);
        }
        Glyph { ch: a[i].ch, style }
    });
    let mut output = Vec::new();
    let mut i = 0;
    while i < result.len() {
        let Glyph { ch, style } = result[i];
        let mut node = if ch.is_none() {
            i += 1;
            json!({"type":"hardBreak"})
        } else {
            let mut s = String::new();
            while i < result.len()
                && (result[i].style == style || styles[result[i].style] == styles[style])
            {
                let Some(ch) = result[i].ch else { break };
                s.push(ch);
                i += 1;
            }
            json!({"type":"text","text":s})
        };
        if styles[style].as_array().is_some_and(|m| !m.is_empty()) {
            node["marks"] = styles[style].clone();
        }
        output.push(node);
    }
    Some(output)
}

// A deletion next to an edit shifts all subsequent positions. Align rewritten
// blocks by their text, ignoring mark boundaries, before pairing replacements.
fn pairs(old: &[Value], new: &[Value]) -> Option<Vec<(usize, usize)>> {
    if old.is_empty() || new.is_empty() {
        return Some(vec![]);
    }
    if old.len() == 1 && new.len() == 1 {
        return Some(vec![(0, 0)]);
    }
    let width = new.len() + 1;
    let size = (old.len() + 1).checked_mul(width)?;
    if size > 262144 {
        return None;
    }
    fn sample(v: &Value) -> Vec<char> {
        children(v)
            .iter()
            .filter_map(|s| s["text"].as_str())
            .flat_map(str::chars)
            .take(64)
            .collect()
    }
    let a: Vec<_> = old.iter().map(sample).collect();
    let b: Vec<_> = new.iter().map(sample).collect();
    let mut scores = vec![0; size];
    let mut paired = vec![false; size];
    for i in (0..old.len()).rev() {
        for j in (0..new.len()).rev() {
            let k = i * width + j;
            let common = a[i]
                .iter()
                .zip(&b[j])
                .take_while(|(l, r)| l == r)
                .count()
                .max(
                    a[i].iter()
                        .rev()
                        .zip(b[j].iter().rev())
                        .take_while(|(l, r)| l == r)
                        .count(),
                );
            let score = 1
                + usize::from(old[i]["type"] == new[j]["type"])
                + 32 * common / a[i].len().max(b[j].len()).max(1);
            let take = scores[k + width + 1] + score;
            let skip = scores[k + 1].max(scores[k + width]);
            scores[k] = take.max(skip);
            paired[k] = take >= skip;
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut result = vec![];
    while i < old.len() && j < new.len() {
        let k = i * width + j;
        if paired[k] {
            result.push((i, j));
            i += 1;
            j += 1;
        } else if scores[k + width] >= scores[k + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    Some(result)
}

fn blocks(base: &Value, versions: &[&Value]) -> Option<Vec<Value>> {
    let old = children(base);
    let mut slots: Vec<_> = old.iter().map(|_| Some(Vec::new())).collect();
    let mut inserted = BTreeMap::<usize, Vec<&[Value]>>::new();
    for version in versions {
        let next = children(version);
        for edit in diff::changes(old, next, false)? {
            let aligned = pairs(&old[edit.old.clone()], &next[edit.new.clone()])?;
            let (mut left, mut right) = (edit.old.start, edit.new.start);
            for (i, j) in aligned
                .into_iter()
                .map(|(i, j)| (edit.old.start + i, edit.new.start + j))
                .chain(std::iter::once((edit.old.end, edit.new.end)))
            {
                for slot in &mut slots[left..i] {
                    *slot = None;
                }
                if j > right {
                    let runs = inserted.entry(i).or_default();
                    let run = &next[right..j];
                    if !runs.contains(&run) {
                        runs.push(run);
                    }
                }
                if i < edit.old.end {
                    if let Some(variants) = &mut slots[i] {
                        variants.push(&next[j]);
                    }
                }
                left = i + 1;
                right = j + 1;
            }
        }
    }
    let mut result = Vec::new();
    for i in 0..=old.len() {
        if let Some(runs) = inserted.remove(&i) {
            for run in runs {
                result.extend_from_slice(run);
            }
        }
        if let Some(Some(changed)) = slots.get(i) {
            result.push(node(&old[i], changed)?);
        }
    }
    if result.is_empty() {
        match base["type"].as_str()? {
            "orderedList" | "bulletList" => {
                result.push(json!({"type":"listItem","content":[{"type":"paragraph"}]}))
            }
            _ => result.push(json!({"type":"paragraph"})),
        }
    }
    Some(result)
}

fn node(base: &Value, versions: &[&Value]) -> Option<Value> {
    let Some(&last) = versions.last() else {
        return Some(base.clone());
    };
    if versions.iter().all(|v| *v == last) {
        return Some(last.clone());
    }
    let mut result = json!({"type":field(&base["type"],&versions.iter().map(|v|&v["type"]).collect::<Vec<_>>())});
    let attrs = attributes(
        &base["attrs"],
        &versions.iter().map(|v| &v["attrs"]).collect::<Vec<_>>(),
    );
    if attrs != json!({}) {
        result["attrs"] = attrs;
    }
    let content = match result["type"].as_str()? {
        "horizontalRule" => Vec::new(),
        "paragraph" | "heading" | "codeBlock" => inline(base, versions)?,
        _ => blocks(base, versions)?,
    };
    if !content.is_empty() {
        result["content"] = Value::Array(content);
    }
    Some(result)
}

pub(super) fn combine(Inputs { base, versions }: Inputs) -> Result<Value, String> {
    codec::bounded_stack(move || {
        let error = || "document_merge_ambiguous".to_string();
        let mut doc = versions.last().ok_or_else(error)?.clone();
        // Whole-document tombstones retain the existing edit-time policy.
        // Never use a tombstone as an empty text revision.
        if doc.is_null() || base.is_null() {
            return Ok(doc);
        }
        let live = versions.iter().filter(|v| !v.is_null()).collect::<Vec<_>>();
        for name in ["title", "stage_id", "created_at"] {
            doc[name] = field(
                &base[name],
                &live.iter().map(|v| &v[name]).collect::<Vec<_>>(),
            );
        }
        let bodies = live
            .iter()
            .map(|v| &v["content_json"])
            .filter(|v| *v != &base["content_json"])
            .collect::<Vec<_>>();
        doc["content_json"] = node(&base["content_json"], &bodies).ok_or_else(error)?;
        codec::validate_document(&doc).map_err(|_| error())?;
        Ok(doc)
    })
}
