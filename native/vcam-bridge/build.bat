@echo off
setlocal
mkdir bin 2>nul

set "VCVARS_DIR="
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" (
    for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do (
        if exist "%%i\VC\Auxiliary\Build\vcvars64.bat" set "VCVARS_DIR=%%i\VC\Auxiliary\Build"
    )
)
if not defined VCVARS_DIR if exist "C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars64.bat" (
    set "VCVARS_DIR=C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build"
)
if not defined VCVARS_DIR if exist "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" (
    set "VCVARS_DIR=C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build"
)
if not exist "%VCVARS_DIR%\vcvars64.bat" (
    echo Visual Studio MSVC vcvars64.bat not found. Install Visual Studio C++ Build Tools.
    exit /b 1
)

echo Building 64-bit vcam-bridge.exe...
cmd /c "call "%VCVARS_DIR%\vcvars64.bat" >nul && cl /nologo /O2 /MT /EHsc /std:c++17 /DNOMINMAX /D_CRT_SECURE_NO_WARNINGS /I..\common vcam_bridge.cpp /Fe:bin\vcam-bridge.exe /link user32.lib ole32.lib advapi32.lib mfplat.lib mfuuid.lib"
if %ERRORLEVEL% NEQ 0 exit /b %ERRORLEVEL%

del /q *.obj 2>nul
echo Built bin\vcam-bridge.exe successfully.
