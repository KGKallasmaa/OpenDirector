!ifndef BUILD_UNINSTALLER

!addincludedir "${__FILEDIR__}"

!include "getProcessInfo.nsh"
Var /GLOBAL pid
Var /GLOBAL odIsOverwrite
Var /GLOBAL odProgressHwnd
Var /GLOBAL odProgressLast
Var /GLOBAL odProgressMarquee
Var /GLOBAL odExtractCallback
Var /GLOBAL odExtractStart
Var /GLOBAL odExtractEnd

!macro customCheckAppRunning
  !include "extract-stage.nsh"
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

!macro odLangStringNonChinese NAME TEXT
  LangString ${NAME} 1033 "${TEXT}"
  LangString ${NAME} 1031 "${TEXT}"
  LangString ${NAME} 1036 "${TEXT}"
  LangString ${NAME} 3082 "${TEXT}"
  LangString ${NAME} 1041 "${TEXT}"
  LangString ${NAME} 1042 "${TEXT}"
  LangString ${NAME} 1040 "${TEXT}"
  LangString ${NAME} 1043 "${TEXT}"
  LangString ${NAME} 1030 "${TEXT}"
  LangString ${NAME} 1053 "${TEXT}"
  LangString ${NAME} 1044 "${TEXT}"
  LangString ${NAME} 1035 "${TEXT}"
  LangString ${NAME} 1049 "${TEXT}"
  LangString ${NAME} 2070 "${TEXT}"
  LangString ${NAME} 1046 "${TEXT}"
  LangString ${NAME} 1045 "${TEXT}"
  LangString ${NAME} 1058 "${TEXT}"
  LangString ${NAME} 1029 "${TEXT}"
  LangString ${NAME} 1051 "${TEXT}"
  LangString ${NAME} 1038 "${TEXT}"
  LangString ${NAME} 1025 "${TEXT}"
  LangString ${NAME} 1055 "${TEXT}"
  LangString ${NAME} 1054 "${TEXT}"
  LangString ${NAME} 1066 "${TEXT}"
!macroend

!insertmacro odLangStringNonChinese odStagePreparing "Preparing to install..."
LangString odStagePreparing 2052 "正在准备安装…"
LangString odStagePreparing 1028 "正在準備安裝…"

!insertmacro odLangStringNonChinese odStageOverwrite "Checking and removing the old version..."
LangString odStageOverwrite 2052 "正在检查并移除旧版本…"
LangString odStageOverwrite 1028 "正在檢查並移除舊版本…"

!insertmacro odLangStringNonChinese odStageExtract "Extracting application files..."
LangString odStageExtract 2052 "正在解压程序文件…"
LangString odStageExtract 1028 "正在解壓縮程式檔案…"

!insertmacro odLangStringNonChinese odStageCopy "Copying application files..."
LangString odStageCopy 2052 "正在复制程序文件…"
LangString odStageCopy 1028 "正在複製程式檔案…"

!insertmacro odLangStringNonChinese odStageRetryPrefix "Files are in use; retrying copy (attempt "
LangString odStageRetryPrefix 2052 "文件被占用，正在重试复制（第 "
LangString odStageRetryPrefix 1028 "檔案被佔用，正在重試複製（第 "

!insertmacro odLangStringNonChinese odStageRetrySuffix "/5)..."
LangString odStageRetrySuffix 2052 "/5 次）…"
LangString odStageRetrySuffix 1028 "/5 次）…"

!insertmacro odLangStringNonChinese odStageRetryLimit "Could not copy files; waiting for confirmation..."
LangString odStageRetryLimit 2052 "无法复制程序文件，等待确认…"
LangString odStageRetryLimit 1028 "無法複製程式檔案，等待確認…"

!insertmacro odLangStringNonChinese odStageOverwriteFiles "Overwriting application files..."
LangString odStageOverwriteFiles 2052 "正在直接覆盖程序文件…"
LangString odStageOverwriteFiles 1028 "正在直接覆寫程式檔案…"

!insertmacro odLangStringNonChinese odStageFinalize "Creating shortcuts and finishing setup..."
LangString odStageFinalize 2052 "正在创建快捷方式并完成安装…"
LangString odStageFinalize 1028 "正在建立捷徑並完成安裝…"

!insertmacro odLangStringNonChinese odStageComplete "Installation complete"
LangString odStageComplete 2052 "安装完成"
LangString odStageComplete 1028 "安裝完成"

!macro odProgressUseMarquee
  Push $0
  Push $1
  ${If} $odProgressHwnd <> 0
  ${AndIf} $odProgressMarquee <> 1
    System::Call 'user32::GetWindowLongW(p $odProgressHwnd, i -16) i.r0'
    IntOp $1 $0 | 8
    System::Call 'user32::SetWindowLongW(p $odProgressHwnd, i -16, i $1) i.r0'
    SendMessage $odProgressHwnd 0x40A 1 50
    StrCpy $odProgressMarquee "1"
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro odProgressUseDeterminate
  Push $0
  Push $1
  ${If} $odProgressHwnd <> 0
  ${AndIf} $odProgressMarquee = 1
    SendMessage $odProgressHwnd 0x40A 0 0
    System::Call 'user32::GetWindowLongW(p $odProgressHwnd, i -16) i.r0'
    IntOp $1 $0 & -9
    System::Call 'user32::SetWindowLongW(p $odProgressHwnd, i -16, i $1) i.r0'
    StrCpy $odProgressMarquee "0"
    SendMessage $odProgressHwnd 0x402 $odProgressLast 0
    System::Call 'user32::InvalidateRect(p $odProgressHwnd, p 0, i 1) i.r0'
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro odProgressAdvance VALUE
  Push $0
  ${If} $odProgressHwnd <> 0
  ${AndIf} $odProgressMarquee = 0
  ${AndIf} $odProgressLast < ${VALUE}
    StrCpy $odProgressLast "${VALUE}"
    SendMessage $odProgressHwnd 0x402 $odProgressLast 0
  ${EndIf}
  Pop $0
