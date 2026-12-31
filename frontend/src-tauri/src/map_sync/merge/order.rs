use std::collections::{BTreeMap, BTreeSet};

// Keep a longest subsequence of the original siblings as anchors. A branch
// that did not reorder those nodes must not undo a move on another device.
fn anchors(ids: &[&String], positions: &BTreeMap<&String, usize>) -> Vec<bool> {
    let mut tails: Vec<(usize, usize)> = Vec::new();
    let mut previous = vec![None; ids.len()];
    for (i, id) in ids.iter().enumerate() {
        let Some(&pos) = positions.get(id) else {
            continue;
        };
        let slot = tails.partition_point(|(last, _)| *last < pos);
        if slot > 0 {
            previous[i] = Some(tails[slot - 1].1);
        }
        if slot == tails.len() {
            tails.push((pos, i));
        } else {
            tails[slot] = (pos, i);
        }
    }
    let mut fixed = vec![false; ids.len()];
    let mut cursor = tails.last().map(|(_, i)| *i);
    while let Some(i) = cursor {
        fixed[i] = true;
        cursor = previous[i];
    }
    fixed
}

pub(super) fn merge<'a>(
    base: &[String],
    versions: impl Iterator<Item = &'a [String]>,
    keep: &BTreeSet<String>,
) -> Vec<String> {
    let positions = base.iter().enumerate().map(|(i, id)| (id, i)).collect();
    let mut result: Vec<_> = base
        .iter()
        .filter(|id| keep.contains(*id))
        .cloned()
        .collect();
    for version in versions {
        let ids: Vec<_> = version.iter().filter(|id| keep.contains(*id)).collect();
        let fixed = anchors(&ids, &positions);
        let mut moved = BTreeSet::new();
        let mut before = BTreeMap::new();
        let mut run = Vec::new();
        for (id, anchor) in ids.into_iter().zip(fixed) {
            if !anchor {
                moved.insert(id);
                run.push(id.clone());
            } else if !run.is_empty() {
                before.insert(id, std::mem::take(&mut run));
            }
        }
        if moved.is_empty() {
            continue;
        }
        let mut next = Vec::new();
        for id in result {
            if let Some(insert) = before.remove(&id) {
                next.extend(insert);
            }
            if !moved.contains(&id) {
                next.push(id);
            }
        }
        next.append(&mut run);
        result = next;
    }
    // A surviving child whose parent was deleted has no anchor at its new level.
    let present: BTreeSet<_> = result.iter().cloned().collect();
    result.extend(keep.difference(&present).cloned());
    result
}
