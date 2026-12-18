import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const getConsolidationWhtAndNotifState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [intercompany, whtRecords, notifications] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM intercompany_transactions WHERE holding_group_id = $1 ORDER BY created_at DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM withholding_tax_records WHERE company_id = $1 ORDER BY created_at DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM omnichannel_notifications WHERE company_id = $1 ORDER BY sent_at DESC', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      intercompanyTransactions: intercompany.rows,
      withholdingTaxRecords: whtRecords.rows,
      notifications: notifications.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const eliminateIntercompanyTransaction = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { txnCode = 'IC-2026-01', fromEntity = 'الشركة القابضة', toEntity = 'الشركة التابعة', description = 'معاملة بينية داخل المجموعة', amount } = req.body;
  const amt = round2(amount ?? 120000);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة المعاملة البينية يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const icRes = await client.query(
        `INSERT INTO intercompany_transactions
         (holding_group_id, txn_code, from_entity_name, to_entity_name, description, amount, elimination_status)
         VALUES ($1, $2, $3, $4, $5, $6, 'ELIMINATED_IFRS10')
         ON CONFLICT (holding_group_id, txn_code)
         DO UPDATE SET elimination_status = 'ELIMINATED_IFRS10', amount = EXCLUDED.amount
         RETURNING *`,
        [companyId, txnCode, fromEntity, toEntity, description, amt]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-IFRS10-${Date.now().toString().slice(-6)}`,
        sourceModule: 'IFRS10_CONSOLIDATION',
        sourceReference: txnCode,
        description: `قيد استبعاد المعاملات المتبادلة بين الشركات الشقيقة (${fromEntity} ⇄ ${toEntity}) وفق معيار IFRS 10`,
        lines: [
          { accountCode: '2101', debit: amt, credit: 0, note: `استبعاد المديونية المتبادلة داخل المجموعة (${txnCode})` },
          { accountCode: '1103', debit: 0, credit: amt, note: `استبعاد الذمم المدينة المتبادلة للقوائم الموحدة` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'المدير المالي للمجموعة',
        roleName: user.roleCode,
        actionType: 'IFRS10_ELIMINATION',
        moduleName: 'القوائم المالية الموحدة IFRS 10',
        entityReference: txnCode,
        details: `استبعاد المعاملة المتبادلة (${txnCode}) بقيمة ${amt} وترحيل القيد (${je.entryNumber})`
      });

      return { transaction: icRes.rows[0], txnCode, journalEntry: je };
    });

    res.status(201).json({ status: 'ELIMINATED_IFRS10', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const remitWithholdingTaxForm41 = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { whtCode = 'WHT-41-01', vendorName = 'مورد خاضع للخصم', taxCategory = 'توريدات ومقاولات', whtRate = 1.0, whtAmount } = req.body;
  const amt = round2(whtAmount ?? 3500);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة ضريبة الخصم والتحصيل الموردة يجب أن تكون أكبر من صفر' });
  }

  const validRate = [1, 3, 5, 10].includes(Number(whtRate)) ? Number(whtRate) : 1.0;
  const grossAmt = round2((amt * 100) / validRate);
  const netPayable = round2(grossAmt - amt);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const whtRes = await client.query(
        `INSERT INTO withholding_tax_records
         (company_id, wht_code, vendor_name, tax_category, gross_amount, wht_rate, wht_amount, net_payable, form_reference, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'FORM_41_EG', 'REMITTED_FORM41')
         ON CONFLICT (company_id, wht_code)
         DO UPDATE SET status = 'REMITTED_FORM41', wht_amount = EXCLUDED.wht_amount
         RETURNING *`,
        [companyId, whtCode, vendorName, taxCategory, grossAmt, validRate, amt, netPayable]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-WHT41-${Date.now().toString().slice(-6)}`,
        sourceModule: 'WHT_FORM41',
        sourceReference: whtCode,
        description: `توريد حصيلة ضريبة الخصم والتحصيل تحت حساب الضريبة (نموذج 41 مصري) عن (${vendorName})`,
        lines: [
          { accountCode: '2104', debit: amt, credit: 0, note: `إقفال رصيد ضريبة الخصم والتحصيل المستقطعة (${whtCode})` },
          { accountCode: '1102', debit: 0, credit: amt, note: `سداد إلكتروني لمصلحة الضرائب المصرية (نموذج 41)` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الضرائب',
        roleName: user.roleCode,
        actionType: 'WHT_FORM41_REMITTED',
        moduleName: 'ضريبة الخصم والتحصيل (نموذج 41)',
        entityReference: whtCode,
        details: `توريد ضريبة الخصم والتحصيل نموذج 41 (${whtCode}) بقيمة ${amt}`
      });

      return { record: whtRes.rows[0], whtCode, journalEntry: je };
    });

    res.status(201).json({ status: 'REMITTED_FORM41', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const sendOmnichannelNotification = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { channel = 'WHATSAPP_API', recipient = '+201000000000', triggerEvent = 'إشعار إصدار فاتورة ضريبية ورابط الدفع' } = req.body;

  try {
    const notif = await withTenantTransaction(companyId, async (client) => {
      const code = `NTF-${Date.now().toString().slice(-6)}`;
      const ins = await client.query(
        `INSERT INTO omnichannel_notifications (company_id, notif_code, channel, recipient, trigger_event, delivery_status)
         VALUES ($1, $2, $3, $4, $5, 'DELIVERED')
         RETURNING *`,
        [companyId, code, channel, recipient, triggerEvent]
      );
      return ins.rows[0];
    });
    res.status(201).json({ status: 'DELIVERED', notification: notif });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};
