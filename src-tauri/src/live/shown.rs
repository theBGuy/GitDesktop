//! What a tool was given, as every driver's requests show it.

use serde_json::{json, Map, Value};

/// How much of a tool's arguments a request shows, and of one of them at the least.
const SHOWN_ARGUMENTS: usize = 2_000;
const SHOWN_OF_ONE: usize = 80;
/// Of a file's name in a title. The request shows it whole.
const NAME_CHARACTERS: usize = 80;

/// A tool's arguments for a request; `None` = it has none. Too long, each is shortened by itself
/// and says how much is missing, so a long one never hides the one after it.
pub(super) fn shown_arguments(arguments: &Value) -> Option<String> {
    let whole = as_text(arguments);
    let is_empty = match arguments {
        Value::Null => true,
        Value::Object(given) => given.is_empty(),
        Value::Array(given) => given.is_empty(),
        _ => whole.trim().is_empty(),
    };
    if is_empty {
        return None;
    }
    if whole.chars().count() <= SHOWN_ARGUMENTS {
        return Some(whole);
    }
    let Value::Object(given) = arguments else {
        return Some(shortened(&whole, SHOWN_ARGUMENTS).unwrap_or(whole));
    };
    let limit = (SHOWN_ARGUMENTS / given.len()).max(SHOWN_OF_ONE);
    let one = |(name, value): (&String, &Value)| {
        let short = shortened(&as_text(value), limit);
        let shown = short.map_or_else(|| value.clone(), |text| json!(text));
        (name.clone(), shown)
    };
    let shown: Map<String, Value> = given.iter().map(one).collect();
    Some(Value::Object(shown).to_string())
}

/// What a request would do to one file, for its title. `None` = the path ends in no name.
pub(super) fn to_one_file(verb: &str, path: &str) -> Option<String> {
    let name = path.rsplit(['/', '\\']).find(|name| !name.is_empty())?;
    Some(match name.char_indices().nth(NAME_CHARACTERS) {
        Some((end, _)) => format!("{verb} {}…", &name[..end]),
        None => format!("{verb} {name}"),
    })
}

fn as_text(value: &Value) -> String {
    let text = value.as_str().map(str::to_string);
    text.unwrap_or_else(|| value.to_string())
}

/// `None` when `text` fits.
fn shortened(text: &str, limit: usize) -> Option<String> {
    let (end, _) = text.char_indices().nth(limit)?;
    let start = &text[..end];
    Some(match text[end..].chars().count() {
        1 => format!("{start}… (1 more character)"),
        n => format!("{start}… ({n} more characters)"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_fits_is_shown_as_it_is() {
        let long = json!({ "a": "x".repeat(1_900) });
        for (value, shown) in [
            (json!({ "to": "x", "n": 1 }), Some(r#"{"n":1,"to":"x"}"#)),
            (long.clone(), Some(long.to_string().as_str())),
            // A server may take something else than an object.
            (json!(["a", 1]), Some(r#"["a",1]"#)),
            (json!("just words"), Some("just words")),
            (json!(0), Some("0")),
            (json!(false), Some("false")),
            (json!({}), None),
            (json!([]), None),
            (json!(" "), None),
            (Value::Null, None),
        ] {
            assert_eq!(shown_arguments(&value).as_deref(), shown, "{value}");
        }
    }

    /// What stands behind a long argument matters as much as what stands before it.
    #[test]
    fn a_long_argument_hides_no_other() {
        let read = |arguments: Value| -> Value {
            serde_json::from_str(&shown_arguments(&arguments).unwrap()).unwrap()
        };
        let one = read(json!({ "a": "é".repeat(3_000), "z": "delete everything" }));
        let cut = format!("{}… (2000 more characters)", "é".repeat(1_000));
        assert_eq!(one, json!({ "a": cut, "z": "delete everything" }));
        // One that isn't a text is shortened as it would be written.
        let list = read(json!({ "a": vec![1; 1_000], "z": 7 }));
        let cut = format!("[{}1… (1001 more characters)", "1,".repeat(499));
        assert_eq!(list, json!({ "a": cut, "z": 7 }));
        let just_over = read(json!({ "a": "x".repeat(2_001) }));
        let cut = format!("{}… (1 more character)", "x".repeat(2_000));
        assert_eq!(just_over, json!({ "a": cut }));
    }

    #[test]
    fn however_many_there_are_each_shows_its_start() {
        let many: Map<String, Value> = (0..100)
            .map(|n| (n.to_string(), json!(format!("{n:<90}"))))
            .collect();
        let shown = shown_arguments(&many.into()).unwrap();
        let shown: Value = serde_json::from_str(&shown).unwrap();
        assert_eq!(shown.as_object().unwrap().len(), 100);
        assert_eq!(shown["99"], format!("{:<80}… (10 more characters)", 99));
    }

    #[test]
    fn a_long_text_says_how_much_is_missing() {
        let shown = shown_arguments(&json!("é".repeat(2_020))).unwrap();
        let expected = format!("{}… (20 more characters)", "é".repeat(2_000));
        assert_eq!(shown, expected);
    }
}
