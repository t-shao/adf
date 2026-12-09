//! Small JSON value and codec, preserving number lexemes rather than rounding IDs.
use std::collections::BTreeMap;
use std::fmt::{self, Write};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Json {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<Json>),
    Object(BTreeMap<String, Json>),
}

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub fn obj<const N: usize>(entries: [(&str, Json); N]) -> Json {
    Json::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.into(), value))
            .collect(),
    )
}

impl From<&str> for Json {
    fn from(value: &str) -> Self {
        Self::String(value.into())
    }
}
impl From<String> for Json {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}
impl From<i64> for Json {
    fn from(value: i64) -> Self {
        Self::Number(value.to_string())
    }
}
impl From<bool> for Json {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl Json {
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Self::Object(items) => items.get(key),
            _ => None,
        }
    }
    pub fn at(&self, key: &str) -> Result<&Json> {
        self.get(key)
            .ok_or_else(|| format!("Missing JSON field {key}").into())
    }
    pub fn set(&mut self, key: &str, value: Json) -> Result<()> {
        match self {
            Self::Object(items) => {
                items.insert(key.into(), value);
                Ok(())
            }
            _ => Err("Expected object".into()),
        }
    }
    pub fn string(&self) -> Result<&str> {
        match self {
            Self::String(text) => Ok(text),
            _ => Err("Expected string".into()),
        }
    }
    pub fn integer(&self) -> Result<i64> {
        match self {
            Self::Number(number) => Ok(number.parse()?),
            _ => Err("Expected integer".into()),
        }
    }
    pub fn array(&self) -> Result<&[Json]> {
        match self {
            Self::Array(items) => Ok(items),
            _ => Err("Expected array".into()),
        }
    }
    pub fn parse(text: &str) -> Result<Self> {
        let mut parser = Parser {
            text: text.as_bytes(),
            position: 0,
        };
        let value = parser.value(0)?;
        parser.space();
        if parser.position != parser.text.len() {
            return Err("Trailing JSON data".into());
        }
        Ok(value)
    }
}

fn quote(output: &mut fmt::Formatter<'_>, text: &str) -> fmt::Result {
    output.write_char('"')?;
    for ch in text.chars() {
        match ch {
            '"' => output.write_str("\\\"")?,
            '\\' => output.write_str("\\\\")?,
            ch if ch < ' ' => write!(output, "\\u{:04x}", ch as u32)?,
            _ => output.write_char(ch)?,
        }
    }
    output.write_char('"')
}

impl fmt::Display for Json {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Null => output.write_str("null"),
            Self::Bool(flag) => write!(output, "{flag}"),
            Self::Number(number) => output.write_str(number),
            Self::String(text) => quote(output, text),
            Self::Array(items) => {
                output.write_char('[')?;
                for (index, item) in items.iter().enumerate() {
                    if index != 0 {
                        output.write_char(',')?;
                    }
                    write!(output, "{item}")?;
                }
                output.write_char(']')
            }
            Self::Object(items) => {
                output.write_char('{')?;
                for (index, (key, item)) in items.iter().enumerate() {
                    if index != 0 {
                        output.write_char(',')?;
                    }
                    quote(output, key)?;
                    write!(output, ":{item}")?;
                }
                output.write_char('}')
            }
        }
    }
}

