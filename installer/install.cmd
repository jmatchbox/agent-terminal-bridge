@echo off
setlocal

powershell.exe -NoProfile -ExecutionPolicy Bypass -File %~dp0install.ps1 %*
set INSTALL_EXIT=%ERRORLEVEL%

echo.
if not %INSTALL_EXIT%==0 (
  echo Installation failed. Review the error above.
) else (
  echo Installation completed successfully.
)

pause
exit /b %INSTALL_EXIT%
