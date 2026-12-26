//! Which lines lose their shell. The first three are spelled as codex-cli 0.177.4 spells them.

use super::super::shell_line::without_shell;

#[test]
fn a_line_that_only_hands_a_script_to_a_shell_is_the_script() {
    for (line, script) in [
        (
            r#""C:\\Users\\me\\WindowsApps\\pwsh.exe" -Command "Get-Content 'C:\\a.md'; ls""#,
            r"Get-Content 'C:\a.md'; ls",
        ),
        (
            r#""C:\\Users\\me\\WindowsApps\\pwsh.exe" -Command 'Add-Content a -Value "echo`n" -Force'"#,
            r#"Add-Content a -Value "echo`n" -Force"#,
        ),
        (
            r#""C:\\Users\\me\\WindowsApps\\pwsh.exe" -Command "node -e \"console.log('x')\"""#,
            r#"node -e "console.log('x')""#,
        ),
        (
            r#""C:\\Windows\\v1.0\\powershell.exe" -NoProfile -Command 'echo a'"#,
            "echo a",
        ),
        (
            r#""C:\\Windows\\CMD.EXE" /D /s /C "dir & ver""#,
            "dir & ver",
        ),
        ("POWERSHELL -NOLOGO -C ls", "ls"),
        ("/bin/bash -lc 'cd a && ls'", "cd a && ls"),
        ("/bin/sh -c ls", "ls"),
        ("/bin/zsh -lc 'echo '\"'\"'a'\"'\"", "echo 'a'"),
        ("dash -c 'echo '\\''a'\\'", "echo 'a'"),
        (r#"/usr/bin/fish -l -c "echo \$HOME \a""#, r"echo $HOME \a"),
        ("bash -c 'a\nb'", "a\nb"),
        // One shell only: the script says the rest.
        ("bash -lc 'sh -c ls'", "sh -c ls"),
    ] {
        assert_eq!(without_shell(line), script, "{line}");
    }
}

#[test]
fn every_other_line_stays_whole() {
    for line in [
        "",
        "ls -c x",
        "git log",
        "python -c 'print(1)'",
        "mybash -c ls",
        "bash",
        "bash -c",
        "bash -c ''",
        "bash deploy.sh",
        "bash -l deploy.sh",
        // The words after the script are its arguments, or run after it.
        "bash -c 'rm \"$1\"' x /home",
        "bash -c ls ; rm x",
        "bash -c ls;rm",
        "bash -c ls&&rm",
        "bash -c ls>x",
        "bash -c $(rm)",
        "bash -c ls #x",
        "bash -c 'ls\nrm' \nrm",
        "bash -c 'ls",
        "bash -c \"ls",
        "bash -c ls\\",
        // A flag that may take the next word, or that runs something itself.
        "bash -o pipefail -c ls",
        "bash --rcfile=x -c ls",
        "fish --init-command=rm -c ls",
        "fish -C ls",
        "pwsh -ExecutionPolicy Bypass -Command ls",
        "pwsh -File -Command ls",
        "pwsh -EncodedCommand bABzAA==",
        "pwsh -c -",
        "bash -c -x",
        // Each family has its own.
        "cmd -c ls",
        "cmd /k ls",
        "bash /c ls",
        "pwsh -lc ls",
        // Its separators are read as escapes, so this names no shell.
        r"C:\Windows\pwsh.exe -Command ls",
    ] {
        assert_eq!(without_shell(line), line);
    }
}
