import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

// 1. جلب قائمة الشيكات وحافظة أوراق القبض والدفع مع مؤشرات الأداء والتحليلات
export const listPdcCheques = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const direction = req.query.direction as string; // 'RECEIVABLE' | 'PAYABLE'
  const status = req.query.status as string;       // 'UNDER_COLLECTION' | 'COLLECTED' | 'BOUNCED' | 'CANCELLED'
  const search = (req.query.search as string || '').trim();

  try {
    let sql = `
      SELECT 
        cc.*,
        p.name_ar AS partner_name,
        p.code AS partner_code,
        je_init.entry_number AS initial_journal_entry_number,
        je_clear.entry_number AS clearing_journal_entry_number,
        je_bounce.entry_number AS bounce_journal_entry_number
      FROM commercial_checks cc
      LEFT JOIN partners p ON p.id = cc.partner_id
      LEFT JOIN journal_entries je_init ON je_init.id = cc.journal_entry_id
      LEFT JOIN journal_entries je_clear ON je_clear.id = cc.clearing_journal_entry_id
      LEFT JOIN journal_entries je_bounce ON je_bounce.id = cc.bounce_journal_entry_id
      WHERE cc.company_id = $1
    `;
    const params: any[] = [companyId];
    let paramIndex = 2;

    if (direction) {
      sql += ` AND cc.check_direction = $${paramIndex++}`;
      params.push(direction);
    }

    if (status) {
      sql += ` AND cc.status = $${paramIndex++}`;
      params.push(status);
    }

    if (search) {
      sql += ` AND (
        cc.check_number ILIKE $${paramIndex} OR
        cc.bank_name ILIKE $${paramIndex} OR
        cc.drawer_name ILIKE $${paramIndex} OR
        p.name_ar ILIKE $${paramIndex}
      )`;
      params.push(`%${search}%`);
      paramIndex++;
    }

    sql += ` ORDER BY cc.due_date ASC, cc.created_at DESC`;

    const result = await queryWithTenant(companyId, sql, params);
    const checks = result.rows;

    // حساب مؤشرات الأداء والرقابة المالية (Portfolio KPI Analytics)
    const today = new Date().toISOString().slice(0, 10);
    const in7Days = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    let receivableTotal = 0;
    let payableTotal = 0;
    let receivableUnderCollection = 0;
    let payablePending = 0;
    let receivableCollected = 0;
    let payableCleared = 0;
    let bouncedCount = 0;
    let bouncedTotal = 0;
    let dueThisWeekCount = 0;
    let overdueCount = 0;

    for (let i = 0; i < checks.length; i++) {
      const c = checks[i];
      const amt = Number(c.amount || 0);
      const isRec = c.check_direction === 'RECEIVABLE';
      const isUnder = c.status === 'UNDER_COLLECTION';
      const isColl = c.status === 'COLLECTED';
      const isBounced = c.status === 'BOUNCED';
      const dueDateStr = c.due_date ? new Date(c.due_date).toISOString().slice(0, 10) : '';

      if (isRec) {
        receivableTotal += amt;
        if (isUnder) receivableUnderCollection += amt;
        if (isColl) receivableCollected += amt;
      } else {
        payableTotal += amt;
        if (isUnder) payablePending += amt;
        if (isColl) payableCleared += amt;
      }

      if (isBounced) {
        bouncedCount++;
        bouncedTotal += amt;
      }

      if (isUnder) {
        if (dueDateStr < today) {
          overdueCount++;
        } else if (dueDateStr >= today && dueDateStr <= in7Days) {
          dueThisWeekCount++;
        }
      }
    }

    res.json({
      success: true,
      checks,
      kpis: {
        totalChecksCount: checks.length,
        receivableTotal: round2(receivableTotal),
        payableTotal: round2(payableTotal),
        receivableUnderCollection: round2(receivableUnderCollection),
        receivableCollected: round2(receivableCollected),
        payablePending: round2(payablePending),
        payableCleared: round2(payableCleared),
        bouncedCount,
        bouncedTotal: round2(bouncedTotal),
        dueThisWeekCount,
        overdueCount
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب حافظة الشيكات: ' + err.message });
  }
};

// 2. تسجيل ورقة تجارية جديدة بالحافظة مع الترحيل المحاسبي الفوري
export const createPdcCheque = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = user.branchId;

  const {
    checkDirection = 'RECEIVABLE',
    checkNumber,
    bankName,
    drawerName,
    partnerId,
    amount,
    issueDate = new Date().toISOString().slice(0, 10),
    dueDate,
    depositBankAccountCode = '1102',
    notes
  } = req.body;

  if (!checkNumber || !bankName || !amount || !dueDate) {
    return res.status(400).json({
      error: 'بيانات الشيك غير مكتملة (رقم الشيك، اسم البنك، القيمة، وتاريخ الاستحقاق حقول إجبارية).'
    });
  }

  const numAmount = round2(Number(amount));
  if (numAmount <= 0) {
    return res.status(400).json({ error: 'قيمة الشيك يجب أن تكون أكبر من صفر.' });
  }

  try {
    // التحقق من عدم تكرار نفس رقم الشيك لنفس البنك والشركة
    const dupCheck = await queryWithTenant(
      companyId,
      `SELECT id FROM commercial_checks WHERE company_id = $1 AND check_number = $2 AND bank_name = $3`,
      [companyId, String(checkNumber).trim(), String(bankName).trim()]
    );
    if (dupCheck.rows.length > 0) {
      return res.status(400).json({ error: `الشيك رقم (${checkNumber}) مسجل مسبقاً بنفس البنك (${bankName}).` });
    }

    const result = await withTenantTransaction(companyId, async (client) => {
      // جلب اسم الشريك التجاري إن وجد أو ربطه بالشريك الافتراضي لضمان تكامل الأستاذ المساعد
      let partnerName = drawerName || '';
      let resolvedPartnerId = partnerId || null;
      if (resolvedPartnerId) {
        const partnerRes = await client.query(`SELECT name_ar FROM partners WHERE id = $1 AND company_id = $2`, [resolvedPartnerId, companyId]);
        if (partnerRes.rows.length > 0) {
          partnerName = partnerRes.rows[0].name_ar;
        }
      } else {
        const fallbackPartner = await client.query(
          `SELECT id, name_ar FROM partners WHERE company_id = $1 AND partner_type = $2 ORDER BY created_at ASC LIMIT 1`,
          [companyId, checkDirection === 'RECEIVABLE' ? 'CUSTOMER' : 'SUPPLIER']
        );
        if (fallbackPartner.rows.length > 0) {
          resolvedPartnerId = fallbackPartner.rows[0].id;
          if (!partnerName) partnerName = fallbackPartner.rows[0].name_ar;
        }
      }

      // توليد رقم قيد اليومية الافتتاحي
      const jeNumber = `JE-CHQ-${Date.now().toString().slice(-6)}`;
      const isReceivable = checkDirection === 'RECEIVABLE';

      // إعداد سطور القيد المتوازن
      // للوارد: مدين 1105 (أوراق قبض) / دائن 1103 (العملاء)
      // للصادر: مدين 2101 (الموردون) / دائن 2109 (أوراق دفع)
      const lines = isReceivable
        ? [
            { accountCode: '1105', debit: numAmount, credit: 0, note: `استلام ورقة قبض شيك رقم (${checkNumber}) بنك (${bankName})` },
            { accountCode: '1103', debit: 0, credit: numAmount, note: `إثبات سداد عميل بشيك تحت التحصيل (${partnerName})` }
          ]
        : [
            { accountCode: '2101', debit: numAmount, credit: 0, note: `سداد مستحقات مورد بشيك مؤجل (${partnerName})` },
            { accountCode: '2109', debit: 0, credit: numAmount, note: `إصدار ورقة دفع شيك رقم (${checkNumber}) بنك (${bankName})` }
          ];

      const description = isReceivable
        ? `استلام ورقة قبض شيك رقم (${checkNumber}) بنك (${bankName}) من (${partnerName || 'عميل'}) استحقاق (${dueDate})`
        : `إصدار ورقة دفع شيك رقم (${checkNumber}) بنك (${bankName}) للمستفيد (${partnerName || 'مورد'}) استحقاق (${dueDate})`;

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'COMMERCIAL_CHECKS',
        sourceReference: String(checkNumber),
        description,
        lines
      });

      // إدراج الشيك في الحافظة
      const insRes = await client.query(
        `INSERT INTO commercial_checks 
         (company_id, branch_id, check_direction, check_number, bank_name, drawer_name, partner_id, amount, issue_date, due_date, status, journal_entry_id, deposit_bank_account_code, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'UNDER_COLLECTION', $11, $12, $13, $14)
         RETURNING *`,
        [
          companyId,
          branchId,
          checkDirection,
          String(checkNumber).trim(),
          String(bankName).trim(),
          drawerName || null,
          resolvedPartnerId || null,
          numAmount,
          issueDate,
          dueDate,
          je.id,
          depositBankAccountCode,
          notes || null,
          user.userId
        ]
      );

      const savedCheck = insRes.rows[0];

      if (resolvedPartnerId) {
        // تحديث رصيد الشريك التجاري (العملاء أو الموردين) لضمان التطابق التام مع قيود أوراق القبض والدفع
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance - $1, 2) WHERE id = $2 AND company_id = $3`,
          [numAmount, resolvedPartnerId, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId,
        userId: user.userId,
        userName: user.fullName || 'أمين الخزينة',
        roleName: user.roleCode || 'USER',
        actionType: isReceivable ? 'RECEIVABLE_CHECK_REGISTERED' : 'PAYABLE_CHECK_REGISTERED',
        moduleName: 'COMMERCIAL_CHECKS',
        entityReference: String(savedCheck.id),
        details: JSON.stringify({
          checkNumber,
          bankName,
          amount: numAmount,
          dueDate,
          journalEntryNumber: je.entryNumber
        })
      });

      return { check: savedCheck, journalEntry: je };
    });

    res.status(201).json({
      success: true,
      message: 'تم تسجيل الشيك في الحافظة وترحيل القيد المحاسبي بنجاح.',
      check: result.check,
      journalEntry: result.journalEntry
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر تسجيل الشيك: ' + err.message });
  }
};

// 3. تحصيل الشيك الوارد أو صرف الشيك الصادر في البنك (PDC Clearance & Collection)
export const collectOrClearPdcCheque = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = user.branchId;
  const checkId = req.params.id;

  const {
    clearingDate = new Date().toISOString().slice(0, 10),
    bankAccountCode = '1102',
    notes
  } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // جلب الشيك والتحقق من حالته
      const checkRes = await client.query(
        `SELECT cc.*, p.name_ar as partner_name
         FROM commercial_checks cc
         LEFT JOIN partners p ON p.id = cc.partner_id
         WHERE cc.company_id = $1 AND cc.id = $2
         FOR UPDATE OF cc`,
        [companyId, checkId]
      );

      if (checkRes.rows.length === 0) {
        throw new Error('الشيك غير موجود.');
      }

      const check = checkRes.rows[0];
      if (check.status === 'COLLECTED') {
        throw new Error('الشيك محصّل/مصروف مسبقاً.');
      }
      if (check.status === 'CANCELLED') {
        throw new Error('لا يمكن تحصيل شيك ملغي.');
      }

      const numAmount = Number(check.amount);
      const isReceivable = check.check_direction === 'RECEIVABLE';
      const jeNumber = `JE-CLR-${Date.now().toString().slice(-6)}`;

      // إعداد سطور القيد المحاسبي للتحصيل/الصرف
      // للوارد: مدين 1102 (البنك) / دائن 1105 (أوراق قبض)
      // للصادر: مدين 2109 (أوراق دفع) / دائن 1102 (البنك)
      const lines = isReceivable
        ? [
            { accountCode: bankAccountCode, debit: numAmount, credit: 0, note: `إيداع وتحصيل شيك ورقة قبض رقم (${check.check_number})` },
            { accountCode: '1105', debit: 0, credit: numAmount, note: `إقفال ورقة القبض بعد تمام التحصيل البنكي` }
          ]
        : [
            { accountCode: '2109', debit: numAmount, credit: 0, note: `إقفال ورقة الدفع بعد الصرف الفعلي من البنك` },
            { accountCode: bankAccountCode, debit: 0, credit: numAmount, note: `صرف شيك صادر للمورد رقم (${check.check_number}) من حساب البنك` }
          ];

      const description = isReceivable
        ? `تحصيل وإيداع شيك ورقة قبض رقم (${check.check_number}) بنك (${check.bank_name}) بحساب الشركة البنكي`
        : `صرف شيك ورقة دفع رقم (${check.check_number}) بنك (${check.bank_name}) من حساب الشركة البنكي للمستفيد (${check.partner_name || check.drawer_name || 'المورد'})`;

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'COMMERCIAL_CHECKS',
        sourceReference: String(check.check_number),
        description,
        lines
      });

      // تحديث حالة الشيك
      const updRes = await client.query(
        `UPDATE commercial_checks
         SET status = 'COLLECTED',
             collection_date = $1,
             clearing_journal_entry_id = $2,
             deposit_bank_account_code = $3,
             notes = CASE WHEN $4::text IS NOT NULL THEN COALESCE(notes || E'\n', '') || $4 ELSE notes END
         WHERE company_id = $5 AND id = $6
         RETURNING *`,
        [clearingDate, je.id, bankAccountCode, notes || null, companyId, checkId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId,
        userId: user.userId,
        userName: user.fullName || 'أمين الخزينة',
        roleName: user.roleCode || 'USER',
        actionType: isReceivable ? 'CHECK_COLLECTED' : 'CHECK_CLEARED',
        moduleName: 'COMMERCIAL_CHECKS',
        entityReference: String(checkId),
        details: JSON.stringify({
          checkNumber: check.check_number,
          amount: numAmount,
          clearingJournalNumber: je.entryNumber
        })
      });

      return { check: updRes.rows[0], journalEntry: je };
    });

    res.json({
      success: true,
      message: 'تم تحصيل/صرف الشيك وتحديث أرصدة البنك وترحيل القيد بنجاح.',
      check: result.check,
      journalEntry: result.journalEntry
    });
  } catch (err: any) {
    const status = err.statusCode || (err.message?.includes('مسبقاً') ? 409 : 500);
    res.status(status).json({ error: 'تعذر تحصيل أو صرف الشيك: ' + err.message });
  }
};

// 4. إثبات ارتداد الشيك وإعادة إثبات المديونية (PDC Bounce & Reversal Engine)
export const bouncePdcCheque = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = user.branchId;
  const checkId = req.params.id;

  const {
    bounceDate = new Date().toISOString().slice(0, 10),
    rejectionReason = 'عدم كفاية الرصيد',
    bounceFee = 0,
    notes
  } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const checkRes = await client.query(
        `SELECT cc.*, p.name_ar as partner_name
         FROM commercial_checks cc
         LEFT JOIN partners p ON p.id = cc.partner_id
         WHERE cc.company_id = $1 AND cc.id = $2
         FOR UPDATE OF cc`,
        [companyId, checkId]
      );

      if (checkRes.rows.length === 0) {
        throw new Error('الشيك غير موجود.');
      }

      const check = checkRes.rows[0];
      if (check.status === 'BOUNCED') {
        throw new Error('الشيك مرتد بالفعل.');
      }
      if (check.status === 'CANCELLED') {
        throw new Error('لا يمكن ارتداد شيك ملغي.');
      }

      const numAmount = Number(check.amount);
      const numFee = round2(Number(bounceFee || 0));
      const isReceivable = check.check_direction === 'RECEIVABLE';
      const wasCollected = check.status === 'COLLECTED';
      const jeNumber = `JE-BNC-${Date.now().toString().slice(-6)}`;

      // إعداد قيود ارتداد الشيك:
      // للوارد:
      // إذا كان تحت التحصيل: مدين 1103 (العملاء - إعادة المديونية) / دائن 1105 (أوراق قبض)
      // إذا كان محصلاً: مدين 1103 (العملاء) / دائن 1102 (البنك - خصم المبلغ المسترد)
      // وإذا كان هناك عمولة رفض بنكية: مدين 5103 (مصروفات بنكية) / دائن 1102 (البنك)
      const lines: any[] = [];

      if (isReceivable) {
        lines.push({
          accountCode: '1103',
          debit: numAmount,
          credit: 0,
          note: `إعادة إثبات مديونية العميل (${check.partner_name || check.drawer_name || 'عميل'}) لارتداد الشيك رقم (${check.check_number})`
        });
        lines.push({
          accountCode: wasCollected ? (check.deposit_bank_account_code || '1102') : '1105',
          debit: 0,
          credit: numAmount,
          note: wasCollected ? 'خصم قيمة الشيك المرتد من رصيد البنك' : 'إقفال ورقة القبض المرتدة'
        });

        if (numFee > 0) {
          lines.push({ accountCode: '5103', debit: numFee, credit: 0, note: `عمولة ومصروفات رفض بنكية للشيك (${check.check_number})` });
          lines.push({ accountCode: check.deposit_bank_account_code || '1102', debit: 0, credit: numFee, note: `خصم عمولة الرفض من حساب البنك` });
        }
      } else {
        // للصادر:
        // مدين 2109 (أوراق دفع) أو 1102 (البنك) / دائن 2101 (الموردون - إعادة الالتزام)
        lines.push({
          accountCode: wasCollected ? (check.deposit_bank_account_code || '1102') : '2109',
          debit: numAmount,
          credit: 0,
          note: `إلغاء أثر صرف الشيك رقم (${check.check_number}) لارتداده`
        });
        lines.push({
          accountCode: '2101',
          debit: 0,
          credit: numAmount,
          note: `إعادة إثبات مستحقات المورد (${check.partner_name || 'مورد'}) لارتداد الشيك الصادر`
        });
      }

      const description = `إثبات ارتداد شيك رقم (${check.check_number}) بنك (${check.bank_name}) - سبب الرفض: (${rejectionReason}) وإعادة قيد المستحقات`;

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'COMMERCIAL_CHECKS',
        sourceReference: String(check.check_number),
        description,
        lines
      });

      // تحديث حالة الشيك
      const updRes = await client.query(
        `UPDATE commercial_checks
         SET status = 'BOUNCED',
             bounce_journal_entry_id = $1,
             rejection_reason = $2,
             bounce_fee = $3,
             notes = CASE WHEN $4::text IS NOT NULL THEN COALESCE(notes || E'\n', '') || $4 ELSE notes END
         WHERE company_id = $5 AND id = $6
         RETURNING *`,
        [je.id, rejectionReason, numFee, notes || null, companyId, checkId]
      );

      if (check.partner_id) {
        // إعادة إثبات المديونية / الالتزام على الشريك التجاري بعد ارتداد الشيك
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2) WHERE id = $2 AND company_id = $3`,
          [numAmount, check.partner_id, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId,
        userId: user.userId,
        userName: user.fullName || 'أمين الخزينة',
        roleName: user.roleCode || 'USER',
        actionType: 'CHECK_BOUNCED',
        moduleName: 'COMMERCIAL_CHECKS',
        entityReference: String(checkId),
        details: JSON.stringify({
          checkNumber: check.check_number,
          amount: numAmount,
          rejectionReason,
          bounceFee: numFee,
          bounceJournalNumber: je.entryNumber
        })
      });

      return { check: updRes.rows[0], journalEntry: je };
    });

    res.json({
      success: true,
      message: 'تم إثبات ارتداد الشيك وإعادة قيد المديونية بنجاح.',
      check: result.check,
      journalEntry: result.journalEntry
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر إثبات ارتداد الشيك: ' + err.message });
  }
};

