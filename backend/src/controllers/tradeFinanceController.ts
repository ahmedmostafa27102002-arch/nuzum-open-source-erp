// ============================================================================
// Nuzum Cloud ERP v4.0 - Trade Finance & Letters of Credit / Bank Guarantees Controller
// REST Endpoints for Bank Guarantees (LG), Letters of Credit (LC) & Trade Exposure
// ============================================================================

import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import {
  calculateBankGuaranteeMargin,
  buildBankGuaranteeIssuanceJournal,
  buildBankGuaranteeReleaseJournal,
  buildBankGuaranteeLiquidationJournal,
  buildLcIssuanceJournal,
  buildLcLandedCostCapitalizationJournal,
  calculateLgExpiryStatus
} from '../services/tradeFinanceService';

/**
 * استعراض خطابات الضمان البنكية (Bank Guarantees)
 */
export async function listBankGuarantees(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { status, lgType, issuingBank } = req.query;

  try {
    let sql = `
      SELECT lg.*, b.name_ar as branch_name, u.full_name as created_by_name
      FROM trade_finance_bank_guarantees lg
      LEFT JOIN branches b ON b.id = lg.branch_id
      LEFT JOIN users u ON u.id = lg.created_by
      WHERE lg.company_id = $1
    `;
    const params: any[] = [companyId];

    if (status) {
      params.push(status);
      sql += ` AND lg.status = $${params.length}`;
    }
    if (lgType) {
      params.push(lgType);
      sql += ` AND lg.lg_type = $${params.length}`;
    }
    if (issuingBank) {
      params.push(issuingBank);
      sql += ` AND lg.issuing_bank = $${params.length}`;
    }

    sql += ` ORDER BY lg.expiry_date ASC, lg.created_at DESC`;

    const r = await queryWithTenant(companyId, sql, params);
    const enriched = r.rows.map((row: any) => {
      const expStatus = calculateLgExpiryStatus(row.expiry_date);
      return {
        ...row,
        daysRemaining: expStatus.daysRemaining,
        isExpired: expStatus.isExpired,
        isExpiringSoon: expStatus.isExpiringSoon,
        expiryBadgeLabel: expStatus.badgeLabel
      };
    });

    return res.status(200).json({ success: true, count: enriched.length, data: enriched });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب خطابات الضمان.' });
  }
}

/**
 * إصدار خطاب ضمان بنكي جديد وحجز الغطاء والعمولة محاسبياً
 */
