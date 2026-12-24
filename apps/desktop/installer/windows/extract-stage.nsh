!ifndef BUILD_UNINSTALLER

!macroundef extractUsing7za

!macro extractUsing7za FILE
  Push $OUTDIR
  CreateDirectory "$PLUGINSDIR\7z-out"
  ClearErrors
  SetOutPath "$PLUGINSDIR\7z-out"
  !insertmacro odSetStage odStageExtract
  !insertmacro odProgressBeginExtraction 1000 7500
  GetFunctionAddress $odExtractCallback odProgressExtractCallback
  Nsis7z::ExtractWithCallback "${FILE}" $odExtractCallback
  !insertmacro odProgressFinishExtraction 7500
  Pop $R0
  SetOutPath $R0
  !insertmacro odSetStage odStageCopy
  StrCpy $R1 0

  LoopExtract7za:
    IntOp $R1 $R1 + 1
    CopyFiles /SILENT "$PLUGINSDIR\7z-out\*" $OUTDIR
    IfErrors 0 DoneExtract7za

    DetailPrint `Can't modify "${PRODUCT_NAME}"'s files.`
    ${if} $R1 < 5
      !insertmacro odSetRetryStage
      Goto RetryExtract7za
    ${else}
      !insertmacro odSetStage odStageRetryLimit
      !insertmacro odProgressAdvance 8000
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDRETRY IDCANCEL AbortExtract7za
    ${endIf}

    !insertmacro odSetStage odStageOverwriteFiles
    !insertmacro odProgressBeginExtraction 8100 9300
    RMDir /r "$PLUGINSDIR\7z-out"
    Nsis7z::ExtractWithCallback "${FILE}" $odExtractCallback
    !insertmacro odProgressFinishExtraction 9300
    Goto DoneExtract7za

  AbortExtract7za:
    Quit

  RetryExtract7za:
    Sleep 1000
    Goto LoopExtract7za

  DoneExtract7za:
!macroend

!endif
