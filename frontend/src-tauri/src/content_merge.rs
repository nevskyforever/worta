//! Merge edits relative to an authenticated snapshot. Versions are ordered by
//! edit time, then receipt and event ID. Never diff two unrelated snapshots.
use serde_json::Value;
use std::ops::Range;

pub(crate) fn field(base: &Value, versions: &[&Value]) -> Value {
    versions
        .iter()
        .rev()
        .copied()
        .find(|&v| v != base)
        .unwrap_or(base)
        .clone()
}

#[derive(Clone, Debug)]
pub(crate) struct Edit {
    pub old: Range<usize>,
    pub new: Range<usize>,
}

// Skip equal ends before aligning the middle. Bound both time and memory even
// for adversarial repeated inputs. A large sparse change can be split along a
// long unchanged run; failure is never interpreted as a full replacement.
pub(crate) fn changes<T: Eq>(a: &[T], b: &[T], text: bool) -> Option<Vec<Edit>> {
    let mut budget = 4_000_000;
    let mut out = Vec::new();
    let mut work = vec![(0..a.len(), 0..b.len())];
    while let Some((mut x, mut y)) = work.pop() {
        while !x.is_empty() && !y.is_empty() && a[x.start] == b[y.start] {
            x.start += 1;
            y.start += 1;
        }
        while !x.is_empty() && !y.is_empty() && a[x.end - 1] == b[y.end - 1] {
            x.end -= 1;
            y.end -= 1;
        }
        if x.is_empty() || y.is_empty() {
            if !x.is_empty() || !y.is_empty() {
                out.push(Edit { old: x, new: y });
            }
            continue;
        }
        let cols = y.len() + 1;
        let cells = (x.len() + 1).checked_mul(cols)?;
        if cells > budget {
            if x.len() < 64 || y.len() < 64 {
                return None;
            }
            // The midpoint itself can contain an edit. Probe several
            // separated anchors before widening the search around each.
            let (i, j) = 'search: {
                for d in 0..=y.len() {
                    for part in [4, 2, 6, 1, 7] {
                        let i = x.start + (x.len() - 32) * part / 8;
                        let mid = y.start + (y.len() - 32) * part / 8;
                        for j in [mid + d, mid.saturating_sub(d)] {
                            if j < y.start || j + 32 > y.end {
                                continue;
                            }
                            budget = budget.checked_sub(32)?;
                            if a[i..i + 32] == b[j..j + 32] {
                                break 'search (i, j);
                            }
                        }
                    }
                }
                return None;
            };
            work.push((i + 32..x.end, j + 32..y.end));
            work.push((x.start..i, y.start..j));
            continue;
        }
        budget -= cells;
        let mut lengths = vec![0u32; cells];
        for i in (0..x.len()).rev() {
            for j in (0..y.len()).rev() {
                let k = i * cols + j;
                lengths[k] = if a[x.start + i] == b[y.start + j] {
                    1 + lengths[k + cols + 1]
                } else {
                    lengths[k + cols].max(lengths[k + 1])
                };
            }
        }
        // A couple of incidental letters in a rewrite are not anchors.
        if text && (lengths[0] as usize) * 2 < x.len().min(y.len()) {
            out.push(Edit { old: x, new: y });
            continue;
        }
        let (mut i, mut j) = (x.start, y.start);
        while i < x.end || j < y.end {
            if i < x.end && j < y.end && a[i] == b[j] {
                i += 1;
                j += 1;
                continue;
            }
            let (s, t) = (i, j);
            while i < x.end || j < y.end {
                if i < x.end && j < y.end && a[i] == b[j] {
                    break;
                }
                let k = (i - x.start) * cols + j - y.start;
                if j == y.end || (i < x.end && lengths[k + cols] >= lengths[k + 1]) {
                    i += 1;
                } else {
                    j += 1;
                }
            }
            out.push(Edit {
                old: s..i,
                new: t..j,
            });
        }
    }
    Some(out)
}

