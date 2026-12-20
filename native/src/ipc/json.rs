use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonValue {
    String(String),
    Integer(i64),
    Bool(bool),
    Null,
}

pub type JsonObject = BTreeMap<String, JsonValue>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonError(pub String);

impl std::fmt::Display for JsonError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for JsonError {}

struct Parser<'a> {
    bytes: &'a [u8],
    position: usize,
}

impl<'a> Parser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            position: 0,
        }
    }

    fn skip_whitespace(&mut self) {
        while let Some(byte) = self.bytes.get(self.position) {
            if matches!(byte, b' ' | b'\t' | b'\r' | b'\n') {
                self.position += 1;
            } else {
                break;
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.position).copied()
    }

    fn expect(&mut self, expected: u8) -> Result<(), JsonError> {
        match self.peek() {
            Some(actual) if actual == expected => {
                self.position += 1;
                Ok(())
            }
            _ => Err(JsonError(format!(
                "expected '{}' at byte {}",
                expected as char, self.position
            ))),
        }
    }

    fn parse_object(&mut self) -> Result<JsonObject, JsonError> {
        self.skip_whitespace();
        self.expect(b'{')?;
        let mut object = JsonObject::new();
        self.skip_whitespace();
        if self.peek() == Some(b'}') {
            self.position += 1;
            return Ok(object);
        }
        loop {
            self.skip_whitespace();
            let key = self.parse_string()?;
            self.skip_whitespace();
            self.expect(b':')?;
            self.skip_whitespace();
            let value = self.parse_value()?;
            object.insert(key, value);
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => {
                    self.position += 1;
                }
                Some(b'}') => {
                    self.position += 1;
                    return Ok(object);
                }
                _ => return Err(JsonError("expected ',' or '}'".to_string())),
            }
        }
    }

    fn parse_value(&mut self) -> Result<JsonValue, JsonError> {
        match self.peek() {
            Some(b'"') => Ok(JsonValue::String(self.parse_string()?)),
            Some(b't') => {
                self.consume_literal("true")?;
                Ok(JsonValue::Bool(true))
            }
            Some(b'f') => {
                self.consume_literal("false")?;
                Ok(JsonValue::Bool(false))
            }
            Some(b'n') => {
                self.consume_literal("null")?;
                Ok(JsonValue::Null)
            }
            Some(byte) if byte == b'-' || byte.is_ascii_digit() => {
                Ok(JsonValue::Integer(self.parse_integer()?))
            }
            _ => Err(JsonError("unsupported JSON value".to_string())),
        }
    }

    fn consume_literal(&mut self, literal: &str) -> Result<(), JsonError> {
        if self.bytes[self.position..].starts_with(literal.as_bytes()) {
            self.position += literal.len();
            Ok(())
        } else {
            Err(JsonError(format!("expected literal '{literal}'")))
        }
    }

    fn parse_integer(&mut self) -> Result<i64, JsonError> {
        let start = self.position;
        if self.peek() == Some(b'-') {
            self.position += 1;
        }
        while let Some(byte) = self.peek() {
            if byte.is_ascii_digit() {
                self.position += 1;
            } else {
                break;
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.position])
            .map_err(|_| JsonError("invalid number encoding".to_string()))?;
        text.parse::<i64>()
            .map_err(|_| JsonError(format!("invalid integer: {text}")))
    }

    fn parse_string(&mut self) -> Result<String, JsonError> {
        self.expect(b'"')?;
        let mut output = String::new();
        while let Some(byte) = self.peek() {
            self.position += 1;
            match byte {
                b'"' => return Ok(output),
                b'\\' => {
                    let escaped = self
                        .peek()
                        .ok_or_else(|| JsonError("unterminated escape".to_string()))?;
                    self.position += 1;
                    match escaped {
                        b'"' => output.push('"'),
                        b'\\' => output.push('\\'),
                        b'/' => output.push('/'),
                        b'b' => output.push('\u{0008}'),
                        b'f' => output.push('\u{000c}'),
                        b'n' => output.push('\n'),
                        b'r' => output.push('\r'),
                        b't' => output.push('\t'),
                        b'u' => {
                            let code = self.parse_unicode_escape()?;
                            let character = char::from_u32(u32::from(code))
                                .ok_or_else(|| JsonError("invalid unicode escape".to_string()))?;
                            output.push(character);
                        }
                        _ => return Err(JsonError("unsupported escape sequence".to_string())),
                    }
                }
                _ => {
                    let rest = &self.bytes[self.position - 1..];
                    let character = std::str::from_utf8(rest)
                        .map_err(|_| JsonError("invalid UTF-8".to_string()))?
                        .chars()
                        .next()
                        .ok_or_else(|| JsonError("unexpected end of string".to_string()))?;
                    output.push(character);
                    self.position += character.len_utf8() - 1;
                }
            }
        }
        Err(JsonError("unterminated string".to_string()))
    }

    fn parse_unicode_escape(&mut self) -> Result<u16, JsonError> {
        let start = self.position;
        let end = start + 4;
        let hex = self
            .bytes
            .get(start..end)
            .ok_or_else(|| JsonError("short unicode escape".to_string()))?;
        let text = std::str::from_utf8(hex)
            .map_err(|_| JsonError("invalid unicode escape".to_string()))?;
        self.position = end;
        u16::from_str_radix(text, 16)
            .map_err(|_| JsonError("invalid unicode escape digits".to_string()))
    }
}

