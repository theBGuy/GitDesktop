; The app gives "Open with GitHub Desktop" links back before it is deleted, or Windows would go
; on starting it for them. An update keeps them, since a new version repairs its registration
; and never makes one. So does a setup that removes the old version first: it runs this
; uninstaller in place, under its own name, and any other uninstall runs from a renamed copy.
; The template asks about a running app right after this. Asked here first, a Cancel leaves
; the app and its links as they are.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} $EXEFILE != "uninstall.exe"
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --give-back-links'
  ${EndIf}
!macroend

; A setup that removed the old version can still be cancelled. If its window closes with no app
; there, the program it carries gives the links back. NSIS calls .onGUIEnd for us; this hook is the
; one place outside a section where the names below are defined.
!macro NSIS_HOOK_PREFINISHPAGE
  Function .onGUIEnd
    ReadRegStr $0 HKCU "Software\Classes\GitDesktop.GitHubLinks\shell\open\command" ""
    ${If} $0 != ""
    ${AndIfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      InitPluginsDir
      File "/oname=$PLUGINSDIR\${MAINBINARYNAME}.exe" "${MAINBINARYSRCPATH}"
      ExecWait '"$PLUGINSDIR\${MAINBINARYNAME}.exe" --give-back-links'
    ${EndIf}
  FunctionEnd
!macroend
