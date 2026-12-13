@echo off
mkdir bin 2>nul
g++ -O3 -std=c++17 -Wall -Wextra -I..\common -static -static-libgcc -static-libstdc++ vcam_bridge.cpp -o bin\vcam-bridge.exe
if %ERRORLEVEL% NEQ 0 exit /b %ERRORLEVEL%
echo Built bin\vcam-bridge.exe successfully.
