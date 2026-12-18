@echo off
REM ==============================================================================
REM Nuzum Cloud ERP - Schedule Nightly Automated Backup in Windows Task Scheduler
REM تسجيل مهمة النسخ الاحتياطي التلقائي الساعة 02:00 فجراً يومياً في نظام ويندوز
REM ==============================================================================

echo [Nuzum Backup Setup] Configuring Nightly Multi-Tenant Backup Task...

set TASK_NAME=NuzumCloudERP_NightlyBackup
set SCRIPT_DIR=%~dp0
set NODE_EXE=node.exe

schtasks /create /tn "%TASK_NAME%" /tr "\"%SCRIPT_DIR%run_backup_silent.bat\"" /sc daily /st 02:00 /f /rl HIGHEST

if %ERRORLEVEL% equ 0 (
    echo.
    echo [SUCCESS] Task "%TASK_NAME%" registered successfully in Windows Task Scheduler!
    echo It will execute every night at 02:00 AM.
) else (
    echo.
    echo [ERROR] Failed to register task. Please run this batch script as Administrator.
)
pause

