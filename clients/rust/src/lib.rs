//! Serial local stdio client for adf.rpc/v1. No third-party crates.
pub mod json;
pub use json::{obj, Json, Result};

use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

pub const DEFAULT_FRAME_BYTES: i64 = 4 * 1024 * 1024;

#[derive(Debug)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Json,
}
impl fmt::Display for RpcError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(output, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for RpcError {}

// Platform-provided SHA-256; no third-party Cargo crates.
#[cfg(target_os = "macos")]
extern "C" {
    fn CC_SHA256(data: *const u8, length: u32, digest: *mut u8) -> *mut u8;
}
#[cfg(target_os = "linux")]
#[link(name = "crypto")]
extern "C" {
    fn SHA256(data: *const u8, length: usize, digest: *mut u8) -> *mut u8;
}
pub fn sha256(bytes: &[u8]) -> Result<String> {
    let mut digest = [0u8; 32];
    let length = u32::try_from(bytes.len())?;
    #[cfg(target_os = "macos")]
    let result = unsafe { CC_SHA256(bytes.as_ptr(), length, digest.as_mut_ptr()) };
    #[cfg(target_os = "linux")]
    let result = unsafe { SHA256(bytes.as_ptr(), length as usize, digest.as_mut_ptr()) };
    if result.is_null() {
        return Err("SHA-256 failed".into());
    }
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

const BASE64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut result = String::new();
    let mut buffer = 0u32;
    let mut bits = 0;
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            result.push(BASE64[((buffer >> bits) & 63) as usize] as char);
        }
    }
    if bits != 0 {
        result.push(BASE64[((buffer << (6 - bits)) & 63) as usize] as char);
    }
    while result.len() % 4 != 0 {
        result.push('=');
    }
    result
}

pub fn base64_decode(text: &str) -> Result<Vec<u8>> {
    let mut result = Vec::new();
    let mut buffer = 0u32;
    let mut bits = 0;
    for byte in text.bytes() {
        if byte == b'=' {
            break;
        }
        let index = BASE64
            .iter()
            .position(|item| *item == byte)
            .ok_or("Invalid base64")?;
        buffer = (buffer << 6) | index as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            result.push((buffer >> bits) as u8);
        }
    }
    if base64_encode(&result) != text {
        return Err("Invalid base64".into());
    }
    Ok(result)
}

fn verify(bytes: &[u8], digest: &str, length: i64) -> Result<()> {
    if i64::try_from(bytes.len())? != length || sha256(bytes)? != digest {
        return Err("CAS integrity verification failed".into());
    }
    Ok(())
}

struct StagedFile(PathBuf);
impl StagedFile {
    fn cleanup(mut self) -> Result<()> {
        fs::remove_file(&self.0)?;
        self.0.clear();
        Ok(())
    }
}
impl Drop for StagedFile {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = fs::remove_file(&self.0);
        }
    }
}

