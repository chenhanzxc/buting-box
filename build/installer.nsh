; 用户选择「E:\不停、的百宝箱」这类父目录时，先把安装目标定到其下的「不停、百宝箱」，
; 这样用户放在父目录里的文档不会被安装器卸载/覆盖。已经带客户端目录名时不重复追加。
!ifndef BUILD_UNINSTALLER
  Var /GLOBAL BB_INITIAL_TARGET
!endif
!macro customInit
  !ifndef BUILD_UNINSTALLER
    ; 安装目标始终是用户所选目录下的「不停、百宝箱」子目录。
    ; 只有当目录里已经有客户端 exe（升级安装）时才认为用户已经选好了子目录，
    ; 不靠目录名字符串判断——D:\不停、百宝箱 可能是父目录，也可能是子目录。
    StrCpy $6 "$INSTDIR"
    bb_init_trim:
      StrLen $0 "$6"
      ${If} $0 > 0
        IntOp $0 $0 - 1
        StrCpy $1 "$6" 1 $0
        ${If} $1 == "\"
          StrCpy $6 "$6" $0
          Goto bb_init_trim
        ${EndIf}
      ${EndIf}
    IfFileExists "$6\${APP_EXECUTABLE_FILENAME}" 0 bb_init_append
      Goto bb_init_done
    bb_init_append:
      StrCpy $6 "$6\不停、百宝箱"
    bb_init_done:
    StrCpy $INSTDIR "$6"
    ; 记住 customInit 已经处理过的目标；customInstall 里若目录被用户改过则再追加一次
    StrCpy $BB_INITIAL_TARGET "$INSTDIR"
  !endif
!macroend

!macro customInstall
  !ifndef BUILD_UNINSTALLER
    ; electron-builder 的 instFilesPre 可能已追加 ${APP_FILENAME}（buting-box）。
    ; 这里统一归一化到「用户所选父目录\不停、百宝箱」，只清理真正的程序子目录，
    ; 绝不把父目录当成旧程序目录删除，父目录里的文档/登录态一律不碰。
    StrCpy $6 "$INSTDIR"
    bb_install_trim:
      StrLen $0 "$6"
      ${If} $0 > 0
        IntOp $0 $0 - 1
        StrCpy $1 "$6" 1 $0
        ${If} $1 == "\"
          StrCpy $6 "$6" $0
          Goto bb_install_trim
        ${EndIf}
      ${EndIf}
    StrCpy $7 "$6" ; 剥壳前的目录，用来判断是否已经是目标目录

    ; 剥掉末尾的 buting-box
    StrLen $0 "$6"
    StrLen $1 "${APP_FILENAME}"
    ${If} $0 > $1
      IntOp $2 $0 - $1
      IntOp $3 $2 - 1
      StrCpy $4 "$6" 1 $3
      StrCpy $5 "$6" $1 $2
      ${If} $5 == "${APP_FILENAME}"
        ${AndIf} $4 == "\"
          StrCpy $6 "$6" $3
      ${EndIf}
    ${EndIf}

    ; 若 customInit 已经处理过这个目录就不重复追加；用户改过目录则追加子目录
    StrCmp $6 $BB_INITIAL_TARGET bb_keep_target bb_append_child
    bb_append_child:
      StrCpy $6 "$6\不停、百宝箱"
    bb_keep_target:
    StrCmp $7 $6 updateLinks needRename

    needRename:
    ; 目标已存在时，只允许清理带客户端 exe 或卸载器的旧程序目录；
    ; 空目录直接移除；其他非空目录一律中止，避免误删用户文件。
    IfFileExists "$6\*.*" 0 targetEmptyOrMissing
      IfFileExists "$6\${APP_EXECUTABLE_FILENAME}" 0 targetCheckUninstaller
      Goto targetIsOldProgram
    targetCheckUninstaller:
      IfFileExists "$6\${UNINSTALL_FILENAME}" 0 targetUnknown
    targetIsOldProgram:
      ClearErrors
      RMDir /r "$6"
      ${If} ${Errors}
        MessageBox MB_ICONEXCLAMATION|MB_OK "无法清理旧程序目录：$\r$\n$6$\r$\n$\r$\n请先关闭百宝箱客户端后重新安装。"
        Abort
      ${EndIf}
      Goto doRenameTry
    targetEmptyOrMissing:
      ClearErrors
      RMDir "$6"
      ClearErrors
      Goto doRenameTry
    targetUnknown:
      MessageBox MB_ICONEXCLAMATION|MB_OK "目标目录已存在且不是百宝箱程序目录：$\r$\n$6$\r$\n$\r$\n为避免误删文件，安装已停止。请换一个安装目录。"
      Abort

    doRenameTry:
      ClearErrors
      Rename "$7" "$6"
      ${If} ${Errors}
        MessageBox MB_ICONEXCLAMATION|MB_OK "无法把安装目录重命名为：$\r$\n$6$\r$\n$\r$\n请先关闭百宝箱客户端后重新安装。"
        Abort
      ${EndIf}

    updateLinks:
    StrCpy $INSTDIR "$6"
    StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ; 旧版 exe 名里带「的」，升级后清掉，避免同一个目录留两个可执行程序
    Delete "$INSTDIR\不停的百宝箱.exe"

    ${if} $installMode == "all"
      StrCpy $8 "/allusers"
    ${else}
      StrCpy $8 "/currentuser"
    ${endIf}

    WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString '"$INSTDIR\${UNINSTALL_FILENAME}" $8'
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" QuietUninstallString '"$INSTDIR\${UNINSTALL_FILENAME}" $8 /S'
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayIcon "$appExe,0"

    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
    !endif
    !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
      ${ifNot} ${isNoDesktopShortcut}
        CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
        ClearErrors
      ${endIf}
    !endif

    StrCpy $launchLink "$appExe"
  !endif
!macroend
