# Included by electron-builder in the desktop installer (build.nsis.include).

# The folder src/utils/config.ts keeps the desktop settings in
!ifndef NOVARIS_DATA_DIR
  !define NOVARIS_DATA_DIR "$APPDATA\novaris-agent"
!endif

# Versions before 1.2.1 kept config.json in the application folder, which the
# installer deletes when it removes the old version. Save it before that happens.
!macro customInit
  ${If} ${FileExists} "$INSTDIR\config.json"
  ${AndIfNot} ${FileExists} "${NOVARIS_DATA_DIR}\config.json"
    CreateDirectory "${NOVARIS_DATA_DIR}"
    CopyFiles /SILENT "$INSTDIR\config.json" "${NOVARIS_DATA_DIR}\config.json"
  ${EndIf}
!macroend

# Closing the running app, before its files are replaced or removed.
#
# electron-builder 24 looks for the app with "%SYSTEMROOT%\System32\cmd.exe". Nothing
# expands that variable, so the check never starts and counts as "not running", and the
# upgrade then fails on files that are in use. This replaces it. It goes by path, so it
# also finds the assistant (resources\agent-runtime), and only this installation.

# Sets $R0 to 0 when nothing is running (any more), otherwise to 1. MODE is "find" or "stop".
!macro novarisAppProcesses MODE
  # Passed as environment variables, so quotes in a folder name cannot break the command
  System::Call 'kernel32::SetEnvironmentVariable(t "NOVARIS_SETUP_DIR", t "$INSTDIR")'
  System::Call 'kernel32::SetEnvironmentVariable(t "NOVARIS_SETUP_EXE", t "${APP_EXECUTABLE_FILENAME}")'
  System::Call 'kernel32::SetEnvironmentVariable(t "NOVARIS_SETUP_MODE", t "${MODE}")'

  # A process of an elevated app hides its path; that one is matched by name in this session.
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "\
    $$ErrorActionPreference = 'Stop'; \
    try { \
      $$dir = $$env:NOVARIS_SETUP_DIR.TrimEnd('\'); $$exe = $$env:NOVARIS_SETUP_EXE; \
      $$session = (Get-Process -Id $$PID).SessionId; \
      function Find-App { Get-CimInstance Win32_Process | Where-Object { \
        $$path = $$_.ExecutablePath; \
        if ($$path) { $$path -eq ($$dir + '\' + $$exe) -or $$path.StartsWith($$dir + '\resources\', 'OrdinalIgnoreCase') } \
        else { $$_.Name -eq $$exe -and $$_.SessionId -eq $$session } } } \
      if ($$env:NOVARIS_SETUP_MODE -eq 'find') { exit [int](@(Find-App).Count -gt 0) } \
      foreach ($$try in 1..20) { \
        $$found = @(Find-App); if ($$found.Count -eq 0) { exit 0 } \
        $$found | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; \
        Start-Sleep -Milliseconds 500 } \
      exit 1 \
    } catch { exit 9 }"`
  Pop $R0

  # PowerShell is blocked or broken: go by name, for the current user
  ${If} $R0 != 0
  ${AndIf} $R0 != 1
    !if "${MODE}" == "stop"
      # Not with /t: taskkill never returns when it is combined with a user filter
      nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
      Pop $R0
      Sleep 2000
    !endif
    nsExec::Exec `"$SYSDIR\cmd.exe" /c tasklist /fi "USERNAME eq %USERNAME%" /fi "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /fo csv | "$SYSDIR\find.exe" "${APP_EXECUTABLE_FILENAME}"`
    Pop $R0
    ${If} $R0 == 0
      StrCpy $R0 1
    ${Else}
      StrCpy $R0 0
    ${EndIf}
  ${EndIf}
!macroend

# Used by both the installer and the uninstaller
!macro customCheckAppRunning
  !insertmacro novarisAppProcesses find
  ${If} $R0 == 1
    ${IfNot} ${isUpdated}
      # A silent install answers OK
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK novarisCloseApp
      Quit
    ${EndIf}

    novarisCloseApp:
    DetailPrint `Closing running "${PRODUCT_NAME}"...`
    !insertmacro novarisAppProcesses stop
    ${If} $R0 != 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY novarisCloseApp
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
!macroend
