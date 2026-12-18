import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const getLgLegalLoyaltyAndEsgState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [lgs, cases, wallets] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM letters_of_guarantee WHERE company_id = $1 ORDER BY expiry_date ASC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM legal_cases_litigation WHERE company_id = $1 ORDER BY next_hearing_date ASC NULLS LAST', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM customer_loyalty_wallets WHERE company_id = $1 ORDER BY points_balance DESC', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      lettersOfGuarantee: lgs.rows,
      legalCases: cases.rows,
      loyaltyWallets: wallets.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const releaseLetterOfGuaranteeMargin = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    lgCode = 'LG-2026-301',
    lgType = 'خطاب ضمان نهائي',
    projectOrTender = 'مناقصة توريد وتجهيز',
    issuingBank = 'البنك التجاري الدولي',
    cashMarginAmount = 36000
  } = req.body;
  const amt = round2(cashMarginAmount);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة الغطاء النقدي لخطاب الضمان يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const lgRes = await client.query(
        `INSERT INTO letters_of_guarantee
         (company_id, lg_code, lg_type, project_or_tender, issuing_bank, lg_amount, cash_margin_pct, cash_margin_amount, expiry_date, status)
         VALUES ($1, $2, $3, $4, $5, $6, 20.00, $7, CURRENT_DATE + INTERVAL '180 days', 'RELEASED_RETURNED')
         ON CONFLICT (company_id, lg_code)
         DO UPDATE SET status = 'RELEASED_RETURNED', cash_margin_amount = EXCLUDED.cash_margin_amount
         RETURNING *`,
        [companyId, lgCode, lgType, projectOrTender, issuingBank, round2(amt * 5), amt]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-LG-${Date.now().toString().slice(-6)}`,
        sourceModule: 'LETTERS_OF_GUARANTEE',
        sourceReference: lgCode,
        description: `رد وتسييل الغطاء النقدي لخطاب الضمان البنكي (${lgCode} - ${issuingBank}) إلى الحساب الجاري`,
        lines: [
          { accountCode: '1102', debit: amt, credit: 0, note: `إيداع الغطاء النقدي المفرج عنه بالبنك (${lgCode})` },
          { accountCode: '1108', debit: 0, credit: amt, note: `إقفال تأمينات وغطاء خطابات الضمان لدى الغير` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الخزينة والضمانات',
        roleName: user.roleCode,
        actionType: 'LG_MARGIN_RELEASED',
        moduleName: 'خطابات الضمان البنكية LG',
        entityReference: lgCode,
        details: `رد الغطاء النقدي لخطاب الضمان (${lgCode}) بقيمة ${amt} وترحيل القيد (${je.entryNumber})`
      });

      return { lg: lgRes.rows[0], lgCode, releasedMargin: amt, journalEntry: je };
    });

    res.status(201).json({ status: 'RELEASED_RETURNED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const collectLegalCaseJudgment = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    caseCode = 'LAW-2026-01',
    title = 'قضية مطالبة تجارية',
    courtName = 'المحكمة الاقتصادية بالقاهرة',
    legalCounsel = 'المستشار القانوني للشركة',
    disputedParty,
    partnerId,
    claimAmount = 95000
  } = req.body;
  const amt = round2(claimAmount);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة المطالبة المحصلة يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const caseRes = await client.query(
        `INSERT INTO legal_cases_litigation
         (company_id, case_code, title, court_name, claim_amount, legal_counsel, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'COLLECTED_CLOSED')
         ON CONFLICT (company_id, case_code)
         DO UPDATE SET status = 'COLLECTED_CLOSED', claim_amount = EXCLUDED.claim_amount
         RETURNING *`,
        [companyId, caseCode, title, courtName, amt, legalCounsel]
      );

      // فحص وجود عميل مسجل في الأستاذ المساعد قبل المساس بحساب مراقبة العملاء (1103)
      let matchedCustomerId: string | null = null;
      const partyRef = String(partnerId || disputedParty || '').trim();
      if (partyRef) {
        const pRes = await client.query(
          `SELECT id FROM partners
           WHERE company_id = $1 AND partner_type = 'CUSTOMER'
             AND (id::text = $2 OR code = $2 OR name_ar = $2)
           ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
          [companyId, partyRef]
        );
        matchedCustomerId = pRes.rows[0]?.id || null;
      }

      const creditAccount = matchedCustomerId ? '1103' : '4102';
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-LAW-${Date.now().toString().slice(-6)}`,
        sourceModule: 'LEGAL_AFFAIRS',
        sourceReference: caseCode,
        description: `تحصيل حكم قضائي نهائي للقضية (${caseCode} - ${title})`,
        lines: [
          { accountCode: '1102', debit: amt, credit: 0, note: `تحصيل مبلغ الحكم القضائي بالبنك (${caseCode})` },
          {
            accountCode: creditAccount,
            debit: 0,
            credit: amt,
            note: matchedCustomerId
              ? `إقفال المديونية المتنازع عليها قضائياً للعميل (${partyRef})`
              : `إيراد تعويضات وتسويات أحكام قضائية محصلة (${caseCode})`
          }
        ]
      });

      if (matchedCustomerId) {
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance - $1, 2) WHERE id = $2 AND company_id = $3`,
          [amt, matchedCustomerId, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'المستشار القانوني',
        roleName: user.roleCode,
        actionType: 'LEGAL_JUDGMENT_COLLECTED',
        moduleName: 'الشؤون القانونية والقضايا',
        entityReference: caseCode,
        details: `تحصيل مبلغ الحكم القضائي (${caseCode}) بقيمة ${amt}`
      });

      return { legalCase: caseRes.rows[0], caseCode, collectedAmount: amt, journalEntry: je };
    });

    res.status(201).json({ status: 'COLLECTED_CLOSED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const redeemCustomerLoyaltyPoints = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { walletCode = 'VIP-101', customerName = 'عميل مميز', partnerId, cashbackAmount = 2500 } = req.body;
  const amt = round2(cashbackAmount);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة استبدال نقاط الولاء يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const walRes = await client.query(
        `INSERT INTO customer_loyalty_wallets
         (company_id, wallet_code, customer_name, membership_tier, points_balance, cashback_equivalent, status)
         VALUES ($1, $2, $3, 'GOLD_VIP', 0, 0, 'REDEEMED')
         ON CONFLICT (company_id, wallet_code)
         DO UPDATE SET points_balance = 0, cashback_equivalent = 0, status = 'REDEEMED'
         RETURNING *`,
        [companyId, walletCode, customerName]
      );

      let matchedCustomerId: string | null = null;
      const partyRef = String(partnerId || customerName || '').trim();
      if (partyRef) {
        const pRes = await client.query(
          `SELECT id FROM partners
           WHERE company_id = $1 AND partner_type = 'CUSTOMER'
             AND (id::text = $2 OR code = $2 OR name_ar = $2)
           ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
          [companyId, partyRef]
        );
        matchedCustomerId = pRes.rows[0]?.id || null;
      }

      const creditAccount = matchedCustomerId ? '1103' : '1101';
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-LOY-${Date.now().toString().slice(-6)}`,
        sourceModule: 'CUSTOMER_LOYALTY',
        sourceReference: walletCode,
        description: `استبدال نقاط ولاء وكاش باك للعميل (${customerName} - ${walletCode})`,
        lines: [
          { accountCode: '5103', debit: amt, credit: 0, note: `مصروف مكافآت وخصومات نقاط ولاء العملاء (${walletCode})` },
          {
            accountCode: creditAccount,
            debit: 0,
            credit: amt,
            note: matchedCustomerId
              ? `تخفيض رصيد العميل (${customerName}) بقيمة الكاش باك`
              : `صرف نقدي لكاش باك نقاط الولاء (${walletCode})`
          }
        ]
      });

      if (matchedCustomerId) {
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance - $1, 2) WHERE id = $2 AND company_id = $3`,
          [amt, matchedCustomerId, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول علاقات العملاء',
        roleName: user.roleCode,
        actionType: 'LOYALTY_REDEEMED',
        moduleName: 'ولاء العملاء والمكافآت',
        entityReference: walletCode,
        details: `استبدال نقاط ولاء للعميل (${customerName}) بقيمة ${amt}`
      });

      return { wallet: walRes.rows[0], walletCode, redeemedCashback: amt, journalEntry: je };
    });

    res.status(201).json({ status: 'REDEEMED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};
