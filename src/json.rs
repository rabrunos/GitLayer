//! Just enough JSON to write the answer of `status --json`.

pub enum Json {
    Null,
    Bool(bool),
    Text(String),
    List(Vec<Json>),
    Object(Vec<(&'static str, Json)>),
}

impl From<&str> for Json {
    fn from(text: &str) -> Self {
        Self::Text(text.to_owned())
    }
}

impl From<bool> for Json {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl Json {
    pub fn list<T>(items: &[T], each: impl Fn(&T) -> Json) -> Self {
        Self::List(items.iter().map(each).collect())
    }

    pub fn write(&self) -> String {
        let mut out = String::new();
        self.add(&mut out, 0);
        out
    }

    fn add(&self, out: &mut String, depth: usize) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
            Self::Text(text) => quote(out, text),
            Self::List(items) => group(out, depth, ['[', ']'], items, |out, item| item.add(out, depth + 1)),
            Self::Object(fields) => group(out, depth, ['{', '}'], fields, |out, (name, value)| {
                quote(out, name);
                out.push_str(": ");
                value.add(out, depth + 1);
            }),
        }
    }
}

fn group<T>(out: &mut String, depth: usize, marks: [char; 2], items: &[T], mut each: impl FnMut(&mut String, &T)) {
    out.push(marks[0]);
    for (at, item) in items.iter().enumerate() {
        out.push_str(if at == 0 { "\n" } else { ",\n" });
        out.push_str(&"  ".repeat(depth + 1));
        each(out, item);
    }
    if !items.is_empty() {
        out.push('\n');
        out.push_str(&"  ".repeat(depth));
    }
    out.push(marks[1]);
}

fn quote(out: &mut String, text: &str) {
    out.push('"');
    for letter in text.chars() {
        match letter {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            letter if letter < ' ' => out.push_str(&format!("\\u{:04x}", u32::from(letter))),
            letter => out.push(letter),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_what_other_programs_can_read() {
        let value = Json::Object(vec![("empty", Json::List(vec![])), ("files", Json::List(vec!["a \"b\"\\\n\u{1}ç".into(), true.into(), Json::Null]))]);
        assert_eq!(value.write(), "{\n  \"empty\": [],\n  \"files\": [\n    \"a \\\"b\\\"\\\\\\n\\u0001ç\",\n    true,\n    null\n  ]\n}");
    }
}
