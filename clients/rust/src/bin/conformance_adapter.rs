use adf_client::{base64_decode, base64_encode, obj, sha256, Client, Json, Result, RpcError};
use std::io::{self, BufRead, Write};
use std::path::Path;

fn dispatch(client: &mut Option<Client>, request: Json) -> Result<Json> {
    let operation = request.at("op")?.string()?;
    match operation {
        "open" | "spawn" => {
            let command = request
                .at("command")?
                .array()?
                .iter()
                .map(|item| Ok(item.string()?.to_owned()))
                .collect::<Result<Vec<_>>>()?;
            if operation == "open" {
                let opened = Client::open(
                    &command,
                    request.at("info")?.clone(),
                    Some(request.at("maxFrameBytes")?.integer()?),
                )?;
                let result = opened.initialized.clone();
                *client = Some(opened);
                return Ok(result);
            }
            *client = Some(Client::spawn(&command)?);
            return Ok(Json::Null);
        }
        "close" => {
            if let Some(mut connection) = client.take() {
                connection.close()?;
            }
            return Ok(Json::Null);
        }
        "verify" => {
            let bytes = base64_decode(request.at("bytes")?.string()?)?;
            if sha256(&bytes)? != request.at("digest")?.string()?
                || bytes.len() as i64 != request.at("length")?.integer()?
            {
                return Err("CAS integrity verification failed".into());
            }
            return Ok(Json::Null);
        }
        _ => {}
    }
    let client = client.as_mut().ok_or("No active client")?;
    match operation {
        "initialize" => client.initialize(
            request.at("info")?.clone(),
            request.at("maxFrameBytes")?.integer()?,
        ),
        "call" => client.call(
            request.at("method")?.string()?,
            request.at("params")?.clone(),
        ),
        "raw" => client.call_raw(
            request.at("method")?.string()?,
            request.at("params")?.clone(),
        ),
        "wire" => {
            for chunk in request.at("chunks")?.array()? {
                client.send(&base64_decode(chunk.string()?)?)?;
            }
            let mut responses = Vec::new();
            for _ in 0..request.at("reads")?.integer()? {
                responses.push(client.receive()?);
            }
            Ok(Json::Array(responses))
        }
        "put" => client.blob_put_bytes(
            &base64_decode(request.at("bytes")?.string()?)?,
            request.get("staged") == Some(&Json::Bool(true)),
            None,
        ),
        "putFile" => client.blob_put_file(Path::new(request.at("path")?.string()?), None),
        "get" => Ok(base64_encode(&client.blob_get_bytes(
            request.at("digest")?.string()?,
            request.at("inline")? == &Json::Bool(true),
        )?)
        .into()),
        "getFile" => {
            client.blob_get_file(
                request.at("digest")?.string()?,
                Path::new(request.at("path")?.string()?),
            )?;
            Ok(Json::Null)
        }
        "resolve" => client.resolve_spill(request.at("value")?.clone()),
        "events" => client.read_events(
            request.at("runId")?.string()?,
            request.at("cursor")?.integer()?,
            request.at("options")?.clone(),
        ),
        _ => Err("Unknown adapter operation".into()),
    }
}

fn main() -> Result<()> {
    let mut client = None;
    for line in io::stdin().lock().lines() {
        let result = Json::parse(&line?).and_then(|request| dispatch(&mut client, request));
        let response = match result {
            Ok(value) => obj([("result", value)]),
            Err(error) => match error.downcast_ref::<RpcError>() {
                Some(rpc) => obj([(
                    "error",
                    obj([
                        ("code", rpc.code.into()),
                        ("message", rpc.message.clone().into()),
                        ("data", rpc.data.clone()),
                    ]),
                )]),
                None => obj([("localError", error.to_string().into())]),
            },
        };
        println!("{response}");
        io::stdout().flush()?;
    }
    Ok(())
}
