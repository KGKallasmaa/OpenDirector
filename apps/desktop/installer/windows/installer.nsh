!ifndef BUILD_UNINSTALLER

!define OD_INCLUDE_DIR "${__FILEDIR__}"

!include "getProcessInfo.nsh"
Var /GLOBAL pid
Var /GLOBAL odIsOverwrite

!macro customCheckAppRunning
  !include "${OD_INCLUDE_DIR}/extract-stage.nsh"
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
    ${IfNot} ${Silent}
      FindWindow $0 "#32770" "" $HWNDPARENT
      ${If} $0 != 0
        GetDlgItem $1 $0 1004
        ${If} $1 != 0
          ShowWindow $1 ${SW_HIDE}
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
!macroend

!macro customFiles_arm64
  !insertmacro odSetStage odStageFinalize
!macroend

!macro customFiles_ia32
  !insertmacro odSetStage odStageFinalize
!macroend

!endif
