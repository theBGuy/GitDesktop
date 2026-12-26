; The user's answer on deleting the app data (1 is yes); the template reads 0.
Var GdDeleteAppData

; Tauri's uninstaller deletes the app data with `RmDir /r`, which follows
; junctions and empties the folders they lead to. Agent worktrees in the app
; data can hold such links, so the request is taken away from the template.
!macro GD_TAKE_DELETE_REQUEST
  ; Without this, a name the template no longer has may only give a warning.
  !pragma warning push
  !pragma warning error 6000
  StrCpy $GdDeleteAppData $DeleteAppDataCheckboxState
  StrCpy $DeleteAppDataCheckboxState 0
  !pragma warning pop
!macroend

; Clears one app data folder with every link in it taken as a link. Overwrites
; $0 and $2, and pushes the attributes of what is left: -1 when it is gone.
!macro GD_CLEAR_FOLDER folder
  ; The prefix admits paths over 260 characters. A network path takes it only
  ; with UNC in place of its two leading separators.
  StrCpy $0 "${folder}" 2
  ${If} $0 == "\\"
    StrCpy $0 "${folder}" "" 2
    StrCpy $0 "\\?\UNC\$0"
  ${Else}
    StrCpy $0 "\\?\${folder}"
  ${EndIf}
  ; Where this user may not list the parent, `rd /s` can't see that the folder
  ; is a link itself (0x400), and empties what it leads to. So `rd` never gets a
  ; link, nor a folder that nothing can be learned about (-1, also when gone).
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r2'
  ${If} $2 = -1
  ${ElseIf} $2 & 0x400
    ; Windows doesn't remove a link that is read-only.
    System::Call 'kernel32::SetFileAttributesW(w r0, i 0x80)'
    System::Call 'kernel32::RemoveDirectoryW(w r0)'
  ${Else}
    ; `cmd` expands a %NAME% pair in its command line, but a value only once, so
    ; the path travels in one. If it can't be set, an inherited GD_CLEAR could
    ; name another folder, so `rd` doesn't run.
    System::Call 'kernel32::SetEnvironmentVariableW(w "GD_CLEAR", w r0) i .r2'
    ${If} $2 <> 0
      nsExec::Exec '"$SYSDIR\cmd.exe" /d /v:off /c rd /s /q "%GD_CLEAR%"'
      Pop $2
    ${EndIf}
  ${EndIf}
  ; `rd` can exit 0 with files left, so the folder is looked at instead, but not
  ; with `${FileExists}`: that says no for a long path or where the parent can't
  ; be listed, and the tries would end too soon.
  System::Call 'kernel32::GetFileAttributesW(w r0) i .s'
!macroend

; Does what the template's own block does right before this hook, in its order,
; so every install mode gets the folders and keys that the template means.
; Only the two `RmDir /r` are GD_CLEAR_FOLDER here.
!macro GD_DELETE_APP_DATA
  !pragma warning push
  !pragma warning error 6000
  ${If} $GdDeleteAppData = 1
  ${AndIf} $UpdateMode <> 1
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
    SetShellVarContext current

    ; WebView2's processes hold files for a moment after the app is closed, so
    ; there are up to ten tries, with half a second between them.
    Push $0
    Push $1
    Push $2
    ${For} $1 1 10
      ${If} $1 > 1
        Sleep 500
      ${EndIf}
      !insertmacro GD_CLEAR_FOLDER "$APPDATA\${BUNDLEID}"
      !insertmacro GD_CLEAR_FOLDER "$LOCALAPPDATA\${BUNDLEID}"
      Pop $2
      Pop $0
      ${If} $0 = -1
      ${AndIf} $2 = -1
        ${ExitFor}
      ${EndIf}
    ${Next}
    System::Call 'kernel32::SetEnvironmentVariableW(w "GD_CLEAR", p 0)'
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
  !pragma warning pop
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro GD_TAKE_DELETE_REQUEST
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro GD_DELETE_APP_DATA
!macroend
