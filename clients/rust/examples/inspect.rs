use adf_client::{obj, Client, Result};

fn main() -> Result<()> {
    let command: Vec<_> = std::env::args().skip(1).collect();
    let mut client = Client::open(
        &command,
        obj([
            ("name", "example".into()),
            ("version", "1".into()),
            ("language", "rust".into()),
        ]),
        None,
    )?;
    println!("{}", client.call("inspect", obj([]))?);
    client.close()
}