!macroend

!macro odProgressBeginExtraction START END
  Push $0
  ${If} $odProgressLast > ${START}
    StrCpy $odExtractStart $odProgressLast
  ${Else}
    StrCpy $odExtractStart "${START}"
  ${EndIf}
  ${If} $odExtractStart > ${END}
    StrCpy $odExtractEnd $odExtractStart
  ${Else}
    StrCpy $odExtractEnd "${END}"
  ${EndIf}
  ${If} $odProgressHwnd <> 0
    !insertmacro odProgressUseDeterminate
    !insertmacro odProgressAdvance $odExtractStart
  ${EndIf}
  Pop $0
!macroend

!macro odProgressFinishExtraction END
  !insertmacro odProgressAdvance ${END}
!macroend

Function odProgressExtractCallback
  Pop $R8
  Pop $R9
  StrCmp $odProgressHwnd "" odExtractCallbackReturn
  StrCmp $odProgressHwnd "0" odExtractCallbackReturn
  StrCmp $R9 "" odExtractCallbackReturn
  StrCmp $R9 "0" odExtractCallbackReturn
  Push $0
  Push $1
  Push $2
  IntOp $0 $R9 / 1000
  IntOp $0 $0 + 1
  IntOp $1 $R8 / $0
  IntCmp $1 1000 odExtractClampDone odExtractClampDone odExtractClamp
odExtractClamp:
  StrCpy $1 1000
odExtractClampDone:
  IntOp $2 $odExtractEnd - $odExtractStart
  IntOp $2 $2 * $1
  IntOp $2 $2 / 1000
  IntOp $2 $2 + $odExtractStart
  IntCmp $2 $odProgressLast odExtractSkip odExtractSkip odExtractUpdate
odExtractUpdate:
  StrCpy $odProgressLast $2
  SendMessage $odProgressHwnd 0x402 $odProgressLast 0
odExtractSkip:
  Pop $2
  Pop $1
  Pop $0
odExtractCallbackReturn:
FunctionEnd

!macro odSetStage STAGE
  Push $0
  Push $1
  ${IfNot} ${Silent}
    FindWindow $0 "#32770" "" $HWNDPARENT
    ${If} $0 != 0
      GetDlgItem $1 $0 1006
      ${If} $1 != 0
        SendMessage $1 ${WM_SETTEXT} 0 "STR:$(${STAGE})"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro odSetRetryStage
  Push $0
  Push $1
  Push $2
  Push $3
  ${IfNot} ${Silent}
    FindWindow $0 "#32770" "" $HWNDPARENT
    ${If} $0 != 0
      GetDlgItem $1 $0 1006
      ${If} $1 != 0
        IntOp $2 $R1 + 1
        SendMessage $1 ${WM_SETTEXT} 0 "STR:$(odStageRetryPrefix)$2$(odStageRetrySuffix)"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  IntOp $3 $R1 * 100
  IntOp $3 $3 + 7500
  !insertmacro odProgressAdvance $3
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro odCheckUninstallResult
  IfErrors 0 +3
  DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
  Return

  ${if} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${endif}
!macroend

!macro customPageAfterChangeDir
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW odInstFilesShow

  Function odInstFilesShow
    Push $0
    Push $1
    StrCpy $odProgressHwnd "0"
    StrCpy $odProgressLast "0"
    StrCpy $odProgressMarquee "0"
    StrCpy $odExtractStart "0"
    StrCpy $odExtractEnd "0"
    ${IfNot} ${Silent}
      FindWindow $0 "#32770" "" $HWNDPARENT
      ${If} $0 != 0
        GetDlgItem $1 $0 1004
        ${If} $1 != 0
          System::Call 'user32::SetWindowLongW(p $1, i -12, i 2004) i.r0'
          SendMessage $1 0x406 0 10000
          SendMessage $1 0x402 0 0
          StrCpy $odProgressHwnd $1
        ${EndIf}
      ${EndIf}

      ${If} ${isUpdated}
        StrCpy $odIsOverwrite "1"
      ${Else}
        ReadRegStr $1 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
        ${If} $1 != ""
          StrCpy $odIsOverwrite "1"
        ${ElseIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          StrCpy $odIsOverwrite "1"
        ${Else}
          StrCpy $odIsOverwrite "0"
        ${EndIf}
      ${EndIf}

      !insertmacro odProgressUseMarquee
      ${If} $odIsOverwrite == "1"
        !insertmacro odSetStage odStageOverwrite
      ${Else}
        !insertmacro odSetStage odStagePreparing
      ${EndIf}
    ${EndIf}
    Pop $1
    Pop $0
  FunctionEnd
!macroend

!macro customUnInstallCheck
  !insertmacro odCheckUninstallResult
  ${If} $installMode != "all"
    !insertmacro odSetStage odStageExtract
  ${EndIf}
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro odCheckUninstallResult
  !insertmacro odSetStage odStageExtract
!macroend

!macro customFiles_x64
  !insertmacro odSetStage odStageFinalize
  !insertmacro odProgressAdvance 9500
!macroend

!macro customFiles_arm64
  !insertmacro odSetStage odStageFinalize
  !insertmacro odProgressAdvance 9500
!macroend

!macro customFiles_ia32
  !insertmacro odSetStage odStageFinalize
  !insertmacro odProgressAdvance 9500
!macroend

!macro customInstall
  !insertmacro odProgressAdvance 10000
  !insertmacro odSetStage odStageComplete
!macroend

!endif
