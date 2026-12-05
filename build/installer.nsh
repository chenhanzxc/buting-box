!macro customInstall
  !ifndef BUILD_UNINSTALLER
    ; electron-builder 默认会在用户选择的路径下追加 ${APP_FILENAME}（本机为 buting-box）。
    ; 这里把它改成「不停、百宝箱」，并同步注册表、快捷方式和启动目标。
    StrLen $0 "$INSTDIR"
    StrLen $1 "${APP_FILENAME}"
    ${If} $0 > $1
      IntOp $2 $0 - $1
      StrCpy $3 "$INSTDIR" $1 $2
      StrCmp $3 "${APP_FILENAME}" 0 desiredCheck
      StrCpy $6 "$INSTDIR" $2
      StrCpy $6 "$6不停、百宝箱"
      Goto doRename
    ${EndIf}

    desiredCheck:
    ${StrContains} $7 "百宝箱" "$INSTDIR"
    ${IfNot} $7 == ""
      Goto done
    ${EndIf}
    StrCpy $6 "$INSTDIR\不停、百宝箱"

    doRename:
    StrCmp $INSTDIR $6 done
    ClearErrors
    Rename "$INSTDIR" "$6"
    ${If} ${Errors}
      MessageBox MB_ICONEXCLAMATION|MB_OK "无法把安装目录重命名为：$\r$\n$6$\r$\n$\r$\n仍使用原目录安装。"
      Goto done
    ${EndIf}

    StrCpy $INSTDIR "$6"
    StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"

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

    done:
  !endif
!macroend
