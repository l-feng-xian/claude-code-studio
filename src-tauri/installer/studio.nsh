; Extend Tauri's stock Modern UI pages without replacing its upgrade logic.
SetFont /LANG=1033 "Segoe UI" 9
SetFont /LANG=2052 "Microsoft YaHei UI" 9
!define MUI_HEADERIMAGE_RIGHT
!define MUI_TEXTCOLOR "242634"
!define MUI_WELCOMEPAGE_TITLE "$(StudioWelcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$(StudioWelcomeText)"
!define MUI_PAGE_CUSTOMFUNCTION_SHOW StudioWelcomeShow

; Tauri defines PRODUCTNAME and VERSION after including this file.
!macro NSIS_HOOK_PREFINISHPAGE
  BrandingText "${PRODUCTNAME}   ·   v${VERSION}"
  !define MUI_FINISHPAGE_TITLE "$(StudioFinishTitle)"
  !define MUI_FINISHPAGE_TEXT "$(StudioFinishText)"
  !define MUI_FINISHPAGE_TEXT_LARGE

  LangString StudioWelcomeTitle 1033 "Welcome to$\r$\n${PRODUCTNAME}"
  LangString StudioWelcomeTitle 2052 "欢迎安装$\r$\n${PRODUCTNAME}"
  LangString StudioWelcomeText 1033 "Use Claude Code and Codex in one desktop app. Switch assistants, manage conversations and review changes across projects."
  LangString StudioWelcomeText 2052 "在同一工作台中使用 Claude Code 和 Codex。$\r$\n按会话切换助手，管理项目，预览文件并查看代码改动。"
  LangString StudioBeforeTitle 1033 "Before you start"
  LangString StudioBeforeTitle 2052 "安装前准备"
  LangString StudioBeforeText 1033 "Save your work and close any running copies of Studio. Choose Next to continue."
  LangString StudioBeforeText 2052 "请先保存工作并关闭正在运行的 Studio。$\r$\n点击「下一步」继续安装。"
  LangString StudioFinishTitle 1033 "${PRODUCTNAME}$\r$\nis ready"
  LangString StudioFinishTitle 2052 "${PRODUCTNAME}$\r$\n安装完成"
  LangString StudioFinishText 1033 "Open Studio and check your CLI setup in Settings. Choose Claude Code or Codex for each conversation."
  LangString StudioFinishText 2052 "打开 Studio 后，可在「应用设置」中检查运行环境，再为每个会话选择 Claude Code 或 Codex。"

  ; Use Modern UI dialog units to match its sidebar and scale with system DPI.
  Function StudioWelcomeShow
    Push $0
    ShowWindow $mui.WelcomePage.Text ${SW_HIDE}
    ${NSD_CreateLabel} 120u 43u 195u 14u "v${VERSION}    /    Windows ${ARCH}"
    Pop $0
    SetCtlColors $0 "AD4A2B" "${MUI_BGCOLOR}"
    ${NSD_CreateLabel} 120u 65u 195u 52u "$(StudioWelcomeText)"
    Pop $0
    SetCtlColors $0 "434654" "${MUI_BGCOLOR}"
    ${NSD_CreateLabel} 120u 117u 195u 14u "$(StudioBeforeTitle)"
    Pop $0
    SendMessage $0 ${WM_SETFONT} $mui.Header.Text.Font 0
    SetCtlColors $0 "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
    ${NSD_CreateLabel} 120u 135u 195u 43u "$(StudioBeforeText)"
    Pop $0
    SetCtlColors $0 "434654" "${MUI_BGCOLOR}"
    Pop $0
  FunctionEnd
!macroend