fn stage(staging: &Path, bytes: &[u8]) -> Result<StagedFile> {
    use std::os::unix::fs::OpenOptionsExt;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    loop {
        let path = staging.join(format!(
            "client-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(mut file) => {
                let staged = StagedFile(path);
                file.write_all(bytes)?;
                return Ok(staged);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
}

pub struct Client {
    child: Child,
    input: Option<ChildStdin>,
    output: Option<BufReader<ChildStdout>>,
    sequence: i64,
    pub max_frame_bytes: i64,
    pub initialized: Json,
    staging: PathBuf,
}

impl Client {
    pub fn spawn(command: &[String]) -> Result<Self> {
        let executable = command.first().ok_or("Empty driver command")?;
        let mut child = Command::new(executable)
            .args(&command[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let input = child.stdin.take().ok_or("Missing stdin")?;
        let output = BufReader::new(child.stdout.take().ok_or("Missing stdout")?);
        Ok(Self {
            child,
            input: Some(input),
            output: Some(output),
            sequence: 0,
            max_frame_bytes: DEFAULT_FRAME_BYTES,
            initialized: Json::Null,
            staging: PathBuf::new(),
        })
    }

    pub fn open(command: &[String], info: Json, max_frame: Option<i64>) -> Result<Self> {
        let mut client = Self::spawn(command)?;
        client.initialize(info, max_frame.unwrap_or(DEFAULT_FRAME_BYTES))?;
        Ok(client)
    }

    pub fn initialize(&mut self, info: Json, max_frame: i64) -> Result<Json> {
        let result = self.call_raw(
            "initialize",
            obj([
                ("protocolVersion", "adf.rpc/v1".into()),
                ("irVersions", Json::Array(vec!["wf.ir/v1".into()])),
                ("clientInfo", info),
                ("maxFrameBytes", max_frame.into()),
            ]),
        )?;
        let negotiated = result.at("maxFrameBytes")?.integer()?;
        if result.at("protocolVersion")?.string()? != "adf.rpc/v1"
            || !(512..=max_frame.min(DEFAULT_FRAME_BYTES)).contains(&negotiated)
        {
            return Err("Incompatible initialization response".into());
        }
        self.max_frame_bytes = negotiated;
        self.staging = Path::new(result.at("dataDir")?.string()?).join("staging");
        self.initialized = result.clone();
        Ok(result)
    }

    pub fn send(&mut self, bytes: &[u8]) -> Result<()> {
        let input = self.input.as_mut().ok_or("Closed connection")?;
        input.write_all(bytes)?;
        input.flush()?;
        Ok(())
    }

    pub fn receive(&mut self) -> Result<Json> {
        let mut frame = Vec::new();
        let output = self.output.as_mut().ok_or("Closed connection")?;
        loop {
            let chunk = output.fill_buf()?;
            if chunk.is_empty() {
                return Err("Missing or truncated response frame".into());
            }
            let newline = chunk.iter().position(|byte| *byte == b'\n');
            let count = newline.map_or(chunk.len(), |index| index + 1);
            if frame.len() + count > self.max_frame_bytes as usize {
                return Err("Oversized response frame".into());
            }
            frame.extend_from_slice(&chunk[..count]);
            output.consume(count);
            if newline.is_some() {
                return Json::parse(std::str::from_utf8(&frame)?);
            }
        }
    }

    fn request(&self, method: &str, params: Json, id: i64) -> String {
        format!(
            "{}\n",
            obj([
                ("jsonrpc", "2.0".into()),
                ("id", id.into()),
                ("method", method.into()),
                ("params", params),
            ])
        )
    }

    pub fn call_raw(&mut self, method: &str, params: Json) -> Result<Json> {
        self.sequence += 1;
        let frame = self.request(method, params, self.sequence);
        if frame.len() > self.max_frame_bytes as usize {
            return Err("frame_too_large".into());
        }
        self.send(frame.as_bytes())?;
        let response = self.receive()?;
        if response.at("jsonrpc")?.string()? != "2.0"
            || response.at("id")?.integer()? != self.sequence
        {
            return Err("Unexpected RPC response".into());
        }
        if response.get("error").is_some() == response.get("result").is_some() {
            return Err("Invalid RPC response envelope".into());
        }
        if let Some(error) = response.get("error") {
            return Err(Box::new(RpcError {
                code: error.at("code")?.integer()?,
                message: error.at("message")?.string()?.into(),
                data: error.at("data")?.clone(),
            }));
        }
        Ok(response.at("result")?.clone())
    }

    pub fn call(&mut self, method: &str, params: Json) -> Result<Json> {
        let result = self.call_raw(method, params)?;
        self.resolve_spill(result)
    }

    pub fn blob_put_bytes(
        &mut self,
        bytes: &[u8],
        staged: bool,
        expected: Option<&str>,
    ) -> Result<Json> {
        let digest = sha256(bytes)?;
        if expected.is_some_and(|value| value != digest) {
            return Err("Unexpected input digest".into());
        }
        let params = obj([
            ("contentBase64", base64_encode(bytes).into()),
            ("expectedDigest", digest.clone().into()),
        ]);
        let frame = self.request("blob.put", params.clone(), self.sequence + 1);
        let result =
            if staged || bytes.len() > 1024 * 1024 || frame.len() > self.max_frame_bytes as usize {
                let temporary = stage(&self.staging, bytes)?;
                let result = self.call_raw(
                    "blob.put",
                    obj([
                        (
                            "sourcePath",
                            temporary.0.to_str().ok_or("Non-UTF8 staging path")?.into(),
                        ),
                        ("expectedDigest", digest.clone().into()),
                    ]),
                )?;
                temporary.cleanup()?;
                result
            } else {
                self.call_raw("blob.put", params)?
            };
        if result.at("digest")?.string()? != digest {
            return Err("Unexpected blob.put digest".into());
        }
        verify(bytes, &digest, result.at("byteLength")?.integer()?)?;
        Ok(result)
    }

    pub fn blob_put_file(&mut self, path: &Path, expected: Option<&str>) -> Result<Json> {
        self.blob_put_bytes(&fs::read(path)?, true, expected)
    }

    pub fn blob_get_bytes(&mut self, digest: &str, inline_base64: bool) -> Result<Vec<u8>> {
        let result = self.call_raw(
            "blob.get",
            obj([
                ("digest", digest.into()),
                ("inlineBase64", inline_base64.into()),
            ]),
        )?;
        let bytes = if let Some(path) = result.get("stagedPath") {
            let path = PathBuf::from(path.string()?);
            if path.parent() != Some(&self.staging)
                || fs::symlink_metadata(&path)?.file_type().is_symlink()
            {
                return Err("Invalid staging path".into());
            }
            let temporary = StagedFile(path);
            let content = fs::read(&temporary.0)?;
            temporary.cleanup()?;
            content
        } else {
            base64_decode(result.at("contentBase64")?.string()?)?
        };
        if result.at("digest")?.string()? != digest {
            return Err("Unexpected blob.get digest".into());
        }
        verify(&bytes, digest, result.at("byteLength")?.integer()?)?;
        Ok(bytes)
    }

    pub fn blob_get_file(&mut self, digest: &str, path: &Path) -> Result<()> {
        fs::write(path, self.blob_get_bytes(digest, false)?)?;
        Ok(())
    }

    pub fn resolve_spill(&mut self, result: Json) -> Result<Json> {
        if result.get("oversized") != Some(&Json::Bool(true)) {
            return Ok(result);
        }
        let digest = result.at("blobDigest")?.string()?;
        let bytes = self.blob_get_bytes(digest, false)?;
        verify(&bytes, digest, result.at("byteLength")?.integer()?)?;
        let resolved = Json::parse(std::str::from_utf8(&bytes)?)?;
        for key in ["eventSeq", "kind"] {
            if let Some(expected) = result.get(key) {
                if resolved.at(key)? != expected {
                    return Err("Spill event identity mismatch".into());
                }
            }
        }
        Ok(resolved)
    }

    pub fn read_events(
        &mut self,
        run_id: &str,
        mut cursor: i64,
        mut options: Json,
    ) -> Result<Json> {
        options.set("runId", run_id.into())?;
        options.set("afterEventSeq", cursor.into())?;
        let mut page = self.call("events", options)?;
        let mut events = Vec::new();
        for item in page.at("events")?.array()? {
            let event = self.resolve_spill(item.clone())?;
            cursor += 1;
            if event.at("eventSeq")?.integer()? != cursor
                || event
                    .get("runId")
                    .is_some_and(|id| id.string().ok() != Some(run_id))
            {
                return Err("Event stream discontinuity".into());
            }
            events.push(event);
        }
        if page.at("nextCursor")?.integer()? != cursor {
            return Err("Invalid nextCursor".into());
        }
        page.set("events", Json::Array(events))?;
        Ok(page)
    }

    pub fn close(&mut self) -> Result<()> {
        self.input.take();
        self.output.take();
        self.child.wait()?;
        Ok(())
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.close();
    }
}
