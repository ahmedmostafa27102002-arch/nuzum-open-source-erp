import { Request, Response } from 'express';
import crypto from 'crypto';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { JournalLineInput, recordAndPostJournalEntry, round2 } from '../services/ledgerService';

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * 1. استيراد وتسجيل حركات البصمة الحيوية (ZKTeco Biometric Punches Import)
 */
export const importBiometricPunches = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const { punches = [], deviceSn = 'ZKTECO-UFACE-01' } = req.body || {};

  if (!Array.isArray(punches) || punches.length === 0) {
    return res.status(400).json({ error: 'يجب تزويد قائمة تحتوي على حركة بصمة واحدة على الأقل.' });
  }

  const targetBranchId = resolveBranchScope(user);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      let importedCount = 0;
      let skippedCount = 0;

      for (const p of punches) {
        const empId = p.employeeId;
        const punchTime = p.punchTime;
        const punchType = p.punchType || 'CHECK_IN';
        const mode = p.verificationMode || 'FINGERPRINT';

        if (!isValidUuid(empId) || !punchTime) {
          skippedCount++;
          continue;
        }

        const dateObj = new Date(punchTime);
        if (isNaN(dateObj.getTime())) {
          skippedCount++;
          continue;
        }

        const isoTime = dateObj.toISOString();
        // مفتاح عدم التكرار للبصمة
        const idempotencyHash = crypto
          .createHash('sha256')
          .update(`${companyId}:${empId}:${isoTime}:${punchType}`)
          .digest('hex');

        const insertRes = await client.query(
          `INSERT INTO hr_biometric_punches 
            (company_id, branch_id, employee_id, device_sn, punch_time, punch_type, verification_mode, idempotency_hash, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
           ON CONFLICT (company_id, idempotency_hash) DO NOTHING
           RETURNING id`,
          [companyId, targetBranchId, empId, deviceSn, isoTime, punchType, mode, idempotencyHash]
        );

        if (insertRes.rows.length > 0) importedCount++;
        else skippedCount++;
      }

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول شؤون الموظفين',
        roleName: user.roleCode,
        actionType: 'IMPORT_BIOMETRIC_PUNCHES',
        moduleName: 'البصمة الحيوية والحضور HR',
        entityReference: deviceSn,
        details: `استيراد ${importedCount} بصمة جديدة وتخطي ${skippedCount} مكررة أو غير صالحة من جهاز ${deviceSn}`
      });

      return { importedCount, skippedCount, totalProcessed: punches.length };
    });

    res.status(201).json({ status: 'SUCCESS', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * 2. احتساب ساعات الدوام اليومي والخصومات والإضافي (Compute Daily Attendance & Penalties)
 */
export const computeDailyAttendanceAndPenalties = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);

  const { employeeId, workDate: rawDate } = req.body || {};

  if (!isValidUuid(employeeId)) {
    return res.status(400).json({ error: 'معرف الموظف غير صالح.' });
  }

  const workDate = String(rawDate || new Date().toISOString().slice(0, 10));
  if (!isValidIsoDate(workDate)) {
    return res.status(400).json({ error: 'تاريخ العمل غير صالح؛ استخدم YYYY-MM-DD.' });
  }

  const targetBranchId = resolveBranchScope(user);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. جلب بيانات الموظف والراتب
      const empRes = await client.query(
        `SELECT id, emp_code, full_name, base_salary, allowances FROM employees WHERE id = $1 AND company_id = $2`,
        [employeeId, companyId]
      );
      if (empRes.rows.length === 0) {
        throw new Error('EMPLOYEE_NOT_FOUND: الموظف غير مسجل.');
      }
      const employee = empRes.rows[0];
      const grossSalary = round2(Number(employee.base_salary || 0) + Number(employee.allowances || 0));
      const dailyWage = round2(grossSalary / 30);
      const hourlyWage = round2(dailyWage / 8);

      // 2. جلب الوردية الافتراضية
      const shiftRes = await client.query(
        `SELECT * FROM hr_shifts WHERE company_id = $1 AND is_active = TRUE LIMIT 1`,
        [companyId]
      );
      const shift = shiftRes.rows[0] || {
        id: null,
        start_time: '09:00:00',
        end_time: '17:00:00',
        grace_period_minutes: 15,
        work_hours: 8.00
      };

      // 3. جلب بصمات هذا الموظف في هذا اليوم
      const punchesRes = await client.query(
        `SELECT * FROM hr_biometric_punches 
         WHERE company_id = $1 AND employee_id = $2 AND punch_time::date = $3
         ORDER BY punch_time ASC`,
        [companyId, employeeId, workDate]
      );

      const punches = punchesRes.rows;

      // فحص إذا كان في إجازة معتمدة
      const leaveRes = await client.query(
        `SELECT * FROM hr_leave_requests 
         WHERE company_id = $1 AND employee_id = $2 AND status = 'APPROVED'
           AND $3 BETWEEN start_date AND end_date LIMIT 1`,
        [companyId, employeeId, workDate]
      );

      let checkInTime: string | null = null;
      let checkOutTime: string | null = null;
      let actualHours = 0;
      let lateMinutes = 0;
      let earlyDepartureMinutes = 0;
      let overtimeHours = 0;
      let attendanceStatus = 'PRESENT';
      let penaltyDeduction = 0;
      let overtimeCompensation = 0;

      if (leaveRes.rows.length > 0) {
        const leave = leaveRes.rows[0];
        attendanceStatus = 'LEAVE';
        actualHours = 0;
        penaltyDeduction = leave.paid_status === 'UNPAID' ? dailyWage : 0;
      } else if (punches.length === 0) {
        attendanceStatus = 'ABSENT';
        actualHours = 0;
        penaltyDeduction = dailyWage; // خصم يوم كامل للغياب
      } else {
        const checkIns = punches.filter((p: any) => p.punch_type === 'CHECK_IN');
        const checkOuts = punches.filter((p: any) => p.punch_type === 'CHECK_OUT');

        checkInTime = checkIns.length > 0 ? checkIns[0].punch_time : punches[0].punch_time;
        checkOutTime = checkOuts.length > 0 ? checkOuts[checkOuts.length - 1].punch_time : punches[punches.length - 1].punch_time;

        if (checkInTime && checkOutTime && checkInTime !== checkOutTime) {
          const inDate = new Date(checkInTime);
          const outDate = new Date(checkOutTime);
          const diffMs = outDate.getTime() - inDate.getTime();
          actualHours = round2(Math.max(0, diffMs / (1000 * 60 * 60)));
        } else {
          actualHours = 4.0; // بصمة واحدة فقط تُحتسب نصف يوم
        }

        // احتساب دقائق التأخير بشكل مستقل عن فارق التوقيت الزمني (Timezone Agnostic)
        if (checkInTime) {
          const inDate = new Date(checkInTime);
          const isUtc = typeof checkInTime === 'string' && checkInTime.endsWith('Z');
          const inMinutes = isUtc
            ? inDate.getUTCHours() * 60 + inDate.getUTCMinutes()
            : inDate.getHours() * 60 + inDate.getMinutes();

          const shiftTimeStr = String(shift.start_time || '09:00:00').slice(0, 5);
          const [shHours, shMins] = shiftTimeStr.split(':').map(Number);
          const scheduledMinutes = (shHours || 9) * 60 + (shMins || 0);

          const diffMin = inMinutes - scheduledMinutes;
          if (diffMin > (shift.grace_period_minutes || 15)) {
            lateMinutes = diffMin;
            attendanceStatus = 'LATE';
            // لائحة الجزاءات: تأخير أكثر من فترة السماح
            if (lateMinutes <= 60) penaltyDeduction = round2(dailyWage * 0.25); // ربع يوم
            else penaltyDeduction = round2(dailyWage * 0.50); // نصف يوم
          }
        }

        // احتساب ساعات العمل الإضافي
        if (actualHours > Number(shift.work_hours || 8)) {
          overtimeHours = round2(actualHours - Number(shift.work_hours || 8));
          overtimeCompensation = round2(overtimeHours * hourlyWage * 1.5);
        }
      }

      // 4. حفظ سجل الدوام اليومي
      const sheetRes = await client.query(
        `INSERT INTO hr_daily_attendance_sheets 
          (company_id, branch_id, employee_id, shift_id, work_date, check_in_time, check_out_time, actual_hours, expected_hours,
           late_minutes, early_departure_minutes, overtime_hours, attendance_status, penalty_deduction, overtime_compensation, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
         ON CONFLICT (company_id, employee_id, work_date)
         DO UPDATE SET 
           check_in_time = EXCLUDED.check_in_time,
           check_out_time = EXCLUDED.check_out_time,
           actual_hours = EXCLUDED.actual_hours,
           late_minutes = EXCLUDED.late_minutes,
           early_departure_minutes = EXCLUDED.early_departure_minutes,
           overtime_hours = EXCLUDED.overtime_hours,
           attendance_status = EXCLUDED.attendance_status,
           penalty_deduction = EXCLUDED.penalty_deduction,
           overtime_compensation = EXCLUDED.overtime_compensation
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          employeeId,
          shift.id || null,
          workDate,
          checkInTime,
          checkOutTime,
          actualHours,
          Number(shift.work_hours || 8),
          lateMinutes,
          earlyDepartureMinutes,
          overtimeHours,
          attendanceStatus,
          penaltyDeduction,
          overtimeCompensation
        ]
      );

      return {
        sheet: sheetRes.rows[0],
        employeeName: employee.full_name,
        ...(isSensitiveHrAllowed ? { dailyWage, hourlyWage } : {})
      };
    });

    res.status(200).json({ status: 'SUCCESS', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * 3. تقديم واعتماد طلب إجازة وخصم الرصيد (Leave Request & Balance Management)
 */
export const submitAndApproveLeaveRequest = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    employeeId,
    leaveType = 'ANNUAL',
    startDate: rawStart,
    endDate: rawEnd,
    daysCount: rawDays,
    reason
  } = req.body || {};

  if (!isValidUuid(employeeId)) {
    return res.status(400).json({ error: 'معرف الموظف غير صالح.' });
  }

  const daysCount = Number(rawDays || 1);
  if (!Number.isFinite(daysCount) || daysCount <= 0) {
    return res.status(400).json({ error: 'عدد أيام الإجازة يجب أن يكون رقماً موجباً أكبر من صفر.' });
  }

  const startDate = String(rawStart || new Date().toISOString().slice(0, 10));
  const endDate = String(rawEnd || startDate);
  if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate)) {
    return res.status(400).json({ error: 'تاريخ بداية ونهاية الإجازة يجب أن يكون بصيغة YYYY-MM-DD.' });
  }

  const currentYear = new Date(startDate).getFullYear();
  const targetBranchId = resolveBranchScope(user);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. جلب الموظف وراتبه
      const empRes = await client.query(
        `SELECT id, emp_code, full_name, base_salary, annual_leave_days_entitlement 
         FROM employees WHERE id = $1 AND company_id = $2`,
        [employeeId, companyId]
      );
      if (empRes.rows.length === 0) throw new Error('EMPLOYEE_NOT_FOUND: الموظف غير مسجل.');
      const employee = empRes.rows[0];
      const dailyWage = round2(Number(employee.base_salary || 0) / 30);

      // 2. جلب أو تهيئة رصيد الإجازات
      let balRes = await client.query(
        `SELECT * FROM hr_leave_balances 
         WHERE company_id = $1 AND employee_id = $2 AND fiscal_year = $3 FOR UPDATE`,
        [companyId, employeeId, currentYear]
      );

      let balance = balRes.rows[0];
      if (!balance) {
        const ent = employee.annual_leave_days_entitlement || 21;
        const initBalRes = await client.query(
          `INSERT INTO hr_leave_balances 
            (company_id, employee_id, fiscal_year, annual_entitlement_days, carried_forward_days, taken_paid_days, taken_unpaid_days, remaining_days, updated_at)
           VALUES ($1, $2, $3, $4, 0, 0, 0, $4, NOW())
           RETURNING *`,
          [companyId, employeeId, currentYear, ent]
        );
        balance = initBalRes.rows[0];
      }

      let paidStatus = 'PAID';
      let deductionAmount = 0;

      if (leaveType === 'ANNUAL') {
        if (Number(balance.remaining_days) < daysCount) {
          throw new Error(`INSUFFICIENT_LEAVE_BALANCE: رصيد الإجازات السنوية المتبقي (${balance.remaining_days} يوماً) لا يكفي لطلب ${daysCount} يوماً.`);
        }
        await client.query(
          `UPDATE hr_leave_balances 
           SET taken_paid_days = taken_paid_days + $1, remaining_days = remaining_days - $1, updated_at = NOW()
           WHERE id = $2`,
          [daysCount, balance.id]
        );
      } else if (leaveType === 'UNPAID') {
        paidStatus = 'UNPAID';
        deductionAmount = round2(daysCount * dailyWage);
        await client.query(
          `UPDATE hr_leave_balances 
           SET taken_unpaid_days = taken_unpaid_days + $1, updated_at = NOW()
           WHERE id = $2`,
          [daysCount, balance.id]
        );
      }

      const requestCode = `LEV-${currentYear}-${Date.now().toString().slice(-5)}`;

      const leaveRes = await client.query(
        `INSERT INTO hr_leave_requests 
          (company_id, branch_id, employee_id, request_code, leave_type, start_date, end_date, days_count, paid_status,
           salary_deduction_amount, reason, status, approved_by, approved_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'APPROVED', $12, NOW(), NOW())
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          employeeId,
          requestCode,
          leaveType,
          startDate,
          endDate,
          daysCount,
          paidStatus,
          deductionAmount,
          reason ? String(reason).slice(0, 300) : null,
          user.userId
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الموارد البشرية',
        roleName: user.roleCode,
        actionType: 'APPROVE_LEAVE_REQUEST',
        moduleName: 'إدارة الإجازات HR',
        entityReference: requestCode,
        details: `اعتماد إجازة (${leaveType}) للموظف (${employee.full_name}) لمدة ${daysCount} أيام من ${startDate} إلى ${endDate}`
      });

      return {
        leaveRequest: leaveRes.rows[0],
        remainingDays: round2(Number(balance.remaining_days) - (leaveType === 'ANNUAL' ? daysCount : 0)),
        deductionAmount
      };
    });

    res.status(201).json({ status: 'APPROVED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * 4. احتساب وترحيل مخصص مكافأة نهاية الخدمة الشهري (Monthly EOSB Provision Engine)
 */
export const calculateAndPostEosbMonthlyProvision = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'احتساب وترحيل مخصصات مكافأة نهاية الخدمة ورواتب الموظفين مخصص حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  const { provisionMonth = new Date().toISOString().slice(0, 7) } = req.body || {};
  const targetBranchId = resolveBranchScope(user);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. جلب كافة الموظفين النشطين
      const empsRes = await client.query(
        `SELECT id, emp_code, full_name, base_salary, allowances, hire_date 
         FROM employees WHERE company_id = $1 AND status = 'ACTIVE'`,
        [companyId]
      );

      if (empsRes.rows.length === 0) {
        return { status: 'NO_EMPLOYEES', message: 'لا يوجد موظفون نشطون لاحتساب مخصص نهاية الخدمة.' };
      }

      let totalMonthlyProvision = 0;
      const details = [];

      for (const emp of empsRes.rows) {
        const grossSalary = round2(Number(emp.base_salary || 0) + Number(emp.allowances || 0));
        const hireDate = emp.hire_date ? new Date(emp.hire_date) : new Date();
        const now = new Date();
        const yearsOfService = Math.max(0.1, (now.getTime() - hireDate.getTime()) / (1000 * 60 * 60 * 24 * 365.25));

        // معيار قانون العمل:
        // أقل من 5 سنوات: نصف شهر سنوياً => القسط الشهري = (grossSalary * 0.5) / 12
        // أكثر من 5 سنوات: شهر كامل سنوياً => القسط الشهري = grossSalary / 12
        const factor = yearsOfService <= 5 ? 0.5 : 1.0;
        const monthlyAmount = round2((grossSalary * factor) / 12);

        totalMonthlyProvision = round2(totalMonthlyProvision + monthlyAmount);
        details.push({
          empId: emp.id,
          empCode: emp.emp_code,
          fullName: emp.full_name,
          grossSalary,
          yearsOfService: round2(yearsOfService),
          monthlyAmount
        });
      }

      if (totalMonthlyProvision <= 0) {
        return { status: 'ZERO_PROVISION', message: 'مبلغ المخصص يساوي صفراً.' };
      }

      // 2. ترحيل قيد اليومية المزدوج المتوازن:
      // مدين: 5104 مصروف مخصص مكافأة نهاية الخدمة للموظفين
      // دائن: 2105 مخصص التزامات مكافأة نهاية الخدمة
      const entryNumber = `JE-EOSB-${provisionMonth.replace('-', '')}`;
      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber,
        entryDate: `${provisionMonth}-28`,
        sourceModule: 'EOSB_PROVISION',
        sourceReference: `PROV-${provisionMonth}`,
        description: `إثبات المخصص الشهري لالتزامات مكافأة نهاية الخدمة للموظفين عن شهر (${provisionMonth})`,
        lines: [
          {
            accountCode: '5104',
            debit: totalMonthlyProvision,
            credit: 0,
            note: `مصروف مخصص نهاية الخدمة لشهر ${provisionMonth} لعدد ${empsRes.rows.length} موظف`
          },
          {
            accountCode: '2105',
            debit: 0,
            credit: totalMonthlyProvision,
            note: `مخصص التزامات مكافأة نهاية الخدمة التراكمي للموظفين عن ${provisionMonth}`
          }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'المدير المالي',
        roleName: user.roleCode,
        actionType: 'POST_EOSB_PROVISION',
        moduleName: 'مخصصات ومستحقات نهاية الخدمة EOSB',
        entityReference: entryNumber,
        details: `ترحيل مخصص نهاية الخدمة بقيمة ${totalMonthlyProvision} عن شهر ${provisionMonth} بقيد ${entryNumber}`
      });

      return {
        status: 'POSTED',
        provisionMonth,
        totalMonthlyProvision,
        employeesCount: empsRes.rows.length,
        journalEntry,
        details
      };
    });

    res.status(201).json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * 5. تصفية مستحقات نهاية الخدمة وخصم السلف القائمة (Final EOSB Settlement Engine)
 */
