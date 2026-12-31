//! Merge only the editor's formatting vocabulary. Old arbitrary HTML remains
//! untouched when the body was not edited. Never splice a tag, URL or entity.
use crate::content_merge;

fn anchor(tag: &str) -> bool {
    let Some(href) = tag
        .strip_prefix("a href=\"")
        .and_then(|s| s.strip_suffix("\" rel=\"noopener noreferrer\""))
    else {
        return false;
    };
    (href.starts_with("https://") || href.starts_with("http://") || href.starts_with("mailto:"))
        && !href.contains(['"', '<', '>'])
        && !href.chars().any(char::is_control)
}

fn tokens<'a>(mut input: &'a str, budget: &mut usize) -> Option<Vec<&'a str>> {
    let mut stack = Vec::new();
    let mut result = Vec::new();
    while !input.is_empty() {
        *budget = budget.checked_sub(1)?;
        let len = if let Some(tail) = input.strip_prefix('<') {
            let end = tail.find('>')?;
            let tag = &tail[..end];
            if let Some(close) = tag.strip_prefix('/') {
                if stack.pop()? != close {
                    return None;
                }
            } else if tag == "hr" && stack.contains(&"p") {
                return None;
            } else if !matches!(tag, "br" | "hr") {
                let name = match tag {
                    "p" | "div" | "span" | "strong" | "b" | "em" | "i" | "u" | "s" | "strike"
                    | "sub" | "sup" | "ul" | "ol" | "li" | "blockquote" | "pre" | "code" | "h1"
                    | "h2" | "h3" | "h4" | "h5" | "h6" => tag,
                    _ if anchor(tag) && !stack.contains(&"a") => "a",
                    _ => return None,
                };
                if stack.len() >= 128
                    || (name == "li" && !matches!(stack.last(), Some(&"ul" | &"ol")))
                    || (matches!(
                        name,
                        "p" | "div"
                            | "ul"
                            | "ol"
                            | "blockquote"
                            | "pre"
                            | "h1"
                            | "h2"
                            | "h3"
                            | "h4"
                            | "h5"
                            | "h6"
                    ) && stack.contains(&"p"))
                {
                    return None;
                }
                stack.push(name);
            }
            end + 2
        } else if let Some(tail) = input.strip_prefix('&') {
            let end = tail.find(';')?;
            let entity = &tail[..end];
            if !matches!(
                entity,
                "amp" | "lt" | "gt" | "nbsp" | "quot" | "apos" | "#39"
            ) {
                return None;
            }
            end + 2
        } else {
            input.chars().next()?.len_utf8()
        };
        let (token, rest) = input.split_at(len);
        result.push(token);
        input = rest;
    }
    stack.is_empty().then_some(result)
}

pub(super) fn valid(value: &str) -> bool {
    let mut budget = 1_048_576;
    tokens(value, &mut budget).is_some()
}

pub(super) fn merge(base: &str, versions: &[&str]) -> Option<String> {
    let mut budget = 1_048_576;
    let base = tokens(base, &mut budget)?;
    let inputs = versions
        .iter()
        .map(|v| tokens(v, &mut budget))
        .collect::<Option<Vec<_>>>()?;
    let merged =
        content_merge::sequence(&base, &inputs.iter().map(Vec::as_slice).collect::<Vec<_>>())?;
    let result = merged.concat();
    // Require balanced nesting and precisely the same tokens after joining.
    let mut remaining = merged.len();
    (tokens(&result, &mut remaining)? == merged).then_some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn automatic_note_merge_keeps_whole_html_tokens() {
        let base = "<p>Кот &amp; дом</p><p>Дождь</p>";
        assert_eq!(
            merge(
                base,
                &[
                    "<p>Кот &amp; дом</p><p>Дождь!</p>",
                    "<p><b>Кот</b> &amp; дом</p><p>Дождь</p>"
                ]
            )
            .unwrap(),
            "<p><b>Кот</b> &amp; дом</p><p>Дождь!</p>"
        );
        assert_eq!(
            merge("<p>ab</p>", &["<p>aXb</p>", "<p>aYb</p>"]).unwrap(),
            "<p>aXYb</p>"
        );
        assert_eq!(
            merge("<p>ab</p>", &["<p>a<br>b</p>", "<p>a&amp;b</p>"]).unwrap(),
            "<p>a<br>&amp;b</p>"
        );
        assert!(merge("<p>ab</p>", &["<p><b>ab</p>", "<p>ab!</p>"]).is_none());
        assert!(merge("<p>ab</p>", &["<p><b>ab</b></p>", "<p><i>ab</i></p>"]).is_none());
        assert!(merge("<p>ab</p>", &["<p><img src=x>ab</p>", "<p>ab!</p>"]).is_none());
    }
}
