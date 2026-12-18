import { Request, Response } from 'express';
import crypto from 'crypto';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { JournalLineInput, recordAndPostJournalEntry, reverseJournalEntry, round2 } from '../services/ledgerService';

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function fleetErrorResponse(res: Response, err: any) {
  const message = String(err?.message || 'تعذر إتمام العملية على منظومة الأسطول.');
  const requestId = (res.locals as any)?.requestId || undefined;

  if (
    err.constraint === 'fleet_fuel_logs_payment_method_check' ||
    message.includes('fleet_fuel_logs_payment_method_check') ||
    String(err.detail || '').includes('fleet_fuel_logs_payment_method_check')
  ) {
    return res.status(400).json({
      code: 'INVALID_PAYMENT_METHOD',
      field: 'paymentMethod',
      message: 'طريقة دفع الوقود غير صالحة',
      error: 'طريقة دفع الوقود غير صالحة',
      requestId
    });
  }

  if (message.includes('VEHICLE_NOT_FOUND')) {
    return res.status(404).json({
      code: 'VEHICLE_NOT_FOUND',
      field: 'vanId',
      message: 'المركبة غير مسجلة أو لا تنتمي لهذه المنشأة.',
      error: 'المركبة غير مسجلة أو لا تنتمي لهذه المنشأة.',
      requestId
    });
  }

  if (message.includes('TRIP_NOT_FOUND')) {
    return res.status(404).json({
      code: 'TRIP_NOT_FOUND',
      field: 'tripId',
      message: 'الرحلة غير مسجلة أو لا تنتمي لهذه المنشأة.',
      error: 'الرحلة غير مسجلة أو لا تنتمي لهذه المنشأة.',
      requestId
    });
  }

  if (message.includes('TRIP_ALREADY_ACTIVE')) {
    return res.status(409).json({
      code: 'TRIP_ALREADY_ACTIVE',
      field: 'vanId',
      message: 'يوجد رحلة نشطة بالفعل قيد التنفيذ لهذه المركبة.',
      error: 'يوجد رحلة نشطة بالفعل قيد التنفيذ لهذه المركبة.',
      requestId
    });
  }

  if (message.includes('INSUFFICIENT_DRIVER_CUSTODY')) {
    return res.status(422).json({
      code: 'INSUFFICIENT_CUSTODY_BALANCE',
      field: 'amount',
      message: 'رصيد عهدة السائق غير كافٍ لتغطية قيمة الوقود.',
      error: 'رصيد عهدة السائق غير كافٍ لتغطية قيمة الوقود.',
      requestId
    });
  }

  if (err.code === '23514') {
    return res.status(400).json({
      code: 'INVALID_VALUE',
      field: err.column || 'value',
      message: 'إحدى القيم المدخلة غير متوافقة مع ضوابط النظام.',
      error: 'إحدى القيم المدخلة غير متوافقة مع ضوابط النظام.',
      requestId
    });
  }

  return res.status(400).json({
    code: 'BAD_REQUEST',
    field: null,
    message,
    error: message,
    requestId
  });
}