struct Parser<'a> {
    text: &'a [u8],
    position: usize,
}
impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.get(self.position).copied()
    }

    fn take(&mut self) -> Result<u8> {
        let byte = self.peek().ok_or("Truncated JSON")?;
        self.position += 1;
        Ok(byte)
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.position += 1;
        }
    }

    fn consume(&mut self, expected: u8) -> bool {
        self.space();
        if self.peek() != Some(expected) {
            return false;
        }
        self.position += 1;
        true
    }

    fn require(&mut self, expected: u8) -> Result<()> {
        if self.consume(expected) {
            Ok(())
        } else {
            Err("Invalid JSON punctuation".into())
        }
    }

    fn hex(&mut self) -> Result<u32> {
        let mut code = 0;
        for _ in 0..4 {
            code = code * 16
                + (self.take()? as char)
                    .to_digit(16)
                    .ok_or("Invalid escape")?;
        }
        Ok(code)
    }

    fn unicode(&mut self) -> Result<char> {
        let mut code = self.hex()?;
        if (0xd800..=0xdbff).contains(&code) {
            if self.take()? != b'\\' || self.take()? != b'u' {
                return Err("Invalid surrogate pair".into());
            }
            let low = self.hex()?;
            if !(0xdc00..=0xdfff).contains(&low) {
                return Err("Invalid surrogate pair".into());
            }
            code = 0x10000 + ((code - 0xd800) << 10) + low - 0xdc00;
        }
        char::from_u32(code).ok_or_else(|| "Invalid Unicode scalar".into())
    }

    fn string(&mut self) -> Result<String> {
        self.require(b'"')?;
        let mut output = Vec::new();
        loop {
            match self.take()? {
                b'"' => return Ok(String::from_utf8(output)?),
                b'\\' => match self.take()? {
                    b'"' => output.push(b'"'),
                    b'\\' => output.push(b'\\'),
                    b'/' => output.push(b'/'),
                    b'b' => output.push(8),
                    b'f' => output.push(12),
                    b'n' => output.push(b'\n'),
                    b'r' => output.push(b'\r'),
                    b't' => output.push(b'\t'),
                    b'u' => output.extend(self.unicode()?.encode_utf8(&mut [0; 4]).as_bytes()),
                    _ => return Err("Invalid JSON escape".into()),
                },
                byte if byte < 32 => return Err("Invalid JSON control character".into()),
                byte => output.push(byte),
            }
        }
    }

    fn digits(&mut self) -> Result<()> {
        let start = self.position;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.position += 1;
        }
        if self.position == start {
            return Err("Expected digit".into());
        }
        Ok(())
    }

    fn number(&mut self) -> Result<Json> {
        let start = self.position;
        if self.peek() == Some(b'-') {
            self.position += 1;
        }
        if self.peek() == Some(b'0') {
            self.position += 1;
        } else {
            self.digits()?;
        }
        if self.peek() == Some(b'.') {
            self.position += 1;
            self.digits()?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.position += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.position += 1;
            }
            self.digits()?;
        }
        Ok(Json::Number(
            std::str::from_utf8(&self.text[start..self.position])?.into(),
        ))
    }

    fn literal(&mut self, word: &[u8], value: Json) -> Result<Json> {
        for expected in word {
            if self.take()? != *expected {
                return Err("Invalid JSON literal".into());
            }
        }
        Ok(value)
    }

    fn value(&mut self, depth: usize) -> Result<Json> {
        if depth > 256 {
            return Err("JSON nesting limit exceeded".into());
        }
        self.space();
        match self.peek() {
            Some(b'"') => Ok(self.string()?.into()),
            Some(b'n') => self.literal(b"null", Json::Null),
            Some(b't') => self.literal(b"true", true.into()),
            Some(b'f') => self.literal(b"false", false.into()),
            Some(b'[') => {
                self.position += 1;
                let mut items = Vec::new();
                if !self.consume(b']') {
                    loop {
                        items.push(self.value(depth + 1)?);
                        if !self.consume(b',') {
                            break;
                        }
                    }
                    self.require(b']')?;
                }
                Ok(Json::Array(items))
            }
            Some(b'{') => {
                self.position += 1;
                let mut items = BTreeMap::new();
                if !self.consume(b'}') {
                    loop {
                        let key = self.string()?;
                        self.require(b':')?;
                        items.insert(key, self.value(depth + 1)?);
                        if !self.consume(b',') {
                            break;
                        }
                    }
                    self.require(b'}')?;
                }
                Ok(Json::Object(items))
            }
            _ => self.number(),
        }
    }
}
