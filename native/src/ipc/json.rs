use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub enum JsonValue {
    String(String),
    Integer(i64),
    Float(f64),
    Bool(bool),
    Null,
    Array(Vec<JsonValue>),
    Object(JsonObject),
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

    fn parse_array(&mut self) -> Result<Vec<JsonValue>, JsonError> {
        self.skip_whitespace();
        self.expect(b'[')?;
        let mut values = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(b']') {
            self.position += 1;
            return Ok(values);
        }
        loop {
            self.skip_whitespace();
            values.push(self.parse_value()?);
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => {
                    self.position += 1;
                }
                Some(b']') => {
                    self.position += 1;
                    return Ok(values);
                }
                _ => return Err(JsonError("expected ',' or ']'".to_string())),
            }
        }
    }

    fn parse_value(&mut self) -> Result<JsonValue, JsonError> {
        match self.peek() {
            Some(b'"') => Ok(JsonValue::String(self.parse_string()?)),
            Some(b'{') => Ok(JsonValue::Object(self.parse_object()?)),
            Some(b'[') => Ok(JsonValue::Array(self.parse_array()?)),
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
            Some(byte) if byte == b'-' || byte.is_ascii_digit() => self.parse_number(),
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

    fn parse_number(&mut self) -> Result<JsonValue, JsonError> {
        let start = self.position;
        if self.peek() == Some(b'-') {
            self.position += 1;
        }
        let digits_start = self.position;
        while let Some(byte) = self.peek() {
            if byte.is_ascii_digit() {
                self.position += 1;
            } else {
                break;
            }
        }
        if self.position == digits_start {
            return Err(JsonError("invalid number".to_string()));
        }
        let mut is_float = false;
        if self.peek() == Some(b'.') {
            is_float = true;
            self.position += 1;
            let fraction_start = self.position;
            while let Some(byte) = self.peek() {
                if byte.is_ascii_digit() {
                    self.position += 1;
                } else {
                    break;
                }
            }
            if self.position == fraction_start {
                return Err(JsonError("invalid number fraction".to_string()));
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            is_float = true;
            self.position += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.position += 1;
            }
            let exponent_start = self.position;
            while let Some(byte) = self.peek() {
                if byte.is_ascii_digit() {
                    self.position += 1;
                } else {
                    break;
                }
            }
            if self.position == exponent_start {
                return Err(JsonError("invalid number exponent".to_string()));
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.position])
            .map_err(|_| JsonError("invalid number encoding".to_string()))?;
        if is_float {
            text.parse::<f64>()
                .map(JsonValue::Float)
                .map_err(|_| JsonError(format!("invalid number: {text}")))
        } else {
            text.parse::<i64>()
                .map(JsonValue::Integer)
                .map_err(|_| JsonError(format!("invalid integer: {text}")))
        }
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
                            if (0xD800..=0xDBFF).contains(&code) {
                                if self.peek() != Some(b'\\') {
                                    return Err(JsonError("lone high surrogate".to_string()));
                                }
                                self.position += 1;
                                if self.peek() != Some(b'u') {
                                    return Err(JsonError("missing low surrogate".to_string()));
                                }
                                self.position += 1;
                                let low = self.parse_unicode_escape()?;
                                if !(0xDC00..=0xDFFF).contains(&low) {
                                    return Err(JsonError("invalid low surrogate".to_string()));
                                }
                                let combined = 0x10000
                                    + ((u32::from(code) - 0xD800) << 10)
                                    + (u32::from(low) - 0xDC00);
                                let character = char::from_u32(combined).ok_or_else(|| {
                                    JsonError("invalid surrogate pair".to_string())
                                })?;
                                output.push(character);
                            } else {
                                let character =
                                    char::from_u32(u32::from(code)).ok_or_else(|| {
                                        JsonError("invalid unicode escape".to_string())
                                    })?;
                                output.push(character);
                            }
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

pub fn value_to_json(value: &JsonValue) -> String {
    match value {
        JsonValue::String(text) => escape_string(text),
        JsonValue::Integer(number) => number.to_string(),
        JsonValue::Float(number) => {
            if number.is_finite() {
                number.to_string()
            } else {
                "null".to_string()
            }
        }
        JsonValue::Bool(flag) => {
            if *flag {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        JsonValue::Null => "null".to_string(),
        JsonValue::Array(values) => {
            let mut output = String::from("[");
            for (index, entry) in values.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&value_to_json(entry));
            }
            output.push(']');
            output
        }
        JsonValue::Object(object) => object_map_to_json(object),
    }
}

fn object_map_to_json(object: &JsonObject) -> String {
    let mut output = String::from("{");
    for (index, (key, value)) in object.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }
        output.push_str(&escape_string(key));
        output.push(':');
        output.push_str(&value_to_json(value));
    }
    output.push('}');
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
        output.push_str(&value_to_json(value));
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
    fn parses_nested_objects_arrays_and_numbers() {
        let parsed =
            parse_object(r#"{"a":{"b":[1,2.5,true,null,"x"]},"scale":0.5,"neg":-3,"exp":1e2}"#)
                .expect("parse");
        let Some(JsonValue::Object(nested)) = parsed.get("a") else {
            panic!("expected nested object");
        };
        assert_eq!(
            nested.get("b"),
            Some(&JsonValue::Array(vec![
                JsonValue::Integer(1),
                JsonValue::Float(2.5),
                JsonValue::Bool(true),
                JsonValue::Null,
                JsonValue::String("x".to_string()),
            ]))
        );
        assert_eq!(parsed.get("scale"), Some(&JsonValue::Float(0.5)));
        assert_eq!(parsed.get("neg"), Some(&JsonValue::Integer(-3)));
        assert_eq!(parsed.get("exp"), Some(&JsonValue::Float(100.0)));
    }

    #[test]
    fn parses_surrogate_pairs() {
        let parsed = parse_object(r#"{"emoji":"\ud83d\ude00"}"#).expect("parse");
        assert_eq!(
            parsed.get("emoji"),
            Some(&JsonValue::String("\u{1f600}".to_string()))
        );
    }

    #[test]
    fn rejects_trailing_input_and_invalid_values() {
        assert!(parse_object(r#"{"a":1} extra"#).is_err());
        assert!(parse_object("not json").is_err());
        assert!(parse_object(r#"{"a":}"#).is_err());
        assert!(parse_object(r#"{"a":[1,]}"#).is_err());
    }

    #[test]
    fn escapes_strings_and_nested_values_when_serializing() {
        assert_eq!(escape_string("a\n\"b\""), "\"a\\n\\\"b\\\"\"");
        let json = object_to_json(&[
            ("type", JsonValue::String("response".to_string())),
            ("n", JsonValue::Integer(3)),
            (
                "data",
                JsonValue::Object(BTreeMap::from([
                    ("flag".to_string(), JsonValue::Bool(true)),
                    (
                        "items".to_string(),
                        JsonValue::Array(vec![JsonValue::String("a\"b".to_string())]),
                    ),
                ])),
            ),
        ]);
        assert_eq!(
            json,
            r#"{"type":"response","n":3,"data":{"flag":true,"items":["a\"b"]}}"#
        );
    }
}