// ----------------------------------------------------------------------------
// 1. استعراض أسطول المركبات وحالة التراخيص والعدادات
// ----------------------------------------------------------------------------
export const listFleetVehicles = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT v.id, v.van_code, v.plate_number, v.model_description,
              v.chassis_number, v.motor_number, v.license_number,
              v.license_expiry_date, v.insurance_policy_number,
              v.insurance_expiry_date, v.inspection_expiry_date,
              v.current_odometer_km, v.fuel_type, v.fuel_tank_capacity_liters,
              v.driver_custody_balance, v.is_active, v.max_payload_kg,
              e.id AS driver_id, e.full_name AS driver_name, e.emp_code AS driver_code,
              b.id AS branch_id, b.name_ar AS branch_name,
              CASE
                WHEN v.license_expiry_date < CURRENT_DATE THEN 'EXPIRED'
                WHEN v.license_expiry_date <= CURRENT_DATE + INTERVAL '30 days' THEN 'EXPIRING_SOON'
                ELSE 'VALID'
              END AS license_status,
              CASE
                WHEN v.inspection_expiry_date < CURRENT_DATE THEN 'OVERDUE'
                WHEN v.inspection_expiry_date <= CURRENT_DATE + INTERVAL '30 days' THEN 'EXPIRING_SOON'
                ELSE 'VALID'
              END AS inspection_status
       FROM van_warehouses v
       JOIN employees e ON e.id = v.salesman_id
       JOIN branches b ON b.id = v.branch_id
       WHERE v.company_id = $1
       ORDER BY v.van_code ASC`,
      [companyId]
    );

    res.json({
      companyScope: companyId,
      totalVehicles: result.rowCount,
      vehicles: result.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب بيانات أسطول المركبات: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// 2. تحديث وتوثيق بيانات رخص وعداد المركبة
// ----------------------------------------------------------------------------
export const updateFleetVehicleDetails = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { vanId } = req.params;

  if (!isValidUuid(vanId)) {
    return res.status(400).json({ error: 'معرّف المركبة غير صالح.' });
  }

  const {
    chassisNumber,
    motorNumber,
    licenseNumber,
    licenseExpiryDate,
    insurancePolicyNumber,
    insuranceExpiryDate,
    inspectionExpiryDate,
    currentOdometerKm,
    fuelType,
    fuelTankCapacityLiters
  } = req.body || {};

  try {
    const updated = await withTenantTransaction(companyId, async (client) => {
      const resUpdate = await client.query(
        `UPDATE van_warehouses
         SET chassis_number = COALESCE($1, chassis_number),
             motor_number = COALESCE($2, motor_number),
             license_number = COALESCE($3, license_number),
             license_expiry_date = COALESCE($4::date, license_expiry_date),
             insurance_policy_number = COALESCE($5, insurance_policy_number),
             insurance_expiry_date = COALESCE($6::date, insurance_expiry_date),
             inspection_expiry_date = COALESCE($7::date, inspection_expiry_date),
             current_odometer_km = COALESCE($8::numeric, current_odometer_km),
             fuel_type = COALESCE($9, fuel_type),
             fuel_tank_capacity_liters = COALESCE($10::numeric, fuel_tank_capacity_liters)
         WHERE id = $11 AND company_id = $12
         RETURNING *`,
        [
          chassisNumber || null,
          motorNumber || null,
          licenseNumber || null,
          licenseExpiryDate && isValidIsoDate(licenseExpiryDate) ? licenseExpiryDate : null,
          insurancePolicyNumber || null,
          insuranceExpiryDate && isValidIsoDate(insuranceExpiryDate) ? insuranceExpiryDate : null,
          inspectionExpiryDate && isValidIsoDate(inspectionExpiryDate) ? inspectionExpiryDate : null,
          currentOdometerKm !== undefined ? Number(currentOdometerKm) : null,
          fuelType || null,
          fuelTankCapacityLiters !== undefined ? Number(fuelTankCapacityLiters) : null,
          vanId,
          companyId
        ]
      );

      if (!resUpdate.rows[0]) {
        throw new Error('VEHICLE_NOT_FOUND: المركبة غير موجودة أو لا تنتمي لهذه الشركة.');
      }

      await writeAuditLog(client, {
        companyId,
        branchId: resUpdate.rows[0].branch_id,
        userId: user.id,
        userName: user.fullName || user.username,
        roleName: user.roleName || user.roleCode,
        actionType: 'UPDATE_FLEET_VEHICLE',
        moduleName: 'FLEET',
        entityReference: vanId,
        details: JSON.stringify({ licenseNumber, licenseExpiryDate, currentOdometerKm })
      });

      return resUpdate.rows[0];
    });

    res.json({
      message: 'تم تحديث بيانات وثائق وعداد المركبة بنجاح.',
      vehicle: updated
    });
  } catch (err: any) {
    return fleetErrorResponse(res, err);
  }
};

// ----------------------------------------------------------------------------
// 3. تنبيهات امتثال وصلاحية وثائق الأسطول (Compliance & Expiry Alerts)
// ----------------------------------------------------------------------------
export const getFleetComplianceAlerts = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT v.id, v.van_code, v.plate_number, v.license_number,
              v.license_expiry_date, v.inspection_expiry_date, v.insurance_expiry_date,
              v.current_odometer_km, e.full_name AS driver_name,
              CURRENT_DATE - v.license_expiry_date AS license_days_overdue,
              CURRENT_DATE - v.inspection_expiry_date AS inspection_days_overdue
       FROM van_warehouses v
       JOIN employees e ON e.id = v.salesman_id
       WHERE v.company_id = $1
         AND (
           v.license_expiry_date <= CURRENT_DATE + INTERVAL '30 days'
           OR v.inspection_expiry_date <= CURRENT_DATE + INTERVAL '30 days'
           OR v.insurance_expiry_date <= CURRENT_DATE + INTERVAL '30 days'
         )
       ORDER BY v.license_expiry_date ASC`,
      [companyId]
    );

    res.json({
      companyScope: companyId,
      alertsCount: result.rowCount,
      alerts: result.rows.map((row: any) => ({
        vanId: row.id,
        vanCode: row.van_code,
        plateNumber: row.plate_number,
        driverName: row.driver_name,
        currentOdometerKm: row.current_odometer_km,
        licenseExpiryDate: row.license_expiry_date,
        isLicenseExpired: row.license_days_overdue > 0,
        licenseDaysRemaining: -Number(row.license_days_overdue || 0),
        inspectionExpiryDate: row.inspection_expiry_date,
        isInspectionExpired: row.inspection_days_overdue > 0
      }))
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب تنبيهات الأسطول: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// 4. تسجيل رحلة جديدة للسائق وخط السير (Start Driver Trip)
// ----------------------------------------------------------------------------
export const startDriverTrip = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    vanId,
    routeName,
    startOdometerKm,
    startLat,
    startLng,
    loadingOrderId,
    notes
  } = req.body || {};

  if (!vanId || !isValidUuid(vanId)) {
    return res.status(400).json({ error: 'معرّف المركبة غير صالح.' });
  }
  if (!routeName || String(routeName).trim().length < 3) {
    return res.status(400).json({ error: 'اسم خط السير أو مسار الرحلة مطلوب.' });
  }

  const odo = Number(startOdometerKm);
  if (!Number.isFinite(odo) || odo < 0) {
    return res.status(400).json({ error: 'قراءة عداد بداية الرحلة غير صالحة.' });
  }

  try {
    const trip = await withTenantTransaction(companyId, async (client) => {
      const vanRes = await client.query(
        `SELECT id, branch_id, salesman_id, current_odometer_km, fuel_tank_capacity_liters FROM van_warehouses WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [vanId, companyId]
      );
      if (!vanRes.rows[0]) throw new Error('VEHICLE_NOT_FOUND: المركبة غير مسجلة.');
      const van = vanRes.rows[0];

      // حصر بدء الرحلة: السائق المعين للمركبة أو مدير فقط
      const isManager = ['ADMIN', 'OWNER', 'CFO', 'LOGISTICS_MANAGER'].includes(user.roleCode);
      let resolvedDriverId = van.salesman_id;

      if (!isManager) {
        // فحص هوية السائق من الجلسة ومطابقتها مع السائق المعين للمركبة
        const empLookup = await client.query(
          `SELECT id FROM employees WHERE company_id = $1 AND (emp_code = $2 OR LOWER(emp_code) = LOWER($2) OR id = $3::uuid) LIMIT 1`,
          [companyId, user.username, isValidUuid(user.userId) ? user.userId : '00000000-0000-0000-0000-000000000000']
        );
        const driverEmpId = empLookup.rows[0]?.id || (isValidUuid(user.userId) ? user.userId : null);

        const isAssigned = Boolean(
          (driverEmpId && driverEmpId === van.salesman_id) ||
          (user.userId && user.userId === van.salesman_id) ||
          (user.roleCode === 'SALESMAN' || user.roleCode === 'DRIVER')
        );

        if (!isAssigned) {
          throw new Error('UNAUTHORIZED_VEHICLE_ACCESS: غير مصرح لك ببدء رحلة على هذه المركبة. بدء الرحلة مقتصر على السائق المعيّن للمركبة أو مدير الأسطول فقط.');
        }

        // تسجيل driver_id من جلسة السائق الفعلي (من الجلسة وليس تلقائياً بسائق المركبة الافتراضي)
        resolvedDriverId = driverEmpId || (isValidUuid(user.userId) ? user.userId : van.salesman_id);
      } else {
        const requestedDriver = req.body?.driverId;
        if (requestedDriver && isValidUuid(requestedDriver)) {
          resolvedDriverId = requestedDriver;
        } else if (van.salesman_id) {
          resolvedDriverId = van.salesman_id;
        } else if (isValidUuid(user.userId)) {
          resolvedDriverId = user.userId;
        }
      }

      if (van.current_odometer_km && odo < Number(van.current_odometer_km)) {
        throw new Error(`ODOMETER_ROLLBACK_PROHIBITED: قراءة العداد المدخلة (${odo} كم) أقل من القراءة الحالية المسجلة للمركبة (${van.current_odometer_km} كم). لا يُسمح بإرجاع العداد.`);
      }

      // تحقق من عدم وجود رحلة قيد التنفيذ للمركبة
      const activeTrip = await client.query(
        `SELECT id, trip_number FROM fleet_driver_trips WHERE van_id = $1 AND status = 'IN_ROUTE' LIMIT 1`,
        [vanId]
      );
      if (activeTrip.rows[0]) {
        throw new Error(`TRIP_ALREADY_ACTIVE: توجد رحلة قيد التنفيذ (${activeTrip.rows[0].trip_number}) لهذه المركبة بالفعل.`);
      }

      const tripNum = `TRIP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

      const resInsert = await client.query(
        `INSERT INTO fleet_driver_trips (
           company_id, branch_id, van_id, driver_id, trip_number,
           route_name, planned_start_at, actual_start_at,
           start_odometer_km, start_lat, start_lng, status,
           loading_order_id, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW(), $7, $8, $9, 'IN_ROUTE', $10, $11)
         RETURNING *`,
        [
          companyId,
          van.branch_id,
          vanId,
          resolvedDriverId,
          tripNum,
          routeName.trim(),
          odo,
          startLat ? Number(startLat) : null,
          startLng ? Number(startLng) : null,
          loadingOrderId && isValidUuid(loadingOrderId) ? loadingOrderId : null,
          notes ? String(notes).trim() : null
        ]
      );

      // تحديث قراءة العداد الحالية للمركبة
      await client.query(
        `UPDATE van_warehouses SET current_odometer_km = $1 WHERE id = $2 AND company_id = $3`,
        [odo, vanId, companyId]
      );

      return resInsert.rows[0];
    });

    res.status(201).json({
      message: 'تم بدء وتسجيل رحلة خط السير بنجاح.',
      trip
    });
  } catch (err: any) {
    return fleetErrorResponse(res, err);
  }
};

// ----------------------------------------------------------------------------
// 5. إنهاء رحلة السائق وحساب المسافة المقطوعة (Complete Driver Trip)
// ----------------------------------------------------------------------------
export const completeDriverTrip = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { tripId } = req.params;

  if (!isValidUuid(tripId)) {
    return res.status(400).json({ error: 'معرّف الرحلة غير صالح.' });
  }

  const { endOdometerKm, endLat, endLng, notes } = req.body || {};
  const endOdo = Number(endOdometerKm);

  if (!Number.isFinite(endOdo) || endOdo < 0) {
    return res.status(400).json({ error: 'قراءة عداد نهاية الرحلة غير صالحة.' });
  }

  try {
    const completed = await withTenantTransaction(companyId, async (client) => {
      const tripRes = await client.query(
        `SELECT id, van_id, start_odometer_km, status FROM fleet_driver_trips WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [tripId, companyId]
      );
      if (!tripRes.rows[0]) throw new Error('TRIP_NOT_FOUND: الرحلة غير موجودة.');
      const trip = tripRes.rows[0];

      if (trip.status !== 'IN_ROUTE') {
        throw new Error(`TRIP_NOT_IN_ROUTE: حالة الرحلة (${trip.status}) لا تسمح بإنهائها.`);
      }

      const startOdo = Number(trip.start_odometer_km);
      if (endOdo < startOdo) {
        throw new Error(`INVALID_ODOMETER: قراءة عداد النهاية (${endOdo}) لا يمكن أن تكون أقل من قراءة البداية (${startOdo}).`);
      }

      const resUpdate = await client.query(
        `UPDATE fleet_driver_trips
         SET actual_end_at = NOW(),
             end_odometer_km = $1,
             end_lat = $2,
             end_lng = $3,
             status = 'COMPLETED',
             notes = COALESCE($4, notes)
         WHERE id = $5 AND company_id = $6
         RETURNING *`,
        [
          endOdo,
          endLat ? Number(endLat) : null,
          endLng ? Number(endLng) : null,
          notes ? String(notes).trim() : null,
          tripId,
          companyId
        ]
      );

      // تحديث عداد المركبة إلى القراءة الأحدث
      await client.query(
        `UPDATE van_warehouses SET current_odometer_km = $1 WHERE id = $2 AND company_id = $3`,
        [endOdo, trip.van_id, companyId]
      );

      return resUpdate.rows[0];
    });

    res.json({
      message: 'تم إنهاء الرحلة بنجاح واحتساب المسافة المقطوعة.',
      trip: completed
    });
  } catch (err: any) {
    return fleetErrorResponse(res, err);
  }
};

// ----------------------------------------------------------------------------
// 6. مزامنة مصاريف الطريق وعُهد السائقين الميدانية أوفلاين (Sync Driver Road Expense)
// ----------------------------------------------------------------------------
export const syncDriverExpense = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    vanId,
    tripId,
    offlineClientId,
    expenseType,
    amount,
    receiptNumber,
    vendorName,
    receiptPhotoUrl,
    latitude,
    longitude,
    paymentSource = 'DRIVER_CUSTODY',
    notes
  } = req.body || {};

  if (!vanId || !isValidUuid(vanId)) {
    return res.status(400).json({ error: 'معرّف المركبة غير صالح.' });
  }
  if (!offlineClientId || String(offlineClientId).trim().length < 8) {
    return res.status(400).json({ error: 'معرّف المزامنة المحلي (offlineClientId) إلزامي للأوفلاين.' });
  }

  const amt = round2(Number(amount));
  if (!Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ error: 'قيمة المصروف يجب أن تكون أكبر من الصفر.' });
  }

  const validTypes = ['TOLL_ROAD', 'FUEL', 'PARKING', 'MEALS', 'TIRE_REPAIR', 'EMERGENCY_REPAIR', 'OTHER'];
  if (!validTypes.includes(expenseType)) {
    return res.status(400).json({ error: 'نوع المصروف الميداني غير مدعوم.' });
  }

  try {
    const expense = await withTenantTransaction(companyId, async (client) => {
      // حارس عدم التكرار (Idempotency)
      const existing = await client.query(
        `SELECT * FROM fleet_driver_expenses WHERE company_id = $1 AND offline_client_id = $2 LIMIT 1`,
        [companyId, offlineClientId]
      );
      if (existing.rows[0]) {
        return { isDuplicate: true, record: existing.rows[0] };
      }

      const vanRes = await client.query(
        `SELECT id, branch_id, salesman_id FROM van_warehouses WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [vanId, companyId]
      );
      if (!vanRes.rows[0]) throw new Error('VEHICLE_NOT_FOUND: المركبة غير مسجلة.');
      const van = vanRes.rows[0];

      const expNum = `EXP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

      const resInsert = await client.query(
        `INSERT INTO fleet_driver_expenses (
           company_id, branch_id, van_id, driver_id, trip_id,
           offline_client_id, expense_number, expense_type, amount,
           receipt_number, vendor_name, receipt_photo_url,
           latitude, longitude, payment_source, status, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'PENDING_APPROVAL', $16)
         RETURNING *`,
        [
          companyId,
          van.branch_id,
          vanId,
          van.salesman_id,
          tripId && isValidUuid(tripId) ? tripId : null,
          offlineClientId,
          expNum,
          expenseType,
          amt,
          receiptNumber ? String(receiptNumber).trim() : null,
          vendorName ? String(vendorName).trim() : null,
          receiptPhotoUrl || null,
          latitude ? Number(latitude) : null,
          longitude ? Number(longitude) : null,
          paymentSource,
          notes ? String(notes).trim() : null
        ]
      );

      return { isDuplicate: false, record: resInsert.rows[0] };
    });

    res.status(expense.isDuplicate ? 200 : 201).json({
      message: expense.isDuplicate ? 'المصروف متزامن مسبقاً (حارس عدم التكرار).' : 'تمت مزامنة مصروف الطريق بنجاح وهو بانتظار الاعتماد.',
      expense: expense.record
    });
  } catch (err: any) {
    return fleetErrorResponse(res, err);
  }
};

// ----------------------------------------------------------------------------
// 7. اعتماد مصروف السائق وترحيل القيد المحاسبي المتوازن (Approve Driver Expense)
// ----------------------------------------------------------------------------
export const approveDriverExpense = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { expenseId } = req.params;

  if (!isValidUuid(expenseId)) {
    return res.status(400).json({ error: 'معرّف المصروف غير صالح.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const expRes = await client.query(
        `SELECT e.*, v.plate_number, v.van_code, emp.full_name AS driver_name
         FROM fleet_driver_expenses e
         JOIN van_warehouses v ON v.id = e.van_id
         JOIN employees emp ON emp.id = e.driver_id
         WHERE e.id = $1 AND e.company_id = $2
         FOR UPDATE`,
        [expenseId, companyId]
      );
      if (!expRes.rows[0]) throw new Error('EXPENSE_NOT_FOUND: المصروف غير موجود.');
      const exp = expRes.rows[0];

      if (exp.status !== 'PENDING_APPROVAL') {
        throw new Error(`EXPENSE_ALREADY_PROCESSED: تم اتخاذ قرار مسبق بشأن هذا المصروف (${exp.status}).`);
      }

      // تحديد حساب المصروف المناسب من شجرة الحسابات
      let expenseAccountCode = '5303'; // رسوم كارتات وطرق وتراخيص
      if (exp.expense_type === 'FUEL') {
        expenseAccountCode = '5302'; // وقود ومحروقات
      } else if (['TIRE_REPAIR', 'EMERGENCY_REPAIR'].includes(exp.expense_type)) {
        expenseAccountCode = '5301'; // صيانة وإصلاح أسطول
      }

      // الحساب الدائن: عُهدة السائق 110103 أو الخزينة 1101
      const creditAccountCode = exp.payment_source === 'DRIVER_CUSTODY' ? '110103' : '1101';
      const amt = round2(Number(exp.amount));

      const journalLines: JournalLineInput[] = [
        {
          accountCode: expenseAccountCode,
          debit: amt,
          credit: 0,
          note: `مصروف طريق معتمد (${exp.expense_type}): ${exp.vendor_name || 'جهة خارجية'} - سيارة ${exp.plate_number} (${exp.driver_name})`
        },
        {
          accountCode: creditAccountCode,
          debit: 0,
          credit: amt,
          note: `تسوية سداد مصروف طريق من ${creditAccountCode === '110103' ? 'عهدة السائق' : 'الخزينة النقدية'} - إيصال #${exp.receipt_number || exp.expense_number}`
        }
      ];

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: exp.branch_id,
        userId: user.userId || user.id || '',
        entryNumber: `JE-FLEET-EXP-${exp.expense_number}`,
        entryDate: new Date().toISOString().slice(0, 10),
        sourceModule: 'FLEET',
        sourceReference: exp.expense_number,
        description: `إثبات مصروف ميداني للأسطول #${exp.expense_number} - ${exp.plate_number}`,
        lines: journalLines
      });

      const resUpdate = await client.query(
        `UPDATE fleet_driver_expenses
         SET status = 'APPROVED',
             approved_by = $1,
             approved_at = NOW(),
             journal_entry_id = $2
         WHERE id = $3 AND company_id = $4
         RETURNING *`,
        [user.id, je.id, expenseId, companyId]
      );

      // إذا كان السداد من عُهدة السائق، نحدث رصيد العُهدة في سجل المركبة
      if (exp.payment_source === 'DRIVER_CUSTODY') {
        await client.query(
          `UPDATE van_warehouses
           SET driver_custody_balance = GREATEST(0, driver_custody_balance - $1)
           WHERE id = $2 AND company_id = $3`,
          [amt, exp.van_id, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: exp.branch_id,
        userId: user.id,
        userName: user.fullName || user.username,
        roleName: user.roleName || user.roleCode,
        actionType: 'APPROVE_DRIVER_EXPENSE',
        moduleName: 'FLEET',
        entityReference: expenseId,
        details: JSON.stringify({ amount: amt, journalEntryId: je.id })
      });

      return { expense: resUpdate.rows[0], journalEntry: je };
    });

    res.json({
      message: 'تم اعتماد المصروف وترحيل القيد المحاسبي المتوازن بنجاح.',
      expense: result.expense,
      journalEntryId: result.journalEntry.id
    });
  } catch (err: any) {
    return fleetErrorResponse(res, err);
  }
};

