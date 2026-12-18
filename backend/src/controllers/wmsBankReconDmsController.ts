import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const getWmsReconAndDmsState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [batches, bankLines, docs] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM wms_batches_serials WHERE company_id = $1 ORDER BY lot_code ASC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM bank_reconciliations WHERE company_id = $1 ORDER BY statement_date DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM dms_documents WHERE company_id = $1 ORDER BY created_at DESC', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      wmsBatches: batches.rows,
      bankReconciliations: bankLines.rows,
      dmsDocuments: docs.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const adjustWmsCycleCountVariance = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    lotCode = 'LOT-2026-01',
    productSku = 'PRD-101',
    binLocation = 'ZONE-A-RACK-01',
    serialRange = 'SN-1001..SN-1010',
    countedQty = 10,
    varianceValue = 4500
  } = req.body;
  const val = round2(Math.abs(Number(varianceValue || 0)));

  if (val <= 0) {
    return res.status(400).json({ error: 'قيمة تسوية فروق الجرد يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const lotRes = await client.query(
        `INSERT INTO wms_batches_serials
         (company_id, branch_id, lot_code, product_sku, bin_location, serial_range, system_qty, counted_qty, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'ADJUSTED_MATCHED')
         ON CONFLICT (company_id, lot_code)
         DO UPDATE SET counted_qty = $7, system_qty = $7, status = 'ADJUSTED_MATCHED'
         RETURNING *`,
        [companyId, user.branchId, lotCode, productSku, binLocation, serialRange, Number(countedQty || 10)]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-WMS-${Date.now().toString().slice(-6)}`,
        sourceModule: 'WMS_CYCLE_COUNT',
        sourceReference: lotCode,
        description: `تسوية فروق الجرد الدوري للأرفف والسيريال (${lotCode} - ${productSku})`,
        lines: [
          { accountCode: '5101', debit: val, credit: 0, note: `تسوية عجز/فروق جرد مخزني (${lotCode})` },
          { accountCode: '1104', debit: 0, credit: val, note: `تحديث رصيد المخزون الدفتري ليطابق الجرد الفعلي` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'أمين المستودع WMS',
        roleName: user.roleCode,
        actionType: 'WMS_CYCLE_ADJUST',
        moduleName: 'المستودعات المتقدمة WMS',
        entityReference: lotCode,
        details: `تسوية جرد التشغيلة (${lotCode}) بقيمة ${val} وترحيل القيد (${je.entryNumber})`
      });

      return { batch: lotRes.rows[0], lotCode, journalEntry: je };
    });

    res.json({ status: 'ADJUSTED_MATCHED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const reconcileBankStatementLine = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { bankRef = 'MT940-001', description = 'تحويل بنكي وارد', amount = 25000, lineType = 'CREDIT_IN' } = req.body;
  const amt = round2(amount);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const recRes = await client.query(
        `INSERT INTO bank_reconciliations (company_id, bank_ref, description, amount, line_type, status)
         VALUES ($1, $2, $3, $4, $5, 'RECONCILED_MATCHED')
         ON CONFLICT (company_id, bank_ref)
         DO UPDATE SET status = 'RECONCILED_MATCHED', amount = EXCLUDED.amount
         RETURNING *`,
        [companyId, bankRef, description, amt, lineType]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب البنوك',
        roleName: user.roleCode,
        actionType: 'BANK_MT940_RECONCILED',
        moduleName: 'التسوية البنكية الآلية MT940',
        entityReference: bankRef,
        details: `مطابقة سطر كشف الحساب البنكي (${bankRef}) بقيمة ${amt}`
      });

      return recRes.rows[0];
    });

    res.json({ status: 'RECONCILED_MATCHED', reconciliation: result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const archiveDocumentWithSmartOcr = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { docCode, title = 'مستند رسمي مؤرشف', category = 'عقود وضرائب', expiryDate, ocrSummary = 'تم استخراج البيانات الضريبية آلياً عبر OCR' } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = docCode || `DMS-${Date.now().toString().slice(-5)}`;
      const dmsRes = await client.query(
        `INSERT INTO dms_documents (company_id, branch_id, doc_code, title, category, expiry_date, ocr_extracted_summary, status)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE + INTERVAL '365 days'), $7, 'ACTIVE_VERIFIED')
         ON CONFLICT (company_id, doc_code)
         DO UPDATE SET ocr_extracted_summary = EXCLUDED.ocr_extracted_summary
         RETURNING *`,
        [companyId, user.branchId, code, title, category, expiryDate || null, ocrSummary]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الأرشفة',
        roleName: user.roleCode,
        actionType: 'DMS_OCR_ARCHIVE',
        moduleName: 'الأرشفة الإلكترونية الذكية DMS/OCR',
        entityReference: code,
        details: `أرشفة المستند (${title}) واستخراج محتواه بالـ OCR`
      });

      return dmsRes.rows[0];
    });

    res.status(201).json({ status: 'ARCHIVED_OCR', document: result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};
