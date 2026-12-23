'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required for HR bulk-import integration tests.');
}
process.env.DATABASE_URL = databaseUrl;

delete require.cache[require.resolve('../dist/config/db')];
delete require.cache[require.resolve('../dist/controllers/posHrController')];

const { pool } = require('../dist/config/db');
const { bulkCreateEmployees } = require('../dist/controllers/posHrController');

const companyId = '11111111-1111-1111-1111-111111111111';
const branchId = '22222222-2222-2222-2222-222222222201';
const userId = '44444444-4444-4444-4444-444444444401';
const batchSuffix = Math.random().toString(16).slice(2, 10);

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  };
}

test.after(async () => {
  await pool.end();
});

test('HR PostgreSQL Integration: imports 1000 employees and persists them in one tenant transaction', async () => {
  const employees = Array.from({ length: 1000 }, (_, index) => ({
    empCode: `E2E-${batchSuffix}-${String(index + 1).padStart(4, '0')}`,
    fullName: `موظف اختبار ${index + 1}`,
    jobTitle: index % 2 === 0 ? 'مهندس' : 'محاسب',
    department: index % 3 === 0 ? 'التشغيل' : 'الإدارة',
    baseSalary: 8000 + index,
    allowances: 500,
    socialInsuranceDeduction: 400,
    branchId
  }));

  const req = {
    user: {
      userId,
      companyId,
      branchId,
      roleCode: 'HR_MANAGER',
      fullName: 'مدير اختبار الاستيراد'
    },
    body: { employees }
  };
  const res = response();

  await bulkCreateEmployees(req, res);

  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.equal(res.body.count, 1000);
  assert.equal(res.body.employees.length, 1000);

  const persisted = await pool.query(
    `SELECT COUNT(*)::int AS count,
            COUNT(*) FILTER (WHERE branch_id = $2)::int AS branch_count
       FROM employees
      WHERE company_id = $1
        AND emp_code LIKE $3`,
    [companyId, branchId, `E2E-${batchSuffix}-%`]
  );
  assert.equal(persisted.rows[0].count, 1000);
  assert.equal(persisted.rows[0].branch_count, 1000);
});