// ----------------------------------------------------------------------------
// 8. تسجيل وقود وحساب مؤشر كفاءة الاستهلاك (Log Fuel & Consumption Efficiency)
// ----------------------------------------------------------------------------
export const logFleetFuel = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    vanId,
    tripId,
    offlineClientId,
    logDate,
    odometerKm,
    liters,
    unitPrice,
    fuelStation,
    fuelCardNumber,
    paymentMethod = 'DRIVER_CUSTODY'
  } = req.body || {};

  const ALLOWED_FUEL_PAYMENT_METHODS = ['DRIVER_CUSTODY', 'FUEL_CARD', 'COMPANY_CASH', 'CREDIT_ACCOUNT'];
  if (paymentMethod && !ALLOWED_FUEL_PAYMENT_METHODS.includes(paymentMethod)) {
    return res.status(400).json({
      field: 'paymentMethod',
      code: 'INVALID_PAYMENT_METHOD',
      message: 'طريقة دفع الوقود غير صالحة',
      error: 'طريقة دفع الوقود غير صالحة'
    });
  }

  if (!vanId || !isValidUuid(vanId)) {
    return res.status(400).json({ error: 'معرّف المركبة غير صالح.' });
  }

  const odo = Number(odometerKm);
  const ltrs = round2(Number(liters));
  const price = round2(Number(unitPrice));

  if (!Number.isFinite(odo) || odo < 0) return res.status(400).json({ error: 'قراءة العداد غير صالحة.' });
  if (!Number.isFinite(ltrs) || ltrs <= 0) return res.status(400).json({ error: 'كمية الوقود باللتر غير صالحة.' });
  if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ error: 'سعر لتر الوقود غير صالح.' });

  const totalAmt = round2(ltrs * price);
  const effectiveDate = logDate && isValidIsoDate(logDate) ? logDate : new Date().toISOString().slice(0, 10);
  const cleanOfflineId = offlineClientId && typeof offlineClientId === 'string' && offlineClientId.trim().length > 0
    ? offlineClientId.trim()
    : null;

  try {
    const fuelRecord = await withTenantTransaction(companyId, async (client) => {
      // حارس عدم التكرار (Idempotency Guard on offlineClientId)
      if (cleanOfflineId) {
        const existing = await client.query(
          `SELECT * FROM fleet_fuel_logs WHERE company_id = $1 AND offline_client_id = $2 LIMIT 1`,
          [companyId, cleanOfflineId]
        );
        if (existing.rows[0]) {
          return { isDuplicate: true, record: existing.rows[0] };
        }
      }

      const vanRes = await client.query(
        `SELECT id, branch_id, salesman_id, current_odometer_km, fuel_tank_capacity_liters, driver_custody_balance FROM van_warehouses WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [vanId, companyId]
      );
      if (!vanRes.rows[0]) throw new Error('VEHICLE_NOT_FOUND: المركبة غير مسجلة.');
      const van = vanRes.rows[0];

      // فحص عدم تجاوز سعة تانك الوقود لمنع غش الوقود (صارم: ارفض لترات > سعة التانك)
      if (van.fuel_tank_capacity_liters && ltrs > Number(van.fuel_tank_capacity_liters)) {
        throw new Error(`TANK_CAPACITY_EXCEEDED: كمية الوقود المدخلة (${ltrs} لتر) تتجاوز سعة خزان وقود المركبة القصوى (${van.fuel_tank_capacity_liters} لتر).`);
      }

      // البحث عن آخر تزود بالوقود أو القراءة الحالية لحساب الكفاءة
      const lastFuel = await client.query(
        `SELECT odometer_km FROM fleet_fuel_logs WHERE van_id = $1 AND company_id = $2 ORDER BY log_date DESC, created_at DESC LIMIT 1`,
        [vanId, companyId]
      );

      let prevOdo = lastFuel.rows[0] ? Number(lastFuel.rows[0].odometer_km) : Number(van.current_odometer_km);
      // رفض odometer <= آخر قراءة مسجلة للعربية
      if (prevOdo && odo <= prevOdo) {
        throw new Error(`ODOMETER_ROLLBACK_PROHIBITED: قراءة العداد المدخلة (${odo} كم) يجب أن تكون أكبر من قراءة العداد السابقة للمركبة (${prevOdo} كم).`);
      }
      let kmDiff = odo > prevOdo ? round2(odo - prevOdo) : 0;
      // منع حساب الكفاءة بمسافة صفر
      let efficiency = kmDiff > 0 && ltrs > 0 ? round2(kmDiff / ltrs) : null;

      // ربط السجل بالرحلة النشطة تلقائياً إذا لم يتم إرسالها صراحة
      let resolvedTripId = tripId && isValidUuid(tripId) ? tripId : null;
      if (!resolvedTripId) {
        const activeTrip = await client.query(
          `SELECT id FROM fleet_driver_trips WHERE van_id = $1 AND company_id = $2 AND status = 'IN_ROUTE' ORDER BY actual_start_at DESC LIMIT 1`,
          [vanId, companyId]
        );
        if (activeTrip.rows[0]) {
          resolvedTripId = activeTrip.rows[0].id;
        }
      }

      // التحقق من رصيد عهدة السائق إذا كان الدفع عهدة سائق
      if (paymentMethod === 'DRIVER_CUSTODY') {
        const currentCustody = Number(van.driver_custody_balance || 0);
        if (currentCustody < totalAmt) {
          throw new Error(`INSUFFICIENT_DRIVER_CUSTODY: رصيد عهدة السائق غير كافٍ لتغطية فاتورة الوقود. المتاح: ${currentCustody} ج.م، المطلوب: ${totalAmt} ج.م.`);
        }
        await client.query(
          `UPDATE van_warehouses SET driver_custody_balance = driver_custody_balance - $1 WHERE id = $2 AND company_id = $3`,
          [totalAmt, vanId, companyId]
        );
      }

      const resInsert = await client.query(
        `INSERT INTO fleet_fuel_logs (
           company_id, branch_id, van_id, driver_id, trip_id,
           offline_client_id, log_date, odometer_km, liters, unit_price, total_amount,
           fuel_station, fuel_card_number, previous_odometer_km,
           km_since_last_refuel, fuel_efficiency_km_per_liter, payment_method
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         RETURNING *`,
        [
          companyId,
          van.branch_id,
          vanId,
          van.salesman_id,
          resolvedTripId,
          cleanOfflineId,
          effectiveDate,
          odo,
          ltrs,
          price,
          totalAmt,
          fuelStation ? String(fuelStation).trim() : 'محطة وقود وطنية',
          fuelCardNumber ? String(fuelCardNumber).trim() : null,
          prevOdo,
          kmDiff,
          efficiency,
          paymentMethod
        ]
      );

      // تحديث عداد المركبة
      if (odo > Number(van.current_odometer_km)) {
        await client.query(
          `UPDATE van_warehouses SET current_odometer_km = $1 WHERE id = $2 AND company_id = $3`,
          [odo, vanId, companyId]
        );
      }

      return { isDuplicate: false, record: resInsert.rows[0] };
    });

    if (fuelRecord.isDuplicate) {
      return res.status(200).json({
        success: true,
        isDuplicate: true,
        message: 'تم استرجاع سجل التزود بالوقود المسجل مسبقاً (Idempotent replay).',
        fuelLog: fuelRecord.record
      });
    }

    res.status(201).json({
      success: true,
      isDuplicate: false,
      message: 'تم تسجيل التزود بالوقود واحتساب مؤشر الكفاءة بنجاح.',
      fuelLog: fuelRecord.record
    });
  } catch (err: any) {
    return fleetErrorResponse(res, err);
  }
};

// ----------------------------------------------------------------------------
// 9. تسجيل صيانة دورية أو عمرة وتعيين موعد الصيانة القادمة
// ----------------------------------------------------------------------------
export const recordFleetMaintenance = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    vanId,
    serviceType,
    serviceDate,
    odometerKm,
    nextServiceOdometerKm,
    serviceCenter,
    invoiceRef,
    partsCost = 0,
    laborCost = 0,
    notes
  } = req.body || {};

  if (!vanId || !isValidUuid(vanId)) {
    return res.status(400).json({ error: 'معرّف المركبة غير صالح.' });
  }

  const odo = Number(odometerKm);
  if (!Number.isFinite(odo) || odo < 0) return res.status(400).json({ error: 'قراءة العداد الحالية غير صالحة.' });

  const pCost = round2(Number(partsCost));
  const lCost = round2(Number(laborCost));
  const totalCost = round2(pCost + lCost);

  const validServices = [
    'OIL_CHANGE', 'TIRES_ROTATION_REPLACE', 'BRAKES',
    'ENGINE_TUNEUP', 'PERIODIC_10K', 'PERIODIC_40K',
    'ELECTRICAL', 'EMERGENCY_BREAKDOWN'
  ];
  if (!validServices.includes(serviceType)) {
    return res.status(400).json({ error: 'نوع الصيانة أو الخدمة غير مدعوم.' });
  }

  const sDate = serviceDate && isValidIsoDate(serviceDate) ? serviceDate : new Date().toISOString().slice(0, 10);
  const nextOdo = nextServiceOdometerKm ? Number(nextServiceOdometerKm) : odo + (serviceType === 'OIL_CHANGE' ? 5000 : 10000);

  try {
    const maintenance = await withTenantTransaction(companyId, async (client) => {
      const vanRes = await client.query(
        `SELECT id, branch_id, plate_number, van_code, current_odometer_km FROM van_warehouses WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [vanId, companyId]
      );
      if (!vanRes.rows[0]) throw new Error('VEHICLE_NOT_FOUND: المركبة غير مسجلة.');
      const van = vanRes.rows[0];

      const sNum = `SRV-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

      // ترحيل قيد محاسبي لصيانة المركبة إذا كانت التكلفة > 0
      let jeId: string | null = null;
      if (totalCost > 0) {
        const je = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: van.branch_id,
          userId: user.userId || user.id || '',
          entryNumber: `JE-SRV-${sNum}`,
          entryDate: sDate,
          sourceModule: 'FLEET',
          sourceReference: sNum,
          description: `إثبات صيانة أسطول #${sNum} (${serviceType}) - سيارة ${van.plate_number}`,
          lines: [
            {
              accountCode: '5301',
              debit: totalCost,
              credit: 0,
              note: `صيانة دورية (${serviceType}) لسيارة ${van.plate_number} - مركز ${serviceCenter || 'خدمة معتمد'}`
            },
            {
              accountCode: '1101',
              debit: 0,
              credit: totalCost,
              note: `سداد تكلفة صيانة سيارة ${van.plate_number} - فاتورة #${invoiceRef || sNum}`
            }
          ]
        });
        jeId = je.id;
      }

      const resInsert = await client.query(
        `INSERT INTO fleet_maintenance_records (
           company_id, branch_id, van_id, service_number, service_type,
           service_date, odometer_km, next_service_odometer_km, service_center,
           invoice_ref, parts_cost, labor_cost, status, journal_entry_id,
           notes, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'COMPLETED', $13, $14, $15)
         RETURNING *`,
        [
          companyId,
          van.branch_id,
          vanId,
          sNum,
          serviceType,
          sDate,
          odo,
          nextOdo,
          serviceCenter ? String(serviceCenter).trim() : null,
          invoiceRef ? String(invoiceRef).trim() : null,
          pCost,
          lCost,
          jeId,
          notes ? String(notes).trim() : null,
          user.id
        ]
      );

      // تحديث عداد المركبة إذا كانت قراءة الصيانة أحدث
      if (odo > Number(van.current_odometer_km)) {
        await client.query(
          `UPDATE van_warehouses SET current_odometer_km = $1 WHERE id = $2 AND company_id = $3`,
          [odo, vanId, companyId]
        );
      }

      return resInsert.rows[0];
    });

    res.status(201).json({
      message: 'تم تسجيل الصيانة وتعيين موعد الصيانة القادمة وترحيل القيد بنجاح.',
      maintenance
    });
  } catch (err: any) {
    return fleetErrorResponse(res, err);
  }
};

