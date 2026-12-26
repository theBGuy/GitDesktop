; Clears one app data folder with every link in it taken as a link. The caller
; passes no separator at the end: with one, `rd` empties what a junction leads
; to when the folder itself is one. Overwrites $0.
!macro GD_CLEAR_FOLDER folder
  ${If} ${FileExists} "${folder}"
    ; The prefix admits paths over 260 characters. A network path takes it only
    ; with UNC in place of its two leading separators.
    StrCpy $0 "${folder}" 2
    ${If} $0 == "\\"
      StrCpy $0 "${folder}" "" 2
      StrCpy $0 "\\?\UNC\$0"
    ${Else}
      StrCpy $0 "\\?\${folder}"
    ${EndIf}
    ; `cmd` expands a %NAME% pair in its command line, and `rd` would then clear
    ; another folder. It expands a value only once, so the path travels in one.
    System::Call 'kernel32::SetEnvironmentVariableW(w "GD_CLEAR", w r0)'
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /d /v:off /c rd /s /q "%GD_CLEAR%"'
    Pop $0
  ${EndIf}
!macroend

; Tauri's uninstaller deletes the app data with `RmDir /r`, which follows
; junctions and empties the folders they lead to. Agent worktrees in the app
; data can hold such links, so `rd` clears both folders first: it removes a link.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; The template runs this check only after the hook, and its Cancel ends the
    ; uninstall, so it has to come before anything is deleted.
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

    ; WebView2's processes hold files for a moment after the app is closed, so
    ; there are up to ten tries, with half a second between them.
    Push $0
    Push $1
    ${For} $1 1 10
      ${If} $1 > 1
        Sleep 500
      ${EndIf}
      !insertmacro GD_CLEAR_FOLDER "$APPDATA\${BUNDLEID}"
      !insertmacro GD_CLEAR_FOLDER "$LOCALAPPDATA\${BUNDLEID}"
      ${IfNot} ${FileExists} "$APPDATA\${BUNDLEID}"
      ${AndIfNot} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}"
        ${ExitFor}
      ${EndIf}
    ${Next}
    System::Call 'kernel32::SetEnvironmentVariableW(w "GD_CLEAR", p 0)'
    Pop $1
    Pop $0

    ; `rd` can exit 0 with files left, so the folders are looked at instead. What
    ; is left can hold a link, and the template's `RmDir /r` would follow it.
    ${If} ${FileExists} "$APPDATA\${BUNDLEID}"
    ${OrIf} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}"
      StrCpy $DeleteAppDataCheckboxState 0
    ${EndIf}
  ${EndIf}
!macroend