// 5. إلغاء الشيك التجاري (Cancel PDC Cheque)
export const cancelPdcCheque = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = user.branchId;
  const checkId = req.params.id;
  const { cancelReason = 'إلغاء بناء على طلب الطرفين' } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const checkRes = await client.query(
        `SELECT cc.*, p.name_ar as partner_name
         FROM commercial_checks cc
         LEFT JOIN partners p ON p.id = cc.partner_id
         WHERE cc.company_id = $1 AND cc.id = $2
         FOR UPDATE OF cc`,
        [companyId, checkId]
      );

      if (checkRes.rows.length === 0) throw new Error('الشيك غير موجود.');
      const check = checkRes.rows[0];

      if (check.status !== 'UNDER_COLLECTION') {
        throw new Error('لا يمكن إلغاء الشيك إلا إذا كان بحالة برسم التحصيل/معلق.');
      }

      const numAmount = Number(check.amount);
      const isReceivable = check.check_direction === 'RECEIVABLE';
      const jeNumber = `JE-CNL-${Date.now().toString().slice(-6)}`;

      // قيد عكسي للقيد الافتتاحي
      const lines = isReceivable
        ? [
            { accountCode: '1103', debit: numAmount, credit: 0, note: `إلغاء استلام ورقة القبض وإعادة المديونية` },
            { accountCode: '1105', debit: 0, credit: numAmount, note: `إلغاء ورقة القبض رقم (${check.check_number})` }
          ]
        : [
            { accountCode: '2109', debit: numAmount, credit: 0, note: `إلغاء ورقة الدفع رقم (${check.check_number})` },
            { accountCode: '2101', debit: 0, credit: numAmount, note: `إلغاء سداد المورد وإعادة الالتزام` }
          ];

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'COMMERCIAL_CHECKS',
        sourceReference: String(check.check_number),
        description: `إلغاء الشيك التجاري رقم (${check.check_number}) - سبب: (${cancelReason})`,
        lines
      });

      const updRes = await client.query(
        `UPDATE commercial_checks
         SET status = 'CANCELLED',
             notes = COALESCE(notes || E'\n', '') || 'تم الإلغاء: ' || $1
         WHERE company_id = $2 AND id = $3
         RETURNING *`,
        [cancelReason, companyId, checkId]
      );

      if (check.partner_id) {
        // إعادة إثبات الرصيد على الشريك التجاري بعد إلغاء الشيك المعلق
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2) WHERE id = $2 AND company_id = $3`,
          [numAmount, check.partner_id, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId,
        userId: user.userId,
        userName: user.fullName || 'أمين الخزينة',
        roleName: user.roleCode || 'USER',
        actionType: 'CHECK_CANCELLED',
        moduleName: 'COMMERCIAL_CHECKS',
        entityReference: String(checkId),
        details: JSON.stringify({ checkNumber: check.check_number, cancelReason })
      });

      return { check: updRes.rows[0], journalEntry: je };
    });

    res.json({
      success: true,
      message: 'تم إلغاء الشيك وعكس القيد المحاسبي بنجاح.',
      check: result.check,
      journalEntry: result.journalEntry
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر إلغاء الشيك: ' + err.message });
  }
};

