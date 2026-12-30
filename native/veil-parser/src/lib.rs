// Veil Native Rust HTML Extractor (zero external crates, LTO, single-pass zero-alloc streaming).
// Extracts title, meta description, canonical URL, clean readable markdown/text,
// headings, links, images, code blocks, SPA shell heuristics, and challenge markers.

use std::collections::HashSet;
use std::slice;

#[inline]
fn is_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0c)
}

#[inline]
fn is_ascii_alpha(b: u8) -> bool {
    b.is_ascii_alphabetic()
}

#[inline]
fn is_tag_start(html: &[u8], lt: usize) -> bool {
    let len = html.len();
    if lt + 1 >= len {
        return false;
    }
    let next = html[lt + 1];
    if is_ascii_alpha(next) || next == b'!' || next == b'?' {
        return true;
    }
    next == b'/' && lt + 2 < len && is_ascii_alpha(html[lt + 2])
}

#[inline]
fn find_byte(haystack: &[u8], needle: u8, start: usize) -> Option<usize> {
    haystack[start..].iter().position(|&b| b == needle).map(|i| start + i)
}

#[inline]
fn find_subslice_ci(haystack: &[u8], needle_lower: &[u8], start: usize) -> Option<usize> {
    let n = needle_lower.len();
    if n == 0 || start + n > haystack.len() {
        return None;
    }
    let first_lo = needle_lower[0];
    let first_hi = first_lo.to_ascii_uppercase();
    let limit = haystack.len() - n + 1;
    let mut i = start;
    if first_lo == first_hi {
        while i < limit {
            let rel = haystack[i..limit].iter().position(|&b| b == first_lo)?;
            let pos = i + rel;
            let mut ok = true;
            for k in 1..n {
                if haystack[pos + k].to_ascii_lowercase() != needle_lower[k] {
                    ok = false;
                    break;
                }
            }
            if ok {
                return Some(pos);
            }
            i = pos + 1;
        }
        return None;
    }
    while i < limit {
        let b = haystack[i];
        if b == first_lo || b == first_hi {
            let mut ok = true;
            for k in 1..n {
                if haystack[i + k].to_ascii_lowercase() != needle_lower[k] {
                    ok = false;
                    break;
                }
            }
            if ok {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

#[inline]
fn find_tag_end(html: &[u8], start: usize) -> Option<usize> {
    let mut quote = 0u8;
    let mut i = start + 1;
    while i < html.len() {
        let b = html[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[inline]
fn decode_entity_body(body: &str) -> Option<&'static str> {
    match body.len() {
        2 => {
            if body.eq_ignore_ascii_case("lt") { Some("<") }
            else if body.eq_ignore_ascii_case("gt") { Some(">") }
            else { None }
        }
        3 => {
            if body.eq_ignore_ascii_case("amp") { Some("&") }
            else if body.eq_ignore_ascii_case("reg") { Some("\u{00ae}") }
            else { None }
        }
        4 => {
            if body.eq_ignore_ascii_case("quot") { Some("\"") }
            else if body.eq_ignore_ascii_case("apos") { Some("'") }
            else if body.eq_ignore_ascii_case("nbsp") { Some(" ") }
            else if body.eq_ignore_ascii_case("copy") { Some("\u{00a9}") }
            else if body.eq_ignore_ascii_case("bull") { Some("\u{2022}") }
            else { None }
        }
        5 => {
            if body.eq_ignore_ascii_case("mdash") { Some("\u{2014}") }
            else if body.eq_ignore_ascii_case("ndash") { Some("\u{2013}") }
            else if body.eq_ignore_ascii_case("trade") { Some("\u{2122}") }
            else if body.eq_ignore_ascii_case("laquo") { Some("\u{00ab}") }
            else if body.eq_ignore_ascii_case("raquo") { Some("\u{00bb}") }
            else if body.eq_ignore_ascii_case("rsquo") { Some("\u{2019}") }
            else if body.eq_ignore_ascii_case("lsquo") { Some("\u{2018}") }
            else if body.eq_ignore_ascii_case("rdquo") { Some("\u{201d}") }
            else if body.eq_ignore_ascii_case("ldquo") { Some("\u{201c}") }
            else { None }
        }
        6 => {
            if body.eq_ignore_ascii_case("hellip") { Some("\u{2026}") }
            else if body.eq_ignore_ascii_case("middot") { Some("\u{00b7}") }
            else { None }
        }
        _ => None,
    }
}

#[inline]
fn try_decode_entity(s: &str, amp_pos: usize) -> Option<(Option<&'static str>, Option<char>, usize)> {
    let bytes = s.as_bytes();
    let search_end = bytes.len().min(amp_pos + 14);
    let rel_semi = bytes[amp_pos + 1..search_end].iter().position(|&b| b == b';')?;
    let body = &s[amp_pos + 1..amp_pos + 1 + rel_semi];
    if let Some(decoded) = decode_entity_body(body) {
        return Some((Some(decoded), None, amp_pos + rel_semi + 2));
    }
    if body.starts_with('#') {
        let parsed = if body.len() > 2 && (body.as_bytes()[1] == b'x' || body.as_bytes()[1] == b'X') {
            u32::from_str_radix(&body[2..], 16).ok()
        } else {
            body[1..].parse::<u32>().ok()
        };
        if let Some(cp) = parsed.and_then(char::from_u32) {
            return Some((None, Some(cp), amp_pos + rel_semi + 2));
        }
    }
    None
}

fn decode_entities(input: &str) -> String {
    let bytes = input.as_bytes();
    let Some(first_amp) = find_byte(bytes, b'&', 0) else {
        return input.to_string();
    };
    let mut out = String::with_capacity(input.len());
    out.push_str(&input[..first_amp]);
    let mut i = first_amp;
    while i < bytes.len() {
        let Some(amp) = find_byte(bytes, b'&', i) else {
            out.push_str(&input[i..]);
            break;
        };
        if amp > i {
            out.push_str(&input[i..amp]);
        }
        if let Some((s_dec, c_dec, next_i)) = try_decode_entity(input, amp) {
            if let Some(st) = s_dec { out.push_str(st); }
            else if let Some(ch) = c_dec { out.push(ch); }
            i = next_i;
        } else {
            out.push('&');
            i = amp + 1;
        }
    }
    out
}

fn get_attr_raw<'a>(tag: &'a [u8], name_lower: &[u8]) -> Option<&'a [u8]> {
    let len = tag.len();
    let mut i = 1;
    while i < len && !is_space(tag[i]) && tag[i] != b'>' && tag[i] != b'/' {
        i += 1;
    }
    while i < len {
        while i < len && (is_space(tag[i]) || tag[i] == b'/') {
            i += 1;
        }
        if i >= len || tag[i] == b'>' {
            break;
        }
        let ns = i;
        while i < len && !is_space(tag[i]) && tag[i] != b'=' && tag[i] != b'>' && tag[i] != b'/' {
            i += 1;
        }
        let ne = i;
        while i < len && is_space(tag[i]) {
            i += 1;
        }
        let mut vs = i;
        let mut ve = i;
        let mut has_val = false;
        if i < len && tag[i] == b'=' {
            has_val = true;
            i += 1;
            while i < len && is_space(tag[i]) {
                i += 1;
            }
            if i < len && (tag[i] == b'"' || tag[i] == b'\'') {
                let q = tag[i];
                i += 1;
                vs = i;
                while i < len && tag[i] != q {
                    i += 1;
                }
                ve = i;
                if i < len {
                    i += 1;
                }
            } else {
                vs = i;
                while i < len && !is_space(tag[i]) && tag[i] != b'>' {
                    i += 1;
                }
                ve = i;
            }
        }
        if ne - ns == name_lower.len() && tag[ns..ne].eq_ignore_ascii_case(name_lower) {
            return Some(if has_val { &tag[vs..ve] } else { b"" });
        }
    }
    None
}

fn get_attr(tag: &[u8], name_lower: &[u8]) -> Option<String> {
    let raw = get_attr_raw(tag, name_lower)?;
    match std::str::from_utf8(raw) {
        Ok(s) => Some(decode_entities(s)),
        Err(_) => Some(decode_entities(&String::from_utf8_lossy(raw))),
    }
}

fn has_class_raw(cls: Option<&[u8]>, target_lower: &[u8]) -> bool {
    let Some(bytes) = cls else { return false };
    let mut i = 0;
    let len = bytes.len();
    while i < len {
        while i < len && is_space(bytes[i]) {
            i += 1;
        }
        let s = i;
        while i < len && !is_space(bytes[i]) {
            i += 1;
        }
        if i - s == target_lower.len() && bytes[s..i].eq_ignore_ascii_case(target_lower) {
            return true;
        }
    }
    false
}

#[derive(Clone, Copy)]
struct Span {
    content_start: usize,
    content_end: usize,
    end: usize,
}

fn find_balanced(html: &[u8], tag_start: usize, tag_lower: &[u8]) -> Option<Span> {
    let tag_end = find_tag_end(html, tag_start)?;
    if tag_end > tag_start + 1 && html[tag_end - 1] == b'/' {
        return Some(Span { content_start: tag_end + 1, content_end: tag_end + 1, end: tag_end + 1 });
    }
    let tlen = tag_lower.len();
    let len = html.len();
    let mut depth = 1usize;
    let mut pos = tag_end + 1;
    while pos < len {
        let Some(lt) = find_byte(html, b'<', pos) else { break };
        if lt + 3 < len && html[lt + 1] == b'!' && html[lt + 2] == b'-' && html[lt + 3] == b'-' {
            if let Some(ce) = find_subslice_ci(html, b"-->", lt + 4) {
                pos = ce + 3;
            } else {
                break;
            }
            continue;
        }
        let is_close = lt + 1 < len && html[lt + 1] == b'/';
        let ns = if is_close { lt + 2 } else { lt + 1 };
        if ns + tlen <= len && html[ns..ns + tlen].eq_ignore_ascii_case(tag_lower) {
            let after = if ns + tlen < len { html[ns + tlen] } else { b'>' };
            if after == b'>' || after == b'/' || is_space(after) {
                let Some(gt) = find_tag_end(html, lt) else { break };
                if is_close {
                    depth -= 1;
                    if depth == 0 {
                        return Some(Span { content_start: tag_end + 1, content_end: lt, end: gt + 1 });
                    }
                } else if html[gt - 1] != b'/' {
                    depth += 1;
                }
                pos = gt + 1;
                continue;
            }
        }
        pos = lt + 1;
    }
    Some(Span { content_start: tag_end + 1, content_end: len, end: len })
}

#[inline]
fn find_raw_text_close(html: &[u8], after_open: usize, close_pat_lower: &[u8]) -> usize {
    if let Some(idx) = find_subslice_ci(html, close_pat_lower, after_open) {
        if let Some(gt) = find_tag_end(html, idx) {
            return gt + 1;
        }
    }
    html.len()
}

fn strip_simple(frag: &[u8], br_nl: bool, li_nl: bool) -> String {
    if find_byte(frag, b'<', 0).is_none() {
        return match std::str::from_utf8(frag) {
            Ok(s) => decode_entities(s),
            Err(_) => decode_entities(&String::from_utf8_lossy(frag)),
        };
    }
    let mut raw = String::with_capacity(frag.len());
    let len = frag.len();
    let mut pos = 0;
    while pos < len {
        let Some(lt) = find_byte(frag, b'<', pos) else {
            if let Ok(s) = std::str::from_utf8(&frag[pos..]) {
                raw.push_str(s);
            } else {
                raw.push_str(&String::from_utf8_lossy(&frag[pos..]));
            }
            break;
        };
        if lt > pos {
            if let Ok(s) = std::str::from_utf8(&frag[pos..lt]) {
                raw.push_str(s);
            } else {
                raw.push_str(&String::from_utf8_lossy(&frag[pos..lt]));
            }
        }
        if !is_tag_start(frag, lt) {
            raw.push('<');
            pos = lt + 1;
            continue;
        }
        if lt + 3 < len && frag[lt + 1] == b'!' && frag[lt + 2] == b'-' && frag[lt + 3] == b'-' {
            pos = find_subslice_ci(frag, b"-->", lt + 4).map(|c| c + 3).unwrap_or(len);
            continue;
        }
        let Some(gt) = find_tag_end(frag, lt) else {
            raw.push_str(&String::from_utf8_lossy(&frag[lt..]));
            break;
        };
        if br_nl || li_nl {
            let is_close = frag[lt + 1] == b'/';
            let ns = if is_close { lt + 2 } else { lt + 1 };
            let mut ne = ns;
            while ne < gt && !is_space(frag[ne]) && frag[ne] != b'/' {
                ne += 1;
            }
            let tag = &frag[ns..ne];
            if br_nl && !is_close && tag.eq_ignore_ascii_case(b"br") {
                raw.push('\n');
            } else if li_nl && is_close && tag.eq_ignore_ascii_case(b"li") {
                raw.push('\n');
            }
        }
        pos = gt + 1;
    }
    decode_entities(&raw)
}

fn collapse_ws(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut in_ws = true;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b < 0x80 {
            if is_space(b) {
                if !in_ws {
                    out.push(' ');
                    in_ws = true;
                }
                i += 1;
            } else {
                let start = i;
                i += 1;
                while i < bytes.len() && bytes[i] < 0x80 && !is_space(bytes[i]) {
                    i += 1;
                }
                out.push_str(&s[start..i]);
                in_ws = false;
            }
        } else {
            let ch = s[i..].chars().next().unwrap();
            if ch.is_whitespace() {
                if !in_ws {
                    out.push(' ');
                    in_ws = true;
                }
            } else {
                out.push(ch);
                in_ws = false;
            }
            i += ch.len_utf8();
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn resolve_url(base_url: &str, href: &str) -> Option<String> {
    let h = href.trim();
    if h.is_empty() || h.starts_with('#') {
        return None;
    }
    let b = h.as_bytes();
    if b.len() >= 11 && b[..11].eq_ignore_ascii_case(b"javascript:") { return None; }
    if b.len() >= 7 && b[..7].eq_ignore_ascii_case(b"mailto:") { return None; }
    if b.len() >= 4 && b[..4].eq_ignore_ascii_case(b"tel:") { return None; }
    if b.len() >= 5 && b[..5].eq_ignore_ascii_case(b"data:") { return None; }
    if (b.len() >= 7 && b[..7].eq_ignore_ascii_case(b"http://"))
        || (b.len() >= 8 && b[..8].eq_ignore_ascii_case(b"https://"))
    {
        return Some(h.to_string());
    }
    let scheme_end = base_url.find("://")?;
    let scheme = &base_url[..scheme_end];
    if h.starts_with("//") {
        let mut s = String::with_capacity(scheme.len() + 1 + h.len());
        s.push_str(scheme);
        s.push(':');
        s.push_str(h);
        return Some(s);
    }
    let after_scheme = &base_url[scheme_end + 3..];
    let host_end = after_scheme.find('/').unwrap_or(after_scheme.len());
    let origin = &base_url[..scheme_end + 3 + host_end];
    if h.starts_with('/') {
        let mut s = String::with_capacity(origin.len() + h.len());
        s.push_str(origin);
        s.push_str(h);
        return Some(s);
    }
    let path_part = &after_scheme[host_end..];
    let path_no_q = path_part.split(|c| c == '?' || c == '#').next().unwrap_or("/");
    let dir = match path_no_q.rfind('/') {
        Some(idx) => &path_no_q[..=idx],
        None => "/",
    };
    let mut s = String::with_capacity(origin.len() + dir.len() + h.len());
    s.push_str(origin);
    s.push_str(dir);
    s.push_str(h);
    Some(s)
}

#[inline]
fn json_escape_into(s: &str, out: &mut String) {
    out.push('"');
    let bytes = s.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' || b == b'\\' || b < 0x20 {
            if i > start {
                out.push_str(&s[start..i]);
            }
            match b {
                b'"' => out.push_str("\\\""),
                b'\\' => out.push_str("\\\\"),
                b'\n' => out.push_str("\\n"),
                b'\r' => out.push_str("\\r"),
                b'\t' => out.push_str("\\t"),
                0x08 => out.push_str("\\b"),
                0x0c => out.push_str("\\f"),
                c => {
                    use std::fmt::Write;
                    let _ = write!(out, "\\u{:04x}", c as u32);
                }
            }
            start = i + 1;
        }
        i += 1;
    }
    if start < bytes.len() {
        out.push_str(&s[start..]);
    }
    out.push('"');
}

#[inline]
fn push_newline(out: &mut String, count: usize) {
    while out.ends_with(' ') || out.ends_with('\t') {
        out.pop();
    }
    let mut existing = 0;
    for b in out.bytes().rev() {
        if b == b'\n' { existing += 1; } else { break; }
    }
    while existing < count && !out.is_empty() {
        out.push('\n');
        existing += 1;
    }
}

// Zero-allocation streaming whitespace collapse + entity decoding directly into `out`.
fn append_text_str_clean(s: &str, out: &mut String, max_chars: usize) {
    let bytes = s.as_bytes();
    let mut prev_ws = out.is_empty() || out.ends_with(' ') || out.ends_with('\n');
    let mut i = 0;
    let len = bytes.len();
    while i < len && out.len() < max_chars + 16 {
        let b = bytes[i];
        if b < 0x80 {
            if is_space(b) {
                if !prev_ws {
                    out.push(' ');
                    prev_ws = true;
                }
                i += 1;
            } else if b == b'&' {
                if let Some((s_dec, c_dec, next_i)) = try_decode_entity(s, i) {
                    if let Some(st) = s_dec {
                        if st == " " {
                            if !prev_ws { out.push(' '); prev_ws = true; }
                        } else {
                            out.push_str(st);
                            prev_ws = false;
                        }
                    } else if let Some(ch) = c_dec {
                        if ch.is_whitespace() {
                            if !prev_ws { out.push(' '); prev_ws = true; }
                        } else {
                            out.push(ch);
                            prev_ws = false;
                        }
                    }
                    i = next_i;
                } else {
                    out.push('&');
                    prev_ws = false;
                    i += 1;
                }
            } else {
                let start = i;
                i += 1;
                while i < len {
                    let nb = bytes[i];
                    if nb >= 0x80 || nb == b'&' || is_space(nb) {
                        break;
                    }
                    i += 1;
                }
                out.push_str(&s[start..i]);
                prev_ws = false;
            }
        } else {
            let ch = s[i..].chars().next().unwrap();
            if ch.is_whitespace() {
                if !prev_ws {
                    out.push(' ');
                    prev_ws = true;
                }
            } else {
                out.push(ch);
                prev_ws = false;
            }
            i += ch.len_utf8();
        }
    }
}

#[inline]
fn append_text_clean(raw: &[u8], out: &mut String, max_chars: usize) {
    match std::str::from_utf8(raw) {
        Ok(s) => append_text_str_clean(s, out, max_chars),
        Err(_) => {
            let owned = String::from_utf8_lossy(raw);
            append_text_str_clean(&owned, out, max_chars);
        }
    }
}

fn detect_code_lang(code: &str, cls: Option<&[u8]>) -> &'static str {
    if let Some(c) = cls {
        for (needle, lang) in [
            (b"typescript".as_slice(), "ts"), (b"language-ts", "ts"),
            (b"javascript", "js"), (b"language-js", "js"),
            (b"python", "python"), (b"language-py", "python"),
            (b"rust", "rust"), (b"language-rs", "rust"),
            (b"cpp", "cpp"), (b"c++", "cpp"),
            (b"csharp", "csharp"), (b"c#", "csharp"),
            (b"lua", "lua"), (b"bash", "bash"), (b"language-sh", "bash"),
            (b"json", "json"), (b"sql", "sql"), (b"html", "html"), (b"css", "css"),
        ] {
            if find_subslice_ci(c, needle, 0).is_some() {
                return lang;
            }
        }
    }
    if code.contains("#include") || code.contains("std::") || code.contains("uintptr_t") || code.contains("constexpr") {
        return "cpp";
    }
    if code.contains("fn ") && (code.contains("let mut ") || code.contains("impl ") || code.contains("pub fn")) {
        return "rust";
    }
    if code.contains("def ") && (code.contains("import ") || code.contains("self.")) {
        return "python";
    }
    if code.contains("function ") || (code.contains("const ") && code.contains("=>")) {
        return "js";
    }
    "unknown"
}

fn extract_page_impl(html: &[u8], base_url: &str, max_chars: usize, max_links: usize) -> String {
    let len = html.len();
    let mut title = String::new();
    let mut description = String::new();
    let mut canonical = String::new();
    let mut markdown = String::with_capacity((len / 4).min(max_chars + 1024).max(256));
    let mut headings: Vec<(u8, String)> = Vec::new();
    let mut links: Vec<(String, String)> = Vec::new();
    let mut seen_links: HashSet<String> = HashSet::new();
    let mut images: Vec<(String, String)> = Vec::new();
    let mut seen_images: HashSet<String> = HashSet::new();
    let mut code_blocks: Vec<(String, &'static str)> = Vec::new();
    let mut seen_code: HashSet<String> = HashSet::new();

    let mut script_count = 0usize;
    let mut has_spa_root = false;
    let mut has_noscript_js_warning = false;
    let mut has_challenge_marker = false;
    let mut truncated = false;

    let mut pos = 0;
    while pos < len {
        // Early-exit when markdown & all capped metadata collections are saturated
        if truncated
            && links.len() >= max_links
            && images.len() >= 40
            && headings.len() >= 60
            && code_blocks.len() >= 30
        {
            break;
        }

        let Some(lt) = find_byte(html, b'<', pos) else {
            if !truncated && markdown.len() < max_chars {
                append_text_clean(&html[pos..], &mut markdown, max_chars);
            }
            break;
        };

        if lt > pos && !truncated {
            if markdown.len() < max_chars {
                append_text_clean(&html[pos..lt], &mut markdown, max_chars);
            } else {
                truncated = true;
            }
        }

        if !is_tag_start(html, lt) {
            if !truncated && markdown.len() < max_chars {
                markdown.push('<');
            }
            pos = lt + 1;
            continue;
        }

        // Comment
        if lt + 3 < len && html[lt + 1] == b'!' && html[lt + 2] == b'-' && html[lt + 3] == b'-' {
            pos = find_subslice_ci(html, b"-->", lt + 4).map(|c| c + 3).unwrap_or(len);
            continue;
        }

        let Some(gt) = find_tag_end(html, lt) else {
            break;
        };

        let is_close = html[lt + 1] == b'/';
        let ns = if is_close { lt + 2 } else { lt + 1 };
        let mut ne = ns;
        while ne < gt && !is_space(html[ne]) && html[ne] != b'/' {
            ne += 1;
        }
        let tag_bytes = &html[ns..ne];
        if tag_bytes.is_empty() {
            pos = gt + 1;
            continue;
        }
        let first = tag_bytes[0] | 0x20;
        let open_tag = &html[lt..=gt];

        if is_close {
            if !truncated {
                match first {
                    b'p' if tag_bytes.len() == 1 => push_newline(&mut markdown, 2),
                    b'd' if tag_bytes.eq_ignore_ascii_case(b"div") => push_newline(&mut markdown, 1),
                    b's' if tag_bytes.eq_ignore_ascii_case(b"section") => push_newline(&mut markdown, 1),
                    b'a' if tag_bytes.eq_ignore_ascii_case(b"article") => push_newline(&mut markdown, 1),
                    b't' if tag_bytes.eq_ignore_ascii_case(b"tr") => push_newline(&mut markdown, 1),
                    b'l' if tag_bytes.eq_ignore_ascii_case(b"li") => push_newline(&mut markdown, 1),
                    b'b' if tag_bytes.eq_ignore_ascii_case(b"blockquote") => push_newline(&mut markdown, 1),
                    _ => {}
                }
            }
            pos = gt + 1;
            continue;
        }

        match first {
            b's' => {
                if tag_bytes.eq_ignore_ascii_case(b"script") {
                    script_count += 1;
                    pos = find_raw_text_close(html, gt + 1, b"</script");
                    continue;
                }
                if tag_bytes.eq_ignore_ascii_case(b"style") {
                    pos = find_raw_text_close(html, gt + 1, b"</style");
                    continue;
                }
                if tag_bytes.eq_ignore_ascii_case(b"svg") {
                    pos = find_balanced(html, lt, b"svg").map(|s| s.end).unwrap_or(gt + 1);
                    continue;
                }
                if !has_spa_root && tag_bytes.eq_ignore_ascii_case(b"shreddit-app") {
                    has_spa_root = true;
                }
            }
            b't' => {
                if tag_bytes.eq_ignore_ascii_case(b"title") && title.is_empty() {
                    if let Some(sp) = find_balanced(html, lt, b"title") {
                        title = collapse_ws(&strip_simple(&html[sp.content_start..sp.content_end], false, false));
                        if find_subslice_ci(title.as_bytes(), b"just a moment", 0).is_some() {
                            has_challenge_marker = true;
                        }
                        pos = sp.end;
                        continue;
                    }
                } else if tag_bytes.eq_ignore_ascii_case(b"template") {
                    pos = find_balanced(html, lt, b"template").map(|s| s.end).unwrap_or(gt + 1);
                    continue;
                }
            }
            b'n' => {
                if tag_bytes.eq_ignore_ascii_case(b"noscript") {
                    if let Some(sp) = find_balanced(html, lt, b"noscript") {
                        let inner = &html[sp.content_start..sp.content_end];
                        if !has_noscript_js_warning
                            && (find_subslice_ci(inner, b"javascript", 0).is_some()
                                || find_subslice_ci(inner, b"enable js", 0).is_some())
                        {
                            has_noscript_js_warning = true;
                        }
                        pos = sp.end;
                        continue;
                    }
                }
            }
            b'm' => {
                if description.is_empty() && tag_bytes.eq_ignore_ascii_case(b"meta") {
                    let name = get_attr_raw(open_tag, b"name").or_else(|| get_attr_raw(open_tag, b"property"));
                    if let Some(n) = name {
                        if n.eq_ignore_ascii_case(b"description") || n.eq_ignore_ascii_case(b"og:description") {
                            if let Some(c) = get_attr(open_tag, b"content") {
                                description = collapse_ws(&c);
                            }
                        }
                    }
                }
            }
            b'l' => {
                if tag_bytes.len() == 2 && tag_bytes.eq_ignore_ascii_case(b"li") {
                    if !truncated && markdown.len() < max_chars {
                        push_newline(&mut markdown, 1);
                        markdown.push_str("- ");
                    }
                } else if canonical.is_empty() && tag_bytes.eq_ignore_ascii_case(b"link") {
                    if let Some(rel) = get_attr_raw(open_tag, b"rel") {
                        if rel.eq_ignore_ascii_case(b"canonical") {
                            if let Some(h) = get_attr(open_tag, b"href") {
                                if let Some(r) = resolve_url(base_url, &h) {
                                    canonical = r;
                                }
                            }
                        }
                    }
                }
            }
            b'y' => {
                if !has_spa_root && tag_bytes.eq_ignore_ascii_case(b"ytd-app") {
                    has_spa_root = true;
                }
            }
            b'd' => {
                if tag_bytes.eq_ignore_ascii_case(b"div") {
                    if !has_spa_root {
                        if let Some(id) = get_attr_raw(open_tag, b"id") {
                            if id.eq_ignore_ascii_case(b"root")
                                || id.eq_ignore_ascii_case(b"app")
                                || id.eq_ignore_ascii_case(b"__next")
                                || id.eq_ignore_ascii_case(b"__nuxt")
                                || id.eq_ignore_ascii_case(b"react-root")
                            {
                                has_spa_root = true;
                            }
                        }
                    }
                    if let Some(cls) = get_attr_raw(open_tag, b"class") {
                        if !has_challenge_marker && has_class_raw(Some(cls), b"cf-browser-verification") {
                            has_challenge_marker = true;
                        }
                        if (code_blocks.len() < 30 || !truncated) && has_class_raw(Some(cls), b"highlight") {
                            if let Some(sp) = find_balanced(html, lt, b"div") {
                                let code = strip_simple(&html[sp.content_start..sp.content_end], true, true).trim().to_string();
                                if code.len() >= 10 && code_blocks.len() < 30 && !seen_code.contains(&code) {
                                    seen_code.insert(code.clone());
                                    let lang = detect_code_lang(&code, Some(cls));
                                    if !truncated && markdown.len() < max_chars {
                                        push_newline(&mut markdown, 2);
                                        markdown.push_str("```");
                                        if lang != "unknown" { markdown.push_str(lang); }
                                        markdown.push('\n');
                                        markdown.push_str(&code);
                                        markdown.push_str("\n```\n");
                                    }
                                    code_blocks.push((code, lang));
                                }
                                pos = sp.end;
                                continue;
                            }
                        }
                    }
                }
            }
            b'h' => {
                if tag_bytes.len() == 2 && matches!(tag_bytes[1], b'1'..=b'3') {
                    if headings.len() < 60 || !truncated {
                        let level = tag_bytes[1] - b'0';
                        let tag_lower = [b'h', tag_bytes[1]];
                        if let Some(sp) = find_balanced(html, lt, &tag_lower) {
                            let text = collapse_ws(&strip_simple(&html[sp.content_start..sp.content_end], false, false));
                            if !text.is_empty() {
                                if headings.len() < 60 {
                                    headings.push((level, text.clone()));
                                }
                                if !truncated && markdown.len() < max_chars {
                                    push_newline(&mut markdown, 2);
                                    for _ in 0..level { markdown.push('#'); }
                                    markdown.push(' ');
                                    markdown.push_str(&text);
                                    push_newline(&mut markdown, 2);
                                }
                            }
                            pos = sp.end;
                            continue;
                        }
                    }
                }
            }
            b'p' => {
                if tag_bytes.len() == 1 {
                    if !truncated { push_newline(&mut markdown, 2); }
                } else if tag_bytes.eq_ignore_ascii_case(b"pre") {
                    if code_blocks.len() < 30 || !truncated {
                        if let Some(sp) = find_balanced(html, lt, b"pre") {
                            let code = strip_simple(&html[sp.content_start..sp.content_end], true, true).trim().to_string();
                            if code.len() >= 10 && code_blocks.len() < 30 && !seen_code.contains(&code) {
                                let cls_raw = get_attr_raw(open_tag, b"class");
                                let lang = detect_code_lang(&code, cls_raw);
                                if !truncated && markdown.len() < max_chars {
                                    push_newline(&mut markdown, 2);
                                    markdown.push_str("```");
                                    if lang != "unknown" { markdown.push_str(lang); }
                                    markdown.push('\n');
                                    markdown.push_str(&code);
                                    markdown.push_str("\n```\n");
                                }
                                seen_code.insert(code.clone());
                                code_blocks.push((code, lang));
                            }
                            pos = sp.end;
                            continue;
                        }
                    }
                }
            }
            b'a' => {
                if tag_bytes.len() == 1 && links.len() < max_links {
                    if let Some(href) = get_attr(open_tag, b"href") {
                        if let Some(resolved) = resolve_url(base_url, &href) {
                            if let Some(sp) = find_balanced(html, lt, b"a") {
                                let text = collapse_ws(&strip_simple(&html[sp.content_start..sp.content_end], false, false));
                                if !seen_links.contains(&resolved) {
                                    seen_links.insert(resolved.clone());
                                    let label = if text.is_empty() { resolved.clone() } else { text.clone() };
                                    links.push((label, resolved));
                                }
                                if !truncated && !text.is_empty() && markdown.len() < max_chars {
                                    if !markdown.is_empty() && !markdown.ends_with(' ') && !markdown.ends_with('\n') {
                                        markdown.push(' ');
                                    }
                                    markdown.push_str(&text);
                                }
                                pos = sp.end;
                                continue;
                            }
                        }
                    }
                }
            }
            b'i' => {
                if images.len() < 40 && tag_bytes.eq_ignore_ascii_case(b"img") {
                    if let Some(src) = get_attr(open_tag, b"src").or_else(|| get_attr(open_tag, b"data-src")) {
                        if let Some(resolved) = resolve_url(base_url, &src) {
                            let rb = resolved.as_bytes();
                            if find_subslice_ci(rb, b"spacer", 0).is_none()
                                && find_subslice_ci(rb, b"clear.gif", 0).is_none()
                                && find_subslice_ci(rb, b"1x1", 0).is_none()
                                && !seen_images.contains(&resolved)
                            {
                                seen_images.insert(resolved.clone());
                                let alt = get_attr(open_tag, b"alt").map(|a| collapse_ws(&a)).unwrap_or_default();
                                images.push((alt, resolved));
                            }
                        }
                    }
                }
            }
            b'b' => {
                if tag_bytes.eq_ignore_ascii_case(b"br") && !truncated {
                    push_newline(&mut markdown, 1);
                }
            }
            _ => {}
        }

        pos = gt + 1;
    }

    let trimmed_md = markdown.trim();
    let (final_md, text_len) = if trimmed_md.len() <= max_chars {
        (trimmed_md, trimmed_md.chars().count())
    } else {
        let mut count = 0usize;
        let mut cut = trimmed_md.len();
        for (idx, _) in trimmed_md.char_indices() {
            if count == max_chars {
                cut = idx;
                truncated = true;
                break;
            }
            count += 1;
        }
        (&trimmed_md[..cut], count)
    };

    if !has_challenge_marker && text_len < 1200 {
        let mb = final_md.as_bytes();
        if find_subslice_ci(mb, b"checking your browser", 0).is_some()
            || find_subslice_ci(mb, b"just a moment", 0).is_some()
        {
            has_challenge_marker = true;
        }
    }

    let is_likely_spa_shell = !has_challenge_marker
        && ((text_len < 240 && (has_spa_root || has_noscript_js_warning || script_count >= 5))
            || (text_len < 80 && script_count >= 2));

    let mut out = String::with_capacity(final_md.len() + 2048);
    out.push_str("{\"title\":");
    json_escape_into(&title, &mut out);
    out.push_str(",\"description\":");
    json_escape_into(&description, &mut out);
    out.push_str(",\"canonicalUrl\":");
    json_escape_into(&canonical, &mut out);
    out.push_str(",\"markdown\":");
    json_escape_into(final_md, &mut out);
    out.push_str(",\"textLength\":");
    use std::fmt::Write;
    let _ = write!(out, "{}", text_len);
    out.push_str(",\"truncated\":");
    out.push_str(if truncated { "true" } else { "false" });
    out.push_str(",\"isLikelySpaShell\":");
    out.push_str(if is_likely_spa_shell { "true" } else { "false" });
    out.push_str(",\"challengeDetected\":");
    out.push_str(if has_challenge_marker { "true" } else { "false" });
    out.push_str(",\"headings\":[");
    for (i, (lvl, h)) in headings.iter().enumerate() {
        if i > 0 { out.push(','); }
        let _ = write!(out, "{{\"level\":{},\"text\":", lvl);
        json_escape_into(h, &mut out);
        out.push('}');
    }
    out.push_str("],\"links\":[");
    for (i, (t, u)) in links.iter().enumerate() {
        if i > 0 { out.push(','); }
        out.push_str("{\"text\":");
        json_escape_into(t, &mut out);
        out.push_str(",\"url\":");
        json_escape_into(u, &mut out);
        out.push('}');
    }
    out.push_str("],\"images\":[");
    for (i, (a, u)) in images.iter().enumerate() {
        if i > 0 { out.push(','); }
        out.push_str("{\"alt\":");
        json_escape_into(a, &mut out);
        out.push_str(",\"url\":");
        json_escape_into(u, &mut out);
        out.push('}');
    }
    out.push_str("],\"codeBlocks\":[");
    for (i, (c, lang)) in code_blocks.iter().enumerate() {
        if i > 0 { out.push(','); }
        out.push_str("{\"language\":");
        json_escape_into(lang, &mut out);
        out.push_str(",\"code\":");
        json_escape_into(c, &mut out);
        out.push('}');
    }
    out.push_str("]}");
    out
}

unsafe fn return_string(s: String, out_len: *mut usize) -> *mut u8 {
    let mut bytes = s.into_bytes();
    bytes.shrink_to_fit();
    let len = bytes.len();
    let ptr = bytes.as_mut_ptr();
    std::mem::forget(bytes);
    if !out_len.is_null() {
        *out_len = len;
    }
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn veil_extract_page(
    html_ptr: *const u8,
    html_len: usize,
    url_ptr: *const u8,
    url_len: usize,
    max_chars: u32,
    max_links: u32,
    out_len: *mut usize,
) -> *mut u8 {
    let html = slice::from_raw_parts(html_ptr, html_len);
    let url = std::str::from_utf8(slice::from_raw_parts(url_ptr, url_len)).unwrap_or("");
    let json = extract_page_impl(html, url, max_chars as usize, max_links as usize);
    return_string(json, out_len)
}

#[no_mangle]
pub unsafe extern "C" fn veil_free_buf(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        let _ = Vec::from_raw_parts(ptr, len, len);
    }
}