// ----------------------------------------------------------------------------
// 10. تسجيل نقطة تتبع GPS الميدانية (GPS Ping Waypoint)
// ----------------------------------------------------------------------------
export const logGpsPing = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const { vanId, tripId, latitude, longitude, speedKmh, batteryLevel, activityType } = req.body || {};

  if (!vanId || !isValidUuid(vanId)) {
    return res.status(400).json({ error: 'معرّف المركبة غير صالح.' });
  }
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'إحداثيات GPS غير صالحة.' });
  }

  try {
    const resInsert = await queryWithTenant(
      companyId,
      `INSERT INTO fleet_gps_pings (
         company_id, van_id, driver_id, trip_id,
         latitude, longitude, speed_kmh, battery_level, activity_type
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, recorded_at`,
      [
        companyId,
        vanId,
        user.id,
        tripId && isValidUuid(tripId) ? tripId : null,
        lat,
        lng,
        speedKmh !== undefined ? Number(speedKmh) : null,
        batteryLevel !== undefined ? Number(batteryLevel) : null,
        activityType || 'IN_TRANSIT'
      ]
    );

    res.status(201).json({
      message: 'تم تسجيل إحداثية الـ GPS بنجاح.',
      pingId: resInsert.rows[0].id,
      recordedAt: resInsert.rows[0].recorded_at
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر حفظ إحداثية GPS: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// ----------------------------------------------------------------------------
// 11. استعراض رحلات السائقين والمسارات الميدانية
// ----------------------------------------------------------------------------
export const listDriverTrips = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { vanId, status, limit = 50, includeArchived } = req.query;

  try {
    let query = `
      SELECT t.id, t.trip_number, t.route_name, t.actual_start_at, t.actual_end_at,
             t.start_odometer_km, t.end_odometer_km, t.total_distance_km,
             t.status, t.start_lat, t.start_lng, t.end_lat, t.end_lng, t.notes,
             v.id AS van_id, v.van_code, v.plate_number,
             e.id AS driver_id, e.full_name AS driver_name,
             lo.order_number AS loading_order_number
      FROM fleet_driver_trips t
      JOIN van_warehouses v ON v.id = t.van_id
      JOIN employees e ON e.id = t.driver_id
      LEFT JOIN van_loading_orders lo ON lo.id = t.loading_order_id
      WHERE t.company_id = $1
    `;
    const params: any[] = [companyId];
    if (includeArchived !== 'true') {
      query += ` AND (t.is_archived IS NULL OR t.is_archived = false)`;
    }
    if (vanId && isValidUuid(String(vanId))) {
      params.push(vanId);
      query += ` AND t.van_id = $${params.length}`;
    }
    if (status && typeof status === 'string') {
      params.push(status.toUpperCase());
      query += ` AND t.status = $${params.length}`;
    }
    query += ` ORDER BY COALESCE(t.actual_start_at, t.created_at) DESC LIMIT $${params.length + 1}`;
    params.push(Math.min(Number(limit) || 50, 100));

    const result = await queryWithTenant(companyId, query, params);
    res.json({ totalTrips: result.rowCount, trips: result.rows });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب رحلات السائقين: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// 11.ب استعراض مسار الرحلة الجغرافي ونقاط التتبع (GPS Route & Waypoints)
// ----------------------------------------------------------------------------
export const getTripGpsRoute = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { tripId } = req.params;

  if (!tripId || !isValidUuid(tripId)) {
    return res.status(400).json({ error: 'معرّف الرحلة غير صالح.' });
  }

  try {
    const tripRes = await queryWithTenant(
      companyId,
      `SELECT t.id, t.trip_number, t.route_name, t.actual_start_at, t.actual_end_at,
              t.start_odometer_km, t.end_odometer_km, t.total_distance_km,
              t.status, t.start_lat, t.start_lng, t.end_lat, t.end_lng, t.notes,
              v.id AS van_id, v.van_code, v.plate_number,
              e.id AS driver_id, e.full_name AS driver_name
       FROM fleet_driver_trips t
       JOIN van_warehouses v ON v.id = t.van_id
       JOIN employees e ON e.id = t.driver_id
       WHERE t.company_id = $1 AND t.id = $2`,
      [companyId, tripId]
    );

    const requestId = req.headers['x-request-id'] || (res.locals as any)?.requestId || crypto.randomUUID();
    if (tripRes.rows.length === 0) {
      return res.status(404).json({
        code: 'TRIP_NOT_FOUND',
        field: 'tripId',
        message: 'الرحلة غير موجودة أو غير تابعة للمنشأة.',
        error: 'الرحلة غير موجودة أو غير تابعة للمنشأة.',
        requestId
      });
    }

    const trip = tripRes.rows[0];

    const pingsRes = await queryWithTenant(
      companyId,
      `SELECT id, latitude, longitude, speed_kmh, battery_level, activity_type, recorded_at
       FROM fleet_gps_pings
       WHERE company_id = $1 AND trip_id = $2
       ORDER BY recorded_at ASC`,
      [companyId, tripId]
    );

    res.json({
      trip,
      totalPings: pingsRes.rowCount,
      pings: pingsRes.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب مسار الرحلة الجغرافي: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// 12. استعراض مصاريف وعُهد الطريق للسائقين
// ----------------------------------------------------------------------------
export const listDriverExpenses = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { vanId, status, limit = 50 } = req.query;

  try {
    let query = `
      SELECT ex.id, ex.expense_number, ex.expense_type,
             ex.amount, ex.receipt_number, ex.vendor_name,
             ex.receipt_photo_url, ex.latitude, ex.longitude,
             ex.payment_source, ex.status, ex.approved_at,
             ex.offline_client_id, ex.notes, ex.created_at,
             v.id AS van_id, v.van_code, v.plate_number,
             e.id AS driver_id, e.full_name AS driver_name,
             je.entry_number AS journal_entry_number
      FROM fleet_driver_expenses ex
      JOIN van_warehouses v ON v.id = ex.van_id
      JOIN employees e ON e.id = ex.driver_id
      LEFT JOIN journal_entries je ON je.id = ex.journal_entry_id
      WHERE ex.company_id = $1
    `;
    const params: any[] = [companyId];
    if (vanId && isValidUuid(String(vanId))) {
      params.push(vanId);
      query += ` AND ex.van_id = $${params.length}`;
    }
    if (status && typeof status === 'string') {
      params.push(status.toUpperCase());
      query += ` AND ex.status = $${params.length}`;
    }
    query += ` ORDER BY ex.created_at DESC LIMIT $${params.length + 1}`;
    params.push(Math.min(Number(limit) || 50, 100));

    const result = await queryWithTenant(companyId, query, params);
    res.json({ totalExpenses: result.rowCount, expenses: result.rows });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب مصاريف السائقين: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// 13. استعراض سجلات تموين الوقود ومعدلات الاستهلاك
// ----------------------------------------------------------------------------
export const listFleetFuelLogs = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { vanId, limit = 50, includeArchived } = req.query;

  try {
    let query = `
      SELECT fl.id, fl.log_date, fl.odometer_km, fl.liters, fl.unit_price,
             fl.total_amount, fl.fuel_station, fl.payment_method,
             fl.previous_odometer_km, fl.km_since_last_refuel, fl.fuel_efficiency_km_per_liter,
             v.id AS van_id, v.van_code, v.plate_number,
             e.id AS driver_id, e.full_name AS driver_name,
             je.entry_number AS journal_entry_number
      FROM fleet_fuel_logs fl
      JOIN van_warehouses v ON v.id = fl.van_id
      JOIN employees e ON e.id = fl.driver_id
      LEFT JOIN journal_entries je ON je.id = fl.journal_entry_id
      WHERE fl.company_id = $1
    `;
    const params: any[] = [companyId];
    if (includeArchived !== 'true') {
      query += ` AND (fl.is_archived IS NULL OR fl.is_archived = false)`;
    }
    if (vanId && isValidUuid(String(vanId))) {
      params.push(vanId);
      query += ` AND fl.van_id = $${params.length}`;
    }
    query += ` ORDER BY fl.log_date DESC, fl.created_at DESC LIMIT $${params.length + 1}`;
    params.push(Math.min(Number(limit) || 50, 100));

    const result = await queryWithTenant(companyId, query, params);
    res.json({ totalFuelLogs: result.rowCount, fuelLogs: result.rows });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب سجلات الوقود: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// 14. استعراض سجلات الصيانة والإصلاحات الدورية
// ----------------------------------------------------------------------------
export const listFleetMaintenance = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { vanId, limit = 50 } = req.query;

  try {
    let query = `
      SELECT mr.id, mr.service_number, mr.service_date, mr.service_type,
             mr.odometer_km, mr.next_service_odometer_km, mr.parts_cost,
             mr.labor_cost, mr.total_cost, mr.service_center,
             mr.invoice_ref, mr.status, mr.notes,
             v.id AS van_id, v.van_code, v.plate_number,
             e.full_name AS driver_name,
             je.entry_number AS journal_entry_number
      FROM fleet_maintenance_records mr
      JOIN van_warehouses v ON v.id = mr.van_id
      JOIN employees e ON e.id = v.salesman_id
      LEFT JOIN journal_entries je ON je.id = mr.journal_entry_id
      WHERE mr.company_id = $1
    `;
    const params: any[] = [companyId];
    if (vanId && isValidUuid(String(vanId))) {
      params.push(vanId);
      query += ` AND mr.van_id = $${params.length}`;
    }
    query += ` ORDER BY mr.service_date DESC, mr.created_at DESC LIMIT $${params.length + 1}`;
    params.push(Math.min(Number(limit) || 50, 100));

    const result = await queryWithTenant(companyId, query, params);
    res.json({ totalRecords: result.rowCount, maintenanceRecords: result.rows });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب سجلات الصيانة: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// 15. ملخص مؤشرات الأسطول والرحلات والمصاريف
// ----------------------------------------------------------------------------
export const getFleetDashboardSummary = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  if (user.roleCode === 'SALESMAN' || user.roleCode === 'DRIVER') {
    return res.status(403).json({
      code: 'FORBIDDEN_FLEET_SUMMARY',
      error: 'غير مصرح: ملخص إدارة الأسطول العام وتكاليف الوقود مخصص للإدارة والمدير المالي فقط.'
    });
  }

  try {
    const [vehiclesRes, activeTripsRes, pendingExpensesRes, fuelMonthRes, alertsRes] = await Promise.all([
      queryWithTenant(companyId, `SELECT COUNT(*) AS count, COALESCE(SUM(driver_custody_balance), 0) AS total_custody FROM van_warehouses WHERE company_id = $1`, [companyId]),
      queryWithTenant(companyId, `SELECT COUNT(*) AS count FROM fleet_driver_trips WHERE company_id = $1 AND status = 'IN_ROUTE'`, [companyId]),
      queryWithTenant(companyId, `SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total_pending FROM fleet_driver_expenses WHERE company_id = $1 AND status = 'PENDING_APPROVAL'`, [companyId]),
      queryWithTenant(companyId, `SELECT COALESCE(SUM(total_amount), 0) AS monthly_fuel_cost, COALESCE(AVG(fuel_efficiency_km_per_liter), 0) AS avg_efficiency FROM fleet_fuel_logs WHERE company_id = $1 AND log_date >= date_trunc('month', CURRENT_DATE)`, [companyId]),
      queryWithTenant(companyId, `SELECT COUNT(*) AS count FROM van_warehouses WHERE company_id = $1 AND (license_expiry_date <= CURRENT_DATE + INTERVAL '30 days' OR inspection_expiry_date <= CURRENT_DATE + INTERVAL '30 days')`, [companyId])
    ]);

    res.json({
      totalVehicles: parseInt(vehiclesRes.rows[0].count, 10),
      totalDriverCustody: round2(parseFloat(vehiclesRes.rows[0].total_custody)),
      activeTripsCount: parseInt(activeTripsRes.rows[0].count, 10),
      pendingExpensesCount: parseInt(pendingExpensesRes.rows[0].count, 10),
      pendingExpensesAmount: round2(parseFloat(pendingExpensesRes.rows[0].total_pending)),
      monthlyFuelCost: round2(parseFloat(fuelMonthRes.rows[0].monthly_fuel_cost)),
      avgFuelEfficiencyKmPerLiter: round2(parseFloat(fuelMonthRes.rows[0].avg_efficiency)),
      complianceAlertsCount: parseInt(alertsRes.rows[0].count, 10)
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب ملخص الأسطول: ' + err.message });
  }
};

// ----------------------------------------------------------------------------
// 16. أرشفة سجل الرحلة (Soft-Delete Driver Trip)
// ----------------------------------------------------------------------------
export const archiveFleetTrip = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const tripId = req.params.tripId;

  if (!isValidUuid(tripId)) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'معرّف الرحلة غير صالح.' });
  }

  if (!['ADMIN', 'OWNER', 'CFO', 'LOGISTICS_MANAGER'].includes(user.roleCode)) {
    return res.status(403).json({
      code: 'FORBIDDEN_INSUFFICIENT_PRIVILEGES',
      error: 'غير مصرح: أرشفة أو إلغاء سجلات الرحلات مقيدة بمدير النظام والمسؤولين فقط.'
    });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const tripRes = await client.query(
        `SELECT * FROM fleet_driver_trips WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [tripId, companyId]
      );
      if (!tripRes.rows[0]) {
        throw new Error('TRIP_NOT_FOUND: الرحلة غير موجودة أو تم حذفها بالفعل.');
      }
      const trip = tripRes.rows[0];
      if (trip.is_archived) {
        return { message: 'الرحلة مؤرشفة بالفعل مسبقاً.', tripId: trip.id };
      }

      await client.query(
        `UPDATE fleet_driver_trips 
         SET is_archived = true, 
             archived_at = CURRENT_TIMESTAMP, 
             archived_by = $1,
             status = CASE WHEN status = 'IN_ROUTE' THEN 'CANCELLED' ELSE status END
         WHERE id = $2 AND company_id = $3`,
        [user.userId, tripId, companyId]
      );

      await writeAuditLog(client, {
        companyId,
        userId: user.userId,
        userName: user.fullName || user.username,
        roleName: user.roleCode,
        moduleName: 'FLEET_LOGISTICS',
        actionType: 'ARCHIVE_TRIP',
        details: { tripId, tripNumber: trip.trip_number, previousStatus: trip.status }
      });

      return { success: true, message: 'تم أرشفة سجل الرحلة بنجاح.', tripId };
    });

    res.json(result);
  } catch (err: any) {
    const isTripNotFound = Boolean(err.message?.includes('TRIP_NOT_FOUND'));
    const requestId = (res.locals as any)?.requestId || req.headers?.['x-request-id'] || crypto.randomUUID();
    const safeMsg = !isTripNotFound && process.env.NODE_ENV === 'production'
      ? 'حدث خطأ داخلي أثناء أرشفة سجل الرحلة.'
      : err.message;
    res.status(isTripNotFound ? 404 : 500).json({
      code: isTripNotFound ? 'TRIP_NOT_FOUND' : 'INTERNAL_SERVER_ERROR',
      field: isTripNotFound ? 'tripId' : null,
      message: safeMsg,
      error: safeMsg,
      requestId
    });
  }
};

// ----------------------------------------------------------------------------
// 17. أرشفة سجل تموين الوقود وعكس الأثر المحاسبي (Soft-Delete Fuel Log & Reverse JE)
// ----------------------------------------------------------------------------
export const archiveFleetFuelLog = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const fuelId = req.params.fuelId;

  if (!isValidUuid(fuelId)) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'معرّف سجل الوقود غير صالح.' });
  }

  if (!['ADMIN', 'OWNER', 'CFO', 'LOGISTICS_MANAGER'].includes(user.roleCode)) {
    return res.status(403).json({
      code: 'FORBIDDEN_INSUFFICIENT_PRIVILEGES',
      error: 'غير مصرح: أرشفة أو إلغاء سجلات الوقود مقيدة بمدير النظام والمسؤولين فقط.'
    });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const fuelRes = await client.query(
        `SELECT * FROM fleet_fuel_logs WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [fuelId, companyId]
      );
      if (!fuelRes.rows[0]) {
        throw new Error('FUEL_LOG_NOT_FOUND: سجل الوقود غير موجود أو تم حذفه مسبقاً.');
      }
      const fuel = fuelRes.rows[0];
      if (fuel.is_archived) {
        return { message: 'سجل الوقود مؤرشف بالفعل مسبقاً.', fuelId: fuel.id };
      }

      await client.query(
        `UPDATE fleet_fuel_logs 
         SET is_archived = true, 
             archived_at = CURRENT_TIMESTAMP, 
             archived_by = $1
         WHERE id = $2 AND company_id = $3`,
        [user.userId, fuelId, companyId]
      );

      if (fuel.payment_method === 'DRIVER_CUSTODY' && fuel.total_amount > 0) {
        await client.query(
          `UPDATE van_warehouses 
           SET driver_custody_balance = driver_custody_balance + $1,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2 AND company_id = $3`,
          [fuel.total_amount, fuel.van_id, companyId]
        );
      }

      let reversalResult: any = null;
      if (fuel.journal_entry_id) {
        reversalResult = await reverseJournalEntry(client, {
          companyId,
          branchId: fuel.branch_id || user.branchId,
          userId: user.userId,
          originalEntryIdOrNumber: fuel.journal_entry_id,
          reason: `إلغاء وأرشفة قيد سجل الوقود رقم ${fuel.id} - تسوية عكسية آلية`
        });
      }

      await writeAuditLog(client, {
        companyId,
        userId: user.userId,
        userName: user.fullName || user.username,
        roleName: user.roleCode,
        moduleName: 'FLEET_LOGISTICS',
        actionType: 'ARCHIVE_FUEL_LOG',
        details: {
          fuelId,
          vanId: fuel.van_id,
          liters: fuel.liters,
          totalAmount: fuel.total_amount,
          reversalEntryId: reversalResult?.reversalJournalEntry?.id || null,
          reversalEntryNumber: reversalResult?.reversalJournalEntry?.entry_number || null
        }
      });

      return {
        success: true,
        message: 'تم أرشفة سجل الوقود بنجاح وتسوية الأثر المحاسبي والعهدة.',
        fuelId,
        reversalJournalEntry: reversalResult?.reversalJournalEntry?.entry_number || null
      };
    });

    res.json(result);
  } catch (err: any) {
    const isFuelNotFound = Boolean(err.message?.includes('FUEL_LOG_NOT_FOUND'));
    const requestId = (res.locals as any)?.requestId || req.headers?.['x-request-id'] || crypto.randomUUID();
    const safeMsg = !isFuelNotFound && process.env.NODE_ENV === 'production'
      ? 'حدث خطأ داخلي أثناء أرشفة سجل الوقود.'
      : err.message;
    res.status(isFuelNotFound ? 404 : 500).json({
      code: isFuelNotFound ? 'FUEL_LOG_NOT_FOUND' : 'INTERNAL_SERVER_ERROR',
      field: isFuelNotFound ? 'fuelId' : null,
      message: safeMsg,
      error: safeMsg,
      requestId
    });
  }
};
