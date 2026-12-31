fn main() {
    // One half of the large test modules, for GitHub's Macs: compiling all of them takes more
    // memory than a Mac there has. Unset, everything compiles.
    println!("cargo::rerun-if-env-changed=GD_TEST_HALF");
    println!("cargo::rustc-check-cfg=cfg(test_half, values(\"1\", \"2\"))");
    if let Some(half) = std::env::var_os("GD_TEST_HALF") {
        let half = half.to_string_lossy();
        assert!(
            matches!(&*half, "1" | "2"),
            "GD_TEST_HALF is 1 or 2, not {half:?}"
        );
        println!("cargo::rustc-cfg=test_half=\"{half}\"");
        println!("cargo::warning=GD_TEST_HALF={half}: the other half of the tests is left out");
    }
    tauri_build::build()
}
