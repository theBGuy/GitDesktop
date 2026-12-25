//! The settings a conversation shows over the protocol, as the CLI last reported them.

use serde_json::Value;

#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Options(Vec<Choice>);

#[derive(Debug, Clone, PartialEq)]
struct Choice {
    id: String,
    current: String,
    values: Vec<String>,
}

impl Options {
    /// Reads `configOptions`; `None` when there is no such list.
    pub fn read(list: &Value) -> Option<Self> {
        let choice = |option: &Value| {
            let values = option["options"].as_array().into_iter().flatten();
            // An entry may be a group with options of its own.
            let values = values.flat_map(|entry| match entry["options"].as_array() {
                Some(group) => group.iter().collect(),
                None => vec![entry],
            });
            Some(Choice {
                id: option["id"].as_str()?.into(),
                current: option["currentValue"].as_str().unwrap_or_default().into(),
                values: values
                    .filter_map(|entry| entry["value"].as_str().map(str::to_string))
                    .collect(),
            })
        };
        Some(Self(list.as_array()?.iter().filter_map(choice).collect()))
    }

    fn choice(&self, id: &str) -> Option<&Choice> {
        self.0.iter().find(|choice| choice.id == id)
    }

    pub fn current(&self, id: &str) -> Option<&str> {
        self.choice(id).map(|choice| choice.current.as_str())
    }

    pub fn offers(&self, id: &str, value: &str) -> bool {
        self.choice(id)
            .is_some_and(|choice| choice.values.iter().any(|offered| offered == value))
    }

    /// The offered value that ends in `ending`.
    pub fn ending_in(&self, id: &str, ending: &str) -> Option<&str> {
        let values = &self.choice(id)?.values;
        let found = values.iter().find(|value| value.ends_with(ending));
        found.map(String::as_str)
    }

    pub fn moved(&mut self, id: &str, value: &str) {
        if let Some(choice) = self.0.iter_mut().find(|choice| choice.id == id) {
            choice.current = value.into();
        }
    }
}
