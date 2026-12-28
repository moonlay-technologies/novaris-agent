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
