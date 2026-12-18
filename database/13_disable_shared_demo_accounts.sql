-- Revoke the publicly documented demo credentials from databases initialized by older releases.
UPDATE users
   SET is_active = FALSE,
       password_hash = 'DISABLED_SHARED_DEMO_ACCOUNT_REQUIRES_ADMIN_BOOTSTRAP'
 WHERE email IN (
   'admin@nuzum-erp.com',
   'accountant@nuzum-erp.com',
   'inventory@nuzum-erp.com',
   'auditor@nuzum-erp.com'
 );
