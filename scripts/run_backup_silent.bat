@echo off
REM Silent runner for Nightly Backup
cd /d "%~dp0\.."
node scripts/cron_nightly_backup.js >> backups/cron_backup.log 2>&1

