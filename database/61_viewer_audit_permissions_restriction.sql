-- Migration 61: Restrict VIEWER role access to security and compliance audit logs
UPDATE role_permissions 
SET can_view = false,
    can_create = false,
    can_edit = false,
    can_delete = false,
    can_post = false,
    can_approve = false
WHERE role_id IN (SELECT id FROM roles WHERE code = 'VIEWER')
  AND module_key IN ('audit', 'security');
