@echo off
setlocal
mkdir bin 2>nul

set "VCVARS_DIR=C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build"
if not exist "%VCVARS_DIR%\vcvars64.bat" (
    echo Visual Studio MSVC vcvars64.bat not found at "%VCVARS_DIR%"
    exit /b 1
)

echo Building 64-bit vcam-bridge.exe...
cmd /c "call "%VCVARS_DIR%\vcvars64.bat" >nul && cl /nologo /O2 /MT /EHsc /std:c++17 /DNOMINMAX /D_CRT_SECURE_NO_WARNINGS /I..\common vcam_bridge.cpp /Fe:bin\vcam-bridge.exe /link user32.lib ole32.lib advapi32.lib mfplat.lib mfuuid.lib"
if %ERRORLEVEL% NEQ 0 exit /b %ERRORLEVEL%

del /q *.obj 2>nul
echo Built bin\vcam-bridge.exe successfully.
