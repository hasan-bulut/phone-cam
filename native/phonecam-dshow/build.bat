@echo off
mkdir bin 2>nul
g++ -O3 -std=c++17 -shared -Wall -Wextra -I..\common -static -static-libgcc -static-libstdc++ ^
    phonecam_dshow.cpp phonecam_dshow.def ^
    -lole32 -loleaut32 -luuid -lstrmiids -lwinmm ^
    -o bin\PhoneCamDevices64.dll
if %ERRORLEVEL% NEQ 0 exit /b %ERRORLEVEL%
echo Built bin\PhoneCamDevices64.dll successfully.