// The callback sees the corresponding unchanged position in each version.
// Rich text uses this to merge formatting independently of character edits.
pub(crate) fn combine<T: Eq + Clone>(
    base: &[T],
    versions: &[&[T]],
    scripts: &[Vec<Edit>],
    mut keep: impl FnMut(usize, &[usize]) -> T,
) -> Vec<T> {
    let mut edits: Vec<_> = scripts
        .iter()
        .enumerate()
        .flat_map(|(v, s)| s.iter().map(move |e| (v, e)))
        .collect();
    edits.sort_by_key(|(v, e)| (e.old.start, *v));
    let mut result = Vec::new();
    let mut cursor = 0;
    let mut shifts = vec![0isize; versions.len()];
    let mut positions = vec![0; versions.len()];
    let mut i = 0;
    while i < edits.len() {
        let start = edits[i].1.old.start;
        for index in cursor..start {
            for (p, s) in positions.iter_mut().zip(&shifts) {
                *p = index.wrapping_add_signed(*s);
            }
            result.push(keep(index, &positions));
        }
        // Pure deletions remove base characters but must not turn two
        // unrelated replacements inside the deleted range into rivals.
        let mut end = start;
        let first = i;
        while i < edits.len() && (edits[i].1.old.start == start || edits[i].1.old.start < end) {
            let (v, e) = edits[i];
            shifts[v] += e.new.len() as isize - e.old.len() as isize;
            cursor = cursor.max(e.old.end);
            if !e.new.is_empty() {
                end = end.max(e.old.end);
            }
            i += 1;
        }
        // Keep insertions even inside a concurrently deleted span. Mutually
        // exclusive substitutions have one winner, never interleaved letters.
        let group = &edits[first..i];
        let winner = group
            .iter()
            .filter(|(_, e)| !e.old.is_empty() && !e.new.is_empty())
            .map(|(v, _)| *v)
            .max();
        let competing = group
            .iter()
            .any(|(v, e)| !e.old.is_empty() && !e.new.is_empty() && Some(*v) != winner);
        let mut seen: Vec<(usize, &[T])> = Vec::new();
        for &(v, e) in group {
            if (e.new.is_empty() && !(competing && Some(v) == winner))
                || (!e.old.is_empty() && Some(v) != winner)
            {
                continue;
            }
            let run = if competing && Some(v) == winner {
                // Preserve the unchanged edges around a narrower winning edit.
                let first = group.iter().find(|(k, _)| *k == v).unwrap().1;
                let last = group.iter().rev().find(|(k, _)| *k == v).unwrap().1;
                if !std::ptr::eq(e, first) {
                    continue;
                }
                &versions[v][first.new.start - (first.old.start - start)
                    ..last.new.end + (end - last.old.end)]
            } else {
                &versions[v][e.new.clone()]
            };
            if e.old.is_empty()
                && group.iter().any(|&(k, later)| {
                    later.old == e.old
                        && later.new.len() > run.len()
                        && versions[k][later.new.clone()].starts_with(run)
                })
            {
                continue;
            }
            if !seen.contains(&(e.old.start, run)) {
                result.extend_from_slice(run);
                seen.push((e.old.start, run));
            }
        }
    }
    for index in cursor..base.len() {
        for (p, s) in positions.iter_mut().zip(&shifts) {
            *p = index.wrapping_add_signed(*s);
        }
        result.push(keep(index, &positions));
    }
    result
}

pub(crate) fn sequence<T: Eq + Clone>(base: &[T], versions: &[&[T]]) -> Option<Vec<T>> {
    let scripts = versions
        .iter()
        .map(|v| changes(base, v, true))
        .collect::<Option<Vec<_>>>()?;
    Some(combine(base, versions, &scripts, |i, _| base[i].clone()))
}

pub(crate) fn text(base: &str, versions: &[&str]) -> Option<String> {
    let mut edits = Vec::new();
    for &v in versions {
        if v != base {
            edits.push(v);
        }
    }
    if edits.len() < 2 {
        return Some(edits.first().copied().unwrap_or(base).to_string());
    }
    let chars = |s: &str| s.chars().collect::<Vec<_>>();
    let a = chars(base);
    let b = edits.iter().map(|v| chars(v)).collect::<Vec<_>>();
    let refs = b.iter().map(Vec::as_slice).collect::<Vec<_>>();
    Some(sequence(&a, &refs)?.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn concurrent_edits() {
        assert_eq!(
            text("abc", &["ab", "abc!", "Xabc", "abc!"]).unwrap(),
            "Xab!"
        );
        assert_eq!(text("ab", &["aБb", "a🌞b", "aБb"]).unwrap(), "aБ🌞b");
        assert_eq!(
            text("раз два три", &["раз три", "раз два три!"]).unwrap(),
            "раз три!"
        );
        assert_eq!(text("abc", &["axc", "ayc"]).unwrap(), "ayc");
        assert_eq!(
            text("Project map", &["Remote", "First", "Latest"]).unwrap(),
            "Latest"
        );
        assert_eq!(
            text("Draft", &["Previously uploaded", "New draft"]).unwrap(),
            "New draft"
        );
        assert_eq!(text("abc", &["aXc", "aYc", "aXc"]).unwrap(), "aXc");
        assert_eq!(text("abc", &["xbc", "aby", ""]).unwrap(), "xy");
        assert_eq!(text("abc", &["abcкон", "abcконец"]).unwrap(), "abcконец");
        let page: String = (0..6000)
            .map(|i| char::from_u32(0x4e00 + i).unwrap())
            .collect();
        let revised = format!("({}middle{})", &page[..9000], &page[9000..]);
        let peer = format!("{}🪶{}", &page[..5250], &page[5250..]);
        assert_eq!(
            text(&page, &[&revised, &peer]).unwrap(),
            format!("({}middle{})", &peer[..9004], &page[9000..])
        );
        let s = "b".repeat(15000);
        assert_eq!(
            text(&s, &[&format!("a{s}z"), &format!("{s}!")]).unwrap(),
            format!("a{s}z!")
        );
    }
}