export const settleEmployeeEndOfService = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'تصفية مستحقات نهاية الخدمة وصرف الشيكات مخصص حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  const {
    employeeId,
    terminationDate: rawDate,
    terminationReason = 'END_OF_CONTRACT',
    disbursementAccountCode = '1102',
    notes
  } = req.body || {};

  if (!isValidUuid(employeeId)) {
    return res.status(400).json({ error: 'معرف الموظف غير صالح.' });
  }

  const terminationDate = String(rawDate || new Date().toISOString().slice(0, 10));
  if (!isValidIsoDate(terminationDate)) {
    return res.status(400).json({ error: 'تاريخ إنهاء الخدمة غير صالح؛ استخدم صيغة YYYY-MM-DD.' });
  }

  const targetBranchId = resolveBranchScope(user);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. جلب بيانات الموظف
      const empRes = await client.query(
        `SELECT id, emp_code, full_name, base_salary, allowances, hire_date 
         FROM employees WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [employeeId, companyId]
      );
      if (empRes.rows.length === 0) throw new Error('EMPLOYEE_NOT_FOUND: الموظف غير موجود.');
      const employee = empRes.rows[0];

      const hireDateStr = employee.hire_date ? String(employee.hire_date).slice(0, 10) : terminationDate;
      const hireDateObj = new Date(hireDateStr);
      const termDateObj = new Date(terminationDate);
      const daysOfService = Math.max(1, (termDateObj.getTime() - hireDateObj.getTime()) / (1000 * 60 * 60 * 24));
      const yearsOfService = round2(daysOfService / 365.25);

      const grossSalary = round2(Number(employee.base_salary || 0) + Number(employee.allowances || 0));

      // 2. حساب المكافأة القانونية (Saudi & Egyptian Labor Law Standards):
      // أول 5 سنوات: نصف شهر عن كل سنة
      // ما زاد عن 5 سنوات: شهر كامل عن كل سنة
      let baseGratuity = 0;
      if (yearsOfService <= 5) {
        baseGratuity = round2(yearsOfService * 0.5 * grossSalary);
      } else {
        baseGratuity = round2((5 * 0.5 * grossSalary) + ((yearsOfService - 5) * 1.0 * grossSalary));
      }

      // معامل الاستحقاق وفق سبب ترك العمل:
      let statutoryFactor = 1.0;
      if (terminationReason === 'RESIGNATION') {
        if (yearsOfService < 2) statutoryFactor = 0.0;
        else if (yearsOfService < 5) statutoryFactor = 0.333; // ثلث المكافأة
        else if (yearsOfService < 10) statutoryFactor = 0.667; // ثلثا المكافأة
        else statutoryFactor = 1.0; // كاملة بعد 10 سنوات
      }

      const grossEosbAmount = round2(baseGratuity * statutoryFactor);

      // 3. فحص سلف وقروض الموظف المتبقية لخصمها من التصفية (Active Loan Offset)
      const loanRes = await client.query(
        `SELECT id, loan_code, remaining_balance 
         FROM employee_loans 
         WHERE company_id = $1 AND employee_id = $2 AND status = 'ACTIVE' AND remaining_balance > 0 FOR UPDATE`,
        [companyId, employeeId]
      );

      let activeLoanDeduction = 0;
      for (const loan of loanRes.rows) {
        const rem = round2(Number(loan.remaining_balance || 0));
        const remainingCap = Math.max(0, round2(grossEosbAmount - activeLoanDeduction));
        if (rem > 0 && remainingCap > 0) {
          const deductible = round2(Math.min(rem, remainingCap));
          const newRemaining = Math.max(0, round2(rem - deductible));
          activeLoanDeduction = round2(activeLoanDeduction + deductible);

          await client.query(
            `UPDATE employee_loans 
             SET total_paid = ROUND(total_paid + $1, 2),
                 remaining_balance = $2,
                 status = CASE WHEN $2 <= 0 THEN 'PAID_OFF' ELSE 'ACTIVE' END
             WHERE id = $3 AND company_id = $4`,
            [deductible, newRemaining, loan.id, companyId]
          );

          if (newRemaining <= 0) {
            await client.query(
              `UPDATE employee_loan_installments 
               SET status = 'PAID', paid_amount = amount, paid_at = NOW() 
               WHERE loan_id = $1 AND status = 'PENDING'`,
              [loan.id]
            );
          } else {
            const pendInst = await client.query(
              `SELECT id, amount, COALESCE(paid_amount, 0) AS paid_amount
               FROM employee_loan_installments
               WHERE loan_id = $1 AND status = 'PENDING'
               ORDER BY due_date ASC, installment_number ASC`,
              [loan.id]
            );
            let poolLeft = deductible;
            for (const inst of pendInst.rows) {
              if (poolLeft <= 0) break;
              const instDue = Math.max(0, round2(Number(inst.amount) - Number(inst.paid_amount || 0)));
              const payNow = round2(Math.min(instDue, poolLeft));
              if (payNow > 0) {
                const fullyPaid = payNow >= instDue - 0.009;
                await client.query(
                  `UPDATE employee_loan_installments
                   SET paid_amount = ROUND(COALESCE(paid_amount, 0) + $1, 2),
                       status = $2,
                       paid_at = CASE WHEN $2 = 'PAID' THEN NOW() ELSE paid_at END
                   WHERE id = $3`,
                  [payNow, fullyPaid ? 'PAID' : 'PENDING', inst.id]
                );
                poolLeft = round2(poolLeft - payNow);
              }
            }
          }
        }
      }

      // الصافي المستحق للصرف
      const netSettlementPayable = Math.max(0, round2(grossEosbAmount - activeLoanDeduction));
      const settlementCode = `EOSB-SET-${employee.emp_code}-${Date.now().toString().slice(-4)}`;
      const entryNumber = `JE-EOSB-${settlementCode}`;

      // 4. بناء وترحيل قيد الأستاذ العام المتوازن:
      // مدين: 2105 مخصص مكافأة نهاية الخدمة (بإجمالي المبلغ المستحق)
      // دائن: البنك أو الخزينة 1102 / 1101 (بالصافي المنصرف للموظف)
      // دائن: 1107 سلف وقروض العاملين المستردة (بقيمة السلفة المستقطعة فعلياً بحد أقصى قيمة المكافأة)
      const lines: JournalLineInput[] = [];

      lines.push({
        accountCode: '2105',
        debit: grossEosbAmount,
        credit: 0,
        note: `إغلاق التزام مكافأة نهاية خدمة الموظف (${employee.full_name}) عن خدمة ${yearsOfService} سنة`
      });

      if (netSettlementPayable > 0) {
        lines.push({
          accountCode: String(disbursementAccountCode),
          debit: 0,
          credit: netSettlementPayable,
          note: `صرف صافي مستحقات نهاية خدمة الموظف (${employee.full_name}) بسند ${settlementCode}`
        });
      }

      if (activeLoanDeduction > 0) {
        lines.push({
          accountCode: '1107',
          debit: 0,
          credit: activeLoanDeduction,
          note: `خصم وتسوية رصيد السلف والقروض القائمة للموظف (${employee.full_name})`
        });
      }

      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber,
        entryDate: terminationDate,
        sourceModule: 'EOSB_SETTLEMENT',
        sourceReference: settlementCode,
        description: `تصفية مستحقات مكافأة نهاية الخدمة للموظف (${employee.full_name}) - سبب: ${terminationReason}`,
        lines
      });

      // 5. حفظ سجل التصفية
      const setRes = await client.query(
        `INSERT INTO hr_eosb_settlements 
          (company_id, branch_id, employee_id, settlement_code, calculation_date, hire_date, termination_date,
           years_of_service, last_gross_salary, termination_reason, statutory_factor, gross_eosb_amount,
           active_loan_deduction, net_settlement_payable, disbursement_account_code, journal_entry_id, status, notes, created_by, created_at)
         VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'POSTED', $16, $17, NOW())
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          employeeId,
          settlementCode,
          hireDateStr,
          terminationDate,
          yearsOfService,
          grossSalary,
          terminationReason,
          statutoryFactor,
          grossEosbAmount,
          activeLoanDeduction,
          netSettlementPayable,
          disbursementAccountCode,
          journalEntry.id,
          notes ? String(notes).slice(0, 500) : null,
          user.userId
        ]
      );

      // تحديث حالة الموظف إلى متوقف / منتهي الخدمة
      await client.query(
        `UPDATE employees SET status = 'TERMINATED' WHERE id = $1 AND company_id = $2`,
        [employeeId, companyId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'المدير المالي وشؤون الموظفين',
        roleName: user.roleCode,
        actionType: 'SETTLE_EOSB',
        moduleName: 'تصفية نهاية الخدمة HR',
        entityReference: settlementCode,
        details: `تصفية مكافأة الموظف ${employee.full_name} بإجمالي ${grossEosbAmount} وخصم سلف ${activeLoanDeduction} وصافي ${netSettlementPayable}`
      });

      return {
        status: 'SETTLED',
        settlementCode,
        employeeName: employee.full_name,
        yearsOfService,
        grossEosbAmount,
        activeLoanDeduction,
        netSettlementPayable,
        journalEntry,
        settlement: setRes.rows[0]
      };
    });

    res.status(201).json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * 6. جلب لوحة مؤشرات الحضور والإجازات ومكافأة نهاية الخدمة (HR Bio-Time Dashboard Summary)
 */