export async function issueBankGuarantee(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    lgNumber,
    issuingBank,
    beneficiaryName,
    projectContractRef = '',
    lgType = 'PERFORMANCE_BOND',
    currency = 'EGP',
    lgAmount,
    cashMarginPct = 10,
    bankCommission = 0,
    issueDate = new Date().toISOString().slice(0, 10),
    expiryDate,
    creditAccountCode = '1102',
    notes = ''
  } = req.body;

  if (!lgNumber || !issuingBank || !beneficiaryName || !lgAmount || !expiryDate) {
    return res.status(400).json({
      success: false,
      error: 'رقم الخطاب، البنك المصدر، المستفيد، القيمة، وتاريخ الانتهاء حقول إلزامية.'
    });
  }

  try {
    const marginCalc = calculateBankGuaranteeMargin(lgAmount, cashMarginPct, bankCommission);

    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. التحقق من عدم تكرار رقم الخطاب
      const chk = await client.query(
        `SELECT id FROM trade_finance_bank_guarantees WHERE company_id = $1 AND lg_number = $2`,
        [companyId, String(lgNumber).trim()]
      );
      if (chk.rows.length > 0) {
        throw new Error(`خطاب الضمان رقم (${lgNumber}) مسجل مسبقاً.`);
      }

      // 2. توليد وترحيل القيد المحاسبي المتوازن لحجز الغطاء والعمولة
      const lines = buildBankGuaranteeIssuanceJournal(
        lgNumber,
        beneficiaryName,
        marginCalc.cashMarginAmount,
        marginCalc.bankCommission,
        creditAccountCode
      );

      const jeNumber = `JE-LG-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'BANK_GUARANTEE_ISSUANCE',
        sourceReference: String(lgNumber),
        description: `إصدار خطاب ضمان بنكي (${lgNumber}) لصالح (${beneficiaryName}) - حجز غطاء نقدي بنسبة ${marginCalc.cashMarginPct}%`,
        lines
      });

      // 3. إدراج سجل خطاب الضمان
      const insRes = await client.query(
        `INSERT INTO trade_finance_bank_guarantees
          (company_id, branch_id, lg_number, issuing_bank, beneficiary_name, project_contract_ref,
           lg_type, currency, lg_amount, cash_margin_pct, cash_margin_amount, bank_commission,
           issue_date, expiry_date, status, issuance_journal_entry_id, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'ISSUED', $15, $16, $17)
         RETURNING *`,
        [
          companyId, user.branchId, String(lgNumber).trim(), issuingBank, beneficiaryName,
          projectContractRef, lgType, currency, marginCalc.lgAmount, marginCalc.cashMarginPct,
          marginCalc.cashMarginAmount, marginCalc.bankCommission, issueDate, expiryDate,
          je.id, notes, user.userId
        ]
      );

      return {
        bankGuarantee: insRes.rows[0],
        journalEntry: je,
        marginCalculation: marginCalc
      };
    });

    return res.status(201).json({
      success: true,
      message: `تم بنجاح إصدار خطاب الضمان رقم (${lgNumber}) وترحيل قيد حجز الغطاء والعمولة.`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في إصدار خطاب الضمان.' });
  }
}

/**
 * الإفراج واسترداد خطاب الضمان المنتهي وإعادة الغطاء للبنك
 */
export async function releaseBankGuarantee(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;
  const { debitAccountCode = '1102' } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const lgRes = await client.query(
        `SELECT * FROM trade_finance_bank_guarantees WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );

      if (lgRes.rows.length === 0) {
        throw new Error('خطاب الضمان غير موجود.');
      }

      const lg = lgRes.rows[0];
      if (lg.status === 'RELEASED_RETURNED') {
        throw new Error('خطاب الضمان مفرج عنه ومسترد مسبقاً.');
      }
      if (lg.status === 'LIQUIDATED_CONFISCATED') {
        throw new Error('لا يمكن الإفراج عن خطاب ضمان تم تسييله ومصادرته.');
      }

      const margin = Number(lg.cash_margin_amount || 0);
      let je = null;

      // ترحيل قيد استرداد الغطاء النقدي إن وجد
      if (margin > 0) {
        const lines = buildBankGuaranteeReleaseJournal(lg.lg_number, margin, debitAccountCode);
        const jeNumber = `JE-LGR-${Date.now().toString().slice(-6)}`;
        je = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: lg.branch_id || user.branchId,
          userId: user.userId,
          entryNumber: jeNumber,
          sourceModule: 'BANK_GUARANTEE_RELEASE',
          sourceReference: String(lg.lg_number),
          description: `إفراج واسترداد الغطاء النقدي لخطاب الضمان المنتهي (${lg.lg_number}) لصالح (${lg.beneficiary_name})`,
          lines
        });
      }

      const updRes = await client.query(
        `UPDATE trade_finance_bank_guarantees
         SET status = 'RELEASED_RETURNED',
             release_journal_entry_id = $1
         WHERE id = $2 AND company_id = $3
         RETURNING *`,
        [je ? je.id : null, id, companyId]
      );

      return {
        bankGuarantee: updRes.rows[0],
        journalEntry: je,
        returnedMarginAmount: margin
      };
    });

    return res.status(200).json({
      success: true,
      message: `تم بنجاح الإفراج عن خطاب الضمان واسترداد الغطاء النقدي (${result.returnedMarginAmount} ج.م) في الحساب البنكي.`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في الإفراج عن خطاب الضمان.' });
  }
}

/**
 * تسييل ومصادرة خطاب الضمان لصالح المستفيد وإثبات الخسائر
 */
export async function liquidateBankGuarantee(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;
  const { bankAccountCode = '1102' } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const lgRes = await client.query(
        `SELECT * FROM trade_finance_bank_guarantees WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );

      if (lgRes.rows.length === 0) {
        throw new Error('خطاب الضمان غير موجود.');
      }

      const lg = lgRes.rows[0];
      if (lg.status !== 'ISSUED' && lg.status !== 'RENEWED') {
        throw new Error('لا يمكن تسييل خطاب ضمان بحالته الحالية.');
      }

      const lgAmt = Number(lg.lg_amount);
      const margin = Number(lg.cash_margin_amount || 0);

      const lines = buildBankGuaranteeLiquidationJournal(lg.lg_number, lgAmt, margin, bankAccountCode);
      const jeNumber = `JE-LGL-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: lg.branch_id || user.branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'BANK_GUARANTEE_LIQUIDATION',
        sourceReference: String(lg.lg_number),
        description: `إثبات تسييل ومصادرة خطاب الضمان (${lg.lg_number}) لصالح (${lg.beneficiary_name}) وإثبات الخسارة`,
        lines
      });

      const updRes = await client.query(
        `UPDATE trade_finance_bank_guarantees
         SET status = 'LIQUIDATED_CONFISCATED',
             release_journal_entry_id = $1
         WHERE id = $2 AND company_id = $3
         RETURNING *`,
        [je.id, id, companyId]
      );

      return {
        bankGuarantee: updRes.rows[0],
        journalEntry: je,
        liquidatedAmount: lgAmt
      };
    });

    return res.status(200).json({
      success: true,
      message: `تم إثبات تسييل خطاب الضمان (${result.bankGuarantee.lg_number}) وترحيل قيد خسائر المصادرة.`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في تسييل خطاب الضمان.' });
  }
}

