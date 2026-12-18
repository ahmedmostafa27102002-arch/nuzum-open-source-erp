/**
 * ==============================================================================
 * Nuzum Cloud ERP - Automated Nightly Multi-Tenant Backup Cron Runner
 * تشغيل مجدول النسخ الاحتياطي اليومي لجميع المستأجرين الساعة 02:00 فجراً
 * ==============================================================================
 */

const { backupAllTenants } = require('./backup_restore_manager');

async function runNightlyBackupJob() {
  const start = Date.now();
  console.log(`[Nightly Cron] Job started at ${new Date().toISOString()}`);

  try {
    const results = await backupAllTenants(30);
    const duration = ((Date.now() - start) / 1000).toFixed(2);
    const successCount = results.filter(r => r.success).length;
    const failCount = results.filter(r => !r.success).length;

    console.log(`[Nightly Cron] Job finished in ${duration}s.`);
    console.log(`[Nightly Cron] Summary: ${successCount} successful, ${failCount} failed.`);

    if (failCount > 0) {
      console.error(`[Nightly Cron Alert] Some tenants failed to backup!`);
      process.exitCode = 1;
    } else {
      console.log(`[Nightly Cron] All tenants securely backed up and verified!`);
    }
  } catch (err) {
    console.error(`[Nightly Cron Fatal Error]:`, err);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  runNightlyBackupJob();
}

module.exports = { runNightlyBackupJob };

