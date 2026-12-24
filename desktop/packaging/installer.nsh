; PhoneCam NSIS Uninstaller Driver & System Cleanup Hook
; Ensures PhoneCam Camera (Windows 11 MF FrameServer + 64/32-bit DirectShow)
; and firewall rules are cleanly unregistered when the user uninstalls PhoneCam.

!macro customUnInstall
  ; Unregister Windows 11 Media Foundation Virtual Camera if installed
  IfFileExists "$PROGRAMFILES64\PhoneCam\vcam-bridge.exe" 0 +2
    nsExec::ExecToLog '"$PROGRAMFILES64\PhoneCam\vcam-bridge.exe" --unregister-mf-vcam'

  ; Unregister 64-bit DirectShow + MF COM server
  IfFileExists "$PROGRAMFILES64\PhoneCam\PhoneCamDevices64.dll" 0 +2
    nsExec::ExecToLog '"$WINDIR\System32\regsvr32.exe" /u /s "$PROGRAMFILES64\PhoneCam\PhoneCamDevices64.dll"'

  ; Unregister 32-bit WOW64 DirectShow COM server
  IfFileExists "$PROGRAMFILES64\PhoneCam\PhoneCamDevices32.dll" 0 +2
    nsExec::ExecToLog '"$WINDIR\SysWOW64\regsvr32.exe" /u /s "$PROGRAMFILES64\PhoneCam\PhoneCamDevices32.dll"'

  ; Remove PhoneCam QR Pairing Windows Firewall rule
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="PhoneCam QR Pairing"'

  ; Remove installed driver and shared-memory runtime directories
  RMDir /r "$PROGRAMFILES64\PhoneCam"
  RMDir /r "$COMMONPROGRAMDATA\PhoneCam"
!macroend