/**
 * استعراض الاعتمادات المستندية
 */
export async function listLettersOfCredit(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { currentStage } = req.query;

  try {
    let sql = `
      SELECT lc.*, b.name_ar as branch_name, u.full_name as created_by_name
      FROM trade_finance_lc_lifecycle lc
      LEFT JOIN branches b ON b.id = lc.branch_id
      LEFT JOIN users u ON u.id = lc.created_by
      WHERE lc.company_id = $1
    `;
    const params: any[] = [companyId];

    if (currentStage) {
      params.push(currentStage);
      sql += ` AND lc.current_stage = $${params.length}`;
    }

    sql += ` ORDER BY lc.created_at DESC`;

    const r = await queryWithTenant(companyId, sql, params);
    return res.status(200).json({ success: true, count: r.rows.length, data: r.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب الاعتمادات المستندية.' });
  }
}

/**
 * فتح وإصدار اعتماد مستندي جديد
 */
export async function issueLetterOfCredit(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    lcNumber,
    lcType = 'IMPORT_SIGHT',
    foreignPartnerName,
    issuingBank,
    currency = 'USD',
    exchangeRate = 50.00,
    foreignFobAmount,
    cashMarginPct = 20,
    bankCommission = 0,
    creditAccountCode = '1102'
  } = req.body;

  if (!lcNumber || !foreignPartnerName || !issuingBank || !foreignFobAmount) {
    return res.status(400).json({
      success: false,
      error: 'رقم الاعتماد، الشريك الدولي، البنك المصدر، ومبلغ الفاتورة حقول إلزامية.'
    });
  }

  try {
    const rate = Number(exchangeRate || 1.0);
    const foreignFob = round2(Number(foreignFobAmount));
    const fobEgp = round2(foreignFob * rate);
    const marginAmount = round2(fobEgp * (Number(cashMarginPct || 0) / 100));
    const commission = round2(Number(bankCommission || 0));

    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. ترحيل قيد حجز غطاء وعمولة فتح الاعتماد
      const lines = buildLcIssuanceJournal(lcNumber, marginAmount, commission, creditAccountCode);
      const jeNumber = `JE-LCO-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'LETTER_OF_CREDIT_OPENING',
        sourceReference: String(lcNumber),
        description: `فتح اعتماد مستندي استيرادي (${lcNumber}) للمورد (${foreignPartnerName}) بقيمة ${foreignFob} ${currency}`,
        lines
      });

      // 2. إدراج الاعتماد في السجل
      const insRes = await client.query(
        `INSERT INTO trade_finance_lc_lifecycle
          (company_id, branch_id, lc_number, lc_type, foreign_partner_name, issuing_bank,
           currency, exchange_rate, foreign_fob_amount, fob_amount_egp, cash_margin_amount,
           bank_commission, total_landed_cost, current_stage, issuance_journal_entry_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $10, 'ISSUED', $13, $14)
         RETURNING *`,
        [
          companyId, user.branchId, String(lcNumber).trim(), lcType, foreignPartnerName, issuingBank,
          currency, rate, foreignFob, fobEgp, marginAmount, commission, je.id, user.userId
        ]
      );

      return {
        letterOfCredit: insRes.rows[0],
        journalEntry: je,
        fobEgp,
        marginAmount
      };
    });

    return res.status(201).json({
      success: true,
      message: `تم بنجاح فتح الاعتماد المستندي (${lcNumber}) وحجز الغطاء والعمولة.`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في فتح الاعتماد المستندي.' });
  }
}

/**
 * وصول البضائع والتخليص ورسملة تكلفة الاستيراد الكلية (Landed Cost) على المخزون
 */
export async function landAndCloseLetterOfCredit(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;
  const {
    shippingInsuranceCost = 0,
    customsAndTaxesCost = 0,
    inventoryAccountCode = '1104',
    bankAccountCode = '1102'
  } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const lcRes = await client.query(
        `SELECT * FROM trade_finance_lc_lifecycle WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );

      if (lcRes.rows.length === 0) {
        throw new Error('الاعتماد المستندي غير موجود.');
      }

      const lc = lcRes.rows[0];
      if (lc.current_stage === 'SETTLED_CLOSED') {
        throw new Error('تمت رسملة وإقفال هذا الاعتماد المستندي مسبقاً.');
      }

      const fobEgp = Number(lc.fob_amount_egp);
      const freight = round2(Number(shippingInsuranceCost));
      const customs = round2(Number(customsAndTaxesCost));
      const margin = Number(lc.cash_margin_amount || 0);
      const totalLanded = round2(fobEgp + freight + customs);

      // 1. توليد وترحيل قيد رسملة تكلفة الاستيراد الكلية على المخزون
      const lines = buildLcLandedCostCapitalizationJournal(
        lc.lc_number, fobEgp, freight, customs, margin, inventoryAccountCode, bankAccountCode
      );

      const jeNumber = `JE-LCL-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: lc.branch_id || user.branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'LETTER_OF_CREDIT_LANDED',
        sourceReference: String(lc.lc_number),
        description: `رسملة تكلفة الاستيراد الكلية للاعتماد (${lc.lc_number}) على المخزون السلعي (FOB: ${fobEgp} + شحن: ${freight} + جمارك: ${customs})`,
        lines
      });

      // 2. تحديث الاعتماد المستندي
      const updRes = await client.query(
        `UPDATE trade_finance_lc_lifecycle
         SET shipping_insurance_cost = $1,
             customs_and_taxes_cost = $2,
             total_landed_cost = $3,
             current_stage = 'SETTLED_CLOSED',
             landed_journal_entry_id = $4
         WHERE id = $5 AND company_id = $6
         RETURNING *`,
        [freight, customs, totalLanded, je.id, id, companyId]
      );

      return {
        letterOfCredit: updRes.rows[0],
        totalLandedCost: totalLanded,
        journalEntry: je
      };
    });

    return res.status(200).json({
      success: true,
      message: `تمت بنجاح رسملة تكلفة الاستيراد الكلية (${result.totalLandedCost} ج.م) في تكلفة المخزون وإقفال الاعتماد.`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في رسملة تكاليف الاعتماد.' });
  }
}

/**
 * ملخص مؤشرات التمويل التجاري والسيولة المحجوزة والمخاطر
 */
export async function getTradeFinanceSummary(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const [lgRes, lcRes] = await Promise.all([
      queryWithTenant(
        companyId,
        `SELECT 
           COUNT(*) as total_lg_count,
           COUNT(CASE WHEN status IN ('ISSUED', 'RENEWED') THEN 1 END) as active_lg_count,
           COALESCE(SUM(CASE WHEN status IN ('ISSUED', 'RENEWED') THEN lg_amount ELSE 0 END), 0) as total_active_lg_amount,
           COALESCE(SUM(CASE WHEN status IN ('ISSUED', 'RENEWED') THEN cash_margin_amount ELSE 0 END), 0) as total_lg_margins,
           COUNT(CASE WHEN status IN ('ISSUED', 'RENEWED') AND expiry_date <= CURRENT_DATE + INTERVAL '30 day' THEN 1 END) as expiring_soon_lg_count
         FROM trade_finance_bank_guarantees
         WHERE company_id = $1`,
        [companyId]
      ),
      queryWithTenant(
        companyId,
        `SELECT 
           COUNT(*) as total_lc_count,
           COUNT(CASE WHEN current_stage != 'SETTLED_CLOSED' THEN 1 END) as active_lc_count,
           COALESCE(SUM(CASE WHEN current_stage != 'SETTLED_CLOSED' THEN fob_amount_egp ELSE 0 END), 0) as total_active_lc_amount,
           COALESCE(SUM(CASE WHEN current_stage != 'SETTLED_CLOSED' THEN cash_margin_amount ELSE 0 END), 0) as total_lc_margins
         FROM trade_finance_lc_lifecycle
         WHERE company_id = $1`,
        [companyId]
      )
    ]);

    const lg = lgRes.rows[0] || {};
    const lc = lcRes.rows[0] || {};

    const totalHeldMargins = round2(Number(lg.total_lg_margins || 0) + Number(lc.total_lc_margins || 0));
    const totalExposure = round2(Number(lg.total_active_lg_amount || 0) + Number(lc.total_active_lc_amount || 0));

    return res.status(200).json({
      success: true,
      data: {
        totalExposureLiability: totalExposure,
        totalHeldCashMargins: totalHeldMargins,
        bankGuarantees: {
          activeCount: Number(lg.active_lg_count || 0),
          activeAmount: Number(lg.total_active_lg_amount || 0),
          cashMarginsHeld: Number(lg.total_lg_margins || 0),
          expiringSoonCount: Number(lg.expiring_soon_lg_count || 0)
        },
        lettersOfCredit: {
          activeCount: Number(lc.active_lc_count || 0),
          activeAmount: Number(lc.total_active_lc_amount || 0),
          cashMarginsHeld: Number(lc.total_lc_margins || 0)
        }
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب ملخص التمويل التجاري.' });
  }
}