pub fn parse_object(input: &str) -> Result<JsonObject, JsonError> {
    let mut parser = Parser::new(input);
    let object = parser.parse_object()?;
    parser.skip_whitespace();
    if parser.position != parser.bytes.len() {
        return Err(JsonError(
            "trailing characters after JSON object".to_string(),
        ));
    }
    Ok(object)
}

pub fn escape_string(value: &str) -> String {
    let mut output = String::with_capacity(value.len() + 2);
    output.push('"');
    for character in value.chars() {
        match character {
            '"' => output.push_str("\\\""),
            '\\' => output.push_str("\\\\"),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            other if other < '\u{20}' => {
                output.push_str(&format!("\\u{:04x}", other as u32));
            }
            other => output.push(other),
        }
    }
    output.push('"');
    output
}

pub fn object_to_json(entries: &[(&str, JsonValue)]) -> String {
    let mut output = String::from("{");
    for (index, (key, value)) in entries.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }
        output.push_str(&escape_string(key));
        output.push(':');
        match value {
            JsonValue::String(text) => output.push_str(&escape_string(text)),
            JsonValue::Integer(number) => output.push_str(&number.to_string()),
            JsonValue::Bool(flag) => output.push_str(if *flag { "true" } else { "false" }),
            JsonValue::Null => output.push_str("null"),
        }
    }
    output.push('}');
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_flat_objects_with_escapes() {
        let parsed = parse_object(r#"{"type":"hello","text":"a\nb\"c","n":12}"#).expect("parse");
        assert_eq!(
            parsed.get("type"),
            Some(&JsonValue::String("hello".to_string()))
        );
        assert_eq!(
            parsed.get("text"),
            Some(&JsonValue::String("a\nb\"c".to_string()))
        );
        assert_eq!(parsed.get("n"), Some(&JsonValue::Integer(12)));
    }

    #[test]
    fn rejects_nested_values_and_trailing_input() {
        assert!(parse_object(r#"{"a":{"b":1}}"#).is_err());
        assert!(parse_object(r#"{"a":1} extra"#).is_err());
        assert!(parse_object("not json").is_err());
    }

    #[test]
    fn escapes_strings_when_serializing() {
        assert_eq!(escape_string("a\n\"b\""), "\"a\\n\\\"b\\\"\"");
        let json = object_to_json(&[
            ("type", JsonValue::String("response".to_string())),
            ("n", JsonValue::Integer(3)),
        ]);
        assert_eq!(json, r#"{"type":"response","n":3}"#);
    }
}