export const getBioTimeAndHrSummary = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const today = new Date().toISOString().slice(0, 10);

  try {
    const [empsRes, punchesRes, leavesRes, eosbRes] = await Promise.all([
      queryWithTenant(companyId, `SELECT COUNT(*) AS total_count FROM employees WHERE company_id = $1 AND status = 'ACTIVE'`, [companyId]),
      queryWithTenant(companyId, `SELECT COUNT(DISTINCT employee_id) AS present_count FROM hr_biometric_punches WHERE company_id = $1 AND punch_time::date = $2`, [companyId, today]),
      queryWithTenant(companyId, `SELECT COUNT(*) AS active_leaves FROM hr_leave_requests WHERE company_id = $1 AND status = 'APPROVED' AND $2 BETWEEN start_date AND end_date`, [companyId, today]),
      queryWithTenant(companyId, `SELECT COALESCE(SUM(gross_eosb_amount), 0) AS total_eosb_settled FROM hr_eosb_settlements WHERE company_id = $1`, [companyId])
    ]);

    const totalEmployees = Number(empsRes.rows[0]?.total_count || 0);
    const presentToday = Number(punchesRes.rows[0]?.present_count || 0);
    const onLeaveToday = Number(leavesRes.rows[0]?.active_leaves || 0);
    const absentToday = Math.max(0, totalEmployees - presentToday - onLeaveToday);

    // آخر 10 حركات بصمة
    const recentPunches = await queryWithTenant(
      companyId,
      `SELECT p.*, e.emp_code, e.full_name 
       FROM hr_biometric_punches p
       JOIN employees e ON e.id = p.employee_id
       WHERE p.company_id = $1
       ORDER BY p.punch_time DESC LIMIT 10`,
      [companyId]
    );

    // آخر 5 طلبات إجازة
    const recentLeaves = await queryWithTenant(
      companyId,
      `SELECT l.*, e.emp_code, e.full_name 
       FROM hr_leave_requests l
       JOIN employees e ON e.id = l.employee_id
       WHERE l.company_id = $1
       ORDER BY l.created_at DESC LIMIT 5`,
      [companyId]
    );

    res.json({
      summary: {
        totalEmployees,
        presentToday,
        onLeaveToday,
        absentToday,
        totalEosbSettled: Number(eosbRes.rows[0]?.total_eosb_settled || 0)
      },
      recentPunches: recentPunches.rows,
      recentLeaves: recentLeaves.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};
