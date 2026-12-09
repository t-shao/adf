use std::process::Command;

fn matrix(case: &str) {
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../conformance/matrix.py");
    let status = Command::new(std::env::var_os("ADF_PYTHON").unwrap_or_else(|| "python3".into()))
        .args([
            script,
            "--language",
            "rust",
            "--case",
            case,
            "--adapter",
            env!("CARGO_BIN_EXE_conformance_adapter"),
        ])
        .status()
        .expect("launch shared conformance matrix");
    assert!(status.success(), "{case} conformance failed");
}

#[test]
fn c1_framing_and_vectors() {
    matrix("C1");
}
#[test]
fn c2_cas_and_events() {
    matrix("C2");
}
#[test]
fn c3_idempotency() {
    matrix("C3");
}
#[test]
fn c4_control_flow() {
    matrix("C4");
}
