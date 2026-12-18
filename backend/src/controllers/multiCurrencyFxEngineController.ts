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

export interface RevaluationItem {
  itemType: 'BANK_ACCOUNT' | 'CUSTOMER_RECEIVABLE' | 'SUPPLIER_PAYABLE';
  accountCode: string;
  accountName: string;
  partnerId?: string | null;
  partnerName?: string | null;
  foreignBalance: number;
  bookRate: number;
  bookLocalAmount: number;
  newRate: number;
  revaluedLocalAmount: number;
  fxDiffAmount: number;
  gainOrLoss: 'GAIN' | 'LOSS' | 'NONE';
}

/**
 * جلب قائمة العملات الأجنبية وأسعار الصرف الحالية والتاريخية
 */
export const listEnterpriseCurrenciesAndRates = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    let currenciesRes = await queryWithTenant(
      companyId,
      `SELECT * FROM currencies_fx WHERE company_id = $1 ORDER BY currency_code ASC`,
      [companyId]
    );

    // إذا لم تكن هناك عملات مهيئة للمستأجر، نقوم بتهيئة العملات القياسية تلقائياً
    if (currenciesRes.rows.length === 0) {
      await withTenantTransaction(companyId, async (client) => {
        const defaults = [
          { code: 'USD', name: 'دولار أمريكي (US Dollar)', symbol: '$', bookRate: 48.50, currentRate: 49.50, buyRate: 49.40, sellRate: 49.60, foreignBalance: 25000 },
          { code: 'EUR', name: 'يورو أوروبي (Euro)', symbol: '€', bookRate: 52.40, currentRate: 53.20, buyRate: 53.10, sellRate: 53.30, foreignBalance: 12000 },
          { code: 'SAR', name: 'ريال سعودي (Saudi Riyal)', symbol: 'ر.س', bookRate: 12.90, currentRate: 13.20, buyRate: 13.15, sellRate: 13.25, foreignBalance: 45000 },
          { code: 'AED', name: 'درهم إماراتي (UAE Dirham)', symbol: 'د.إ', bookRate: 13.20, currentRate: 13.48, buyRate: 13.42, sellRate: 13.52, foreignBalance: 30000 }
        ];

        for (const item of defaults) {
          await client.query(
            `INSERT INTO currencies_fx 
              (company_id, currency_code, currency_name, symbol, book_rate, current_rate, buy_rate, sell_rate, foreign_balance, revalued, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, NOW())
             ON CONFLICT (company_id, currency_code) DO NOTHING`,
            [companyId, item.code, item.name, item.symbol, item.bookRate, item.currentRate, item.buyRate, item.sellRate, item.foreignBalance]
          );
        }
      });

      currenciesRes = await queryWithTenant(
        companyId,
        `SELECT * FROM currencies_fx WHERE company_id = $1 ORDER BY currency_code ASC`,
        [companyId]
      );
    }

    // جلب آخر 10 أسعار صرف مسجلة في التاريخ
    const historyRes = await queryWithTenant(
      companyId,
      `SELECT * FROM currency_exchange_rates_history WHERE company_id = $1 ORDER BY rate_date DESC, created_at DESC LIMIT 10`,
      [companyId]
    );

    // تجميع ملخص الفروق غير المرحلة
    let totalUnrealizedGain = 0;
    let totalUnrealizedLoss = 0;
    let totalForeignBalanceLocal = 0;

    for (const c of currenciesRes.rows) {
      const bookRate = Number(c.book_rate || 1);
      const currentRate = Number(c.current_rate || 1);
      const balance = Number(c.foreign_balance || 0);
      const localVal = round2(balance * currentRate);
      totalForeignBalanceLocal = round2(totalForeignBalanceLocal + localVal);

      if (!c.revalued) {
        const diff = round2((currentRate - bookRate) * balance);
        if (diff > 0) totalUnrealizedGain = round2(totalUnrealizedGain + diff);
        else if (diff < 0) totalUnrealizedLoss = round2(totalUnrealizedLoss + Math.abs(diff));
      }
    }

    res.json({
      companyScope: companyId,
      currencies: currenciesRes.rows,
      recentRateHistory: historyRes.rows,
      summary: {
        totalForeignBalanceLocal,
        totalUnrealizedGain,
        totalUnrealizedLoss,
        netUnrealizedFx: round2(totalUnrealizedGain - totalUnrealizedLoss)
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * تحديث أو إدخال سعر صرف عملة وتسجيله في سجل التاريخ
 */
export const upsertCurrencyExchangeRate = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    currencyCode: rawCode,
    currencyName: rawName,
    symbol: rawSymbol = '$',
    officialRate: rawOfficialRate,
    buyRate: rawBuyRate,
    sellRate: rawSellRate,
    rateDate: rawRateDate,
    source = 'CENTRAL_BANK'
  } = req.body || {};

  const currencyCode = String(rawCode || '').trim().toUpperCase();
  if (!currencyCode || !/^[A-Z]{3,4}$/.test(currencyCode)) {
    return res.status(400).json({ error: 'رمز العملة غير صالح؛ يجب أن يتكون من 3 أو 4 أحرف إنجليزية كبيرة (مثال: USD, SAR).' });
  }

  const officialRate = Number(rawOfficialRate);
  if (!Number.isFinite(officialRate) || officialRate <= 0) {
    return res.status(400).json({ error: 'سعر الصرف الرسمي يجب أن يكون رقماً موجباً أكبر من صفر.' });
  }

  const buyRate = rawBuyRate ? Number(rawBuyRate) : officialRate;
  const sellRate = rawSellRate ? Number(rawSellRate) : officialRate;
  if (!Number.isFinite(buyRate) || buyRate <= 0 || !Number.isFinite(sellRate) || sellRate <= 0) {
    return res.status(400).json({ error: 'أسعار البيع والشراء يجب أن تكون أرقاماً موجبة أكبر من صفر.' });
  }

  const rateDate = String(rawRateDate || new Date().toISOString().slice(0, 10));
  if (!isValidIsoDate(rateDate)) {
    return res.status(400).json({ error: 'تاريخ سعر الصرف غير صالح؛ استخدم صيغة YYYY-MM-DD.' });
  }

  const currencyName = String(rawName || currencyCode).trim().slice(0, 100);
  const symbol = String(rawSymbol || '$').trim().slice(0, 10);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. تحديث أو إدخال العملة في جدول currencies_fx
      const currRes = await client.query(
        `INSERT INTO currencies_fx 
          (company_id, currency_code, currency_name, symbol, book_rate, current_rate, buy_rate, sell_rate, revalued, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, NOW())
         ON CONFLICT (company_id, currency_code)
         DO UPDATE SET 
           currency_name = COALESCE(NULLIF(EXCLUDED.currency_name, ''), currencies_fx.currency_name),
           symbol = EXCLUDED.symbol,
           current_rate = EXCLUDED.current_rate,
           buy_rate = EXCLUDED.buy_rate,
           sell_rate = EXCLUDED.sell_rate,
           revalued = CASE WHEN currencies_fx.book_rate <> EXCLUDED.current_rate THEN FALSE ELSE currencies_fx.revalued END,
           updated_at = NOW()
         RETURNING *`,
        [companyId, currencyCode, currencyName, symbol, round2(officialRate), round2(officialRate), round2(buyRate), round2(sellRate)]
      );

      // 2. تسجيل السعر في جدول التاريخ اليومي
      const histRes = await client.query(
        `INSERT INTO currency_exchange_rates_history 
          (company_id, currency_code, rate_date, official_rate, buy_rate, sell_rate, source, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (company_id, currency_code, rate_date)
         DO UPDATE SET 
           official_rate = EXCLUDED.official_rate,
           buy_rate = EXCLUDED.buy_rate,
           sell_rate = EXCLUDED.sell_rate,
           source = EXCLUDED.source
         RETURNING *`,
        [companyId, currencyCode, rateDate, round2(officialRate), round2(buyRate), round2(sellRate), source, user.userId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الخزينة والعملات',
        roleName: user.roleCode,
        actionType: 'UPDATE_FX_RATE',
        moduleName: 'خزينة العملات الأجنبية FX',
        entityReference: currencyCode,
        details: `تحديث سعر صرف (${currencyCode}) إلى ${officialRate} بتاريخ ${rateDate}`
      });

      return { currency: currRes.rows[0], history: histRes.rows[0] };
    });

    res.status(200).json({ status: 'SUCCESS', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * محاكاة ومعاينة إعادة تقييم العملات الأجنبية قبل ترحيل القيود
 */
export const previewEnterpriseFxRevaluation = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const currencyCode = String(req.query.currencyCode || 'USD').trim().toUpperCase();
  const targetScope = String(req.query.targetScope || 'ALL').trim().toUpperCase() as 'ALL' | 'CASH_BANK' | 'RECEIVABLES' | 'PAYABLES';
  const customNewRate = req.query.newRate ? Number(req.query.newRate) : undefined;
  const revaluationDate = String(req.query.revaluationDate || new Date().toISOString().slice(0, 10));

  if (!isValidIsoDate(revaluationDate)) {
    return res.status(400).json({ error: 'تاريخ إعادة التقييم غير صالح؛ استخدم صيغة YYYY-MM-DD.' });
  }

  try {
    const currRes = await queryWithTenant(
      companyId,
      `SELECT * FROM currencies_fx WHERE company_id = $1 AND currency_code = $2`,
      [companyId, currencyCode]
    );

    if (currRes.rows.length === 0) {
      return res.status(404).json({ error: `العملة المطلوبة (${currencyCode}) غير مسجلة في النظام.` });
    }

    const currency = currRes.rows[0];
    const bookRate = Number(currency.book_rate || 1);
    const newRate = customNewRate !== undefined && Number.isFinite(customNewRate) && customNewRate > 0
      ? Number(customNewRate)
      : Number(currency.current_rate || bookRate);

    const items: RevaluationItem[] = [];

    // 1. حسابات البنوك والخزينة بالعملة الأجنبية
    if (['ALL', 'CASH_BANK'].includes(targetScope)) {
      const foreignBal = Number(currency.foreign_balance || 0);
      if (foreignBal > 0) {
        const bookLocal = round2(foreignBal * bookRate);
        const revaluedLocal = round2(foreignBal * newRate);
        const diff = round2(revaluedLocal - bookLocal);
        const gainOrLoss = diff > 0 ? 'GAIN' : diff < 0 ? 'LOSS' : 'NONE';

        items.push({
          itemType: 'BANK_ACCOUNT',
          accountCode: '1102',
          accountName: `حساب البنك بالعملة الأجنبية (${currencyCode})`,
          foreignBalance: foreignBal,
          bookRate,
          bookLocalAmount: bookLocal,
          newRate,
          revaluedLocalAmount: revaluedLocal,
          fxDiffAmount: Math.abs(diff),
          gainOrLoss
        });
      }
    }

    // 2. أرصدة العملاء والمدينين بالعملة الأجنبية
    if (['ALL', 'RECEIVABLES'].includes(targetScope)) {
      // فحص الفواتير المفتوحة بالعملة الأجنبية
      const invRes = await queryWithTenant(
        companyId,
        `SELECT i.id, i.invoice_number, i.total_amount, i.exchange_rate, p.id AS partner_id, p.name_ar AS partner_name
         FROM invoices i
         JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
         WHERE i.company_id = $1 AND i.currency_code = $2 AND i.invoice_type = 'SALES' AND i.payment_status <> 'PAID'`,
        [companyId, currencyCode]
      );

      for (const inv of invRes.rows) {
        const foreignBal = Number(inv.total_amount || 0);
        const invRate = Number(inv.exchange_rate || bookRate);
        const bookLocal = round2(foreignBal * invRate);
        const revaluedLocal = round2(foreignBal * newRate);
        const diff = round2(revaluedLocal - bookLocal);
        const gainOrLoss = diff > 0 ? 'GAIN' : diff < 0 ? 'LOSS' : 'NONE';

        items.push({
          itemType: 'CUSTOMER_RECEIVABLE',
          accountCode: '1103',
          accountName: `العملاء والمدينون - ${inv.partner_name} (فاتورة ${inv.invoice_number})`,
          partnerId: inv.partner_id,
          partnerName: inv.partner_name,
          foreignBalance: foreignBal,
          bookRate: invRate,
          bookLocalAmount: bookLocal,
          newRate,
          revaluedLocalAmount: revaluedLocal,
          fxDiffAmount: Math.abs(diff),
          gainOrLoss
        });
      }
    }

    // 3. أرصدة الموردين والدائنين بالعملة الأجنبية
    if (['ALL', 'PAYABLES'].includes(targetScope)) {
      const suppRes = await queryWithTenant(
        companyId,
        `SELECT i.id, i.invoice_number, i.total_amount, i.exchange_rate, p.id AS partner_id, p.name_ar AS partner_name
         FROM invoices i
         JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
         WHERE i.company_id = $1 AND i.currency_code = $2 AND i.invoice_type = 'PURCHASE' AND i.payment_status <> 'PAID'`,
        [companyId, currencyCode]
      );

      for (const inv of suppRes.rows) {
        const foreignBal = Number(inv.total_amount || 0);
        const invRate = Number(inv.exchange_rate || bookRate);
        const bookLocal = round2(foreignBal * invRate);
        const revaluedLocal = round2(foreignBal * newRate);
        // بالنسبة للموردين: زيادة السعر تعني زيادة الالتزام المحلي (خسارة)، وانخفاض السعر يعني انخفاض الالتزام (ربح)
        const diff = round2(revaluedLocal - bookLocal);
        const gainOrLoss = diff > 0 ? 'LOSS' : diff < 0 ? 'GAIN' : 'NONE';

        items.push({
          itemType: 'SUPPLIER_PAYABLE',
          accountCode: '2101',
          accountName: `الموردون والدائنون - ${inv.partner_name} (فاتورة توريد ${inv.invoice_number})`,
          partnerId: inv.partner_id,
          partnerName: inv.partner_name,
          foreignBalance: foreignBal,
          bookRate: invRate,
          bookLocalAmount: bookLocal,
          newRate,
          revaluedLocalAmount: revaluedLocal,
          fxDiffAmount: Math.abs(diff),
          gainOrLoss
        });
      }
    }

    let totalForeignBalance = 0;
    let totalUnrealizedGain = 0;
    let totalUnrealizedLoss = 0;

    for (const item of items) {
      totalForeignBalance = round2(totalForeignBalance + item.foreignBalance);
      if (item.gainOrLoss === 'GAIN') {
        totalUnrealizedGain = round2(totalUnrealizedGain + item.fxDiffAmount);
      } else if (item.gainOrLoss === 'LOSS') {
        totalUnrealizedLoss = round2(totalUnrealizedLoss + item.fxDiffAmount);
      }
    }

    const netUnrealizedFx = round2(totalUnrealizedGain - totalUnrealizedLoss);

    res.json({
      currencyCode,
      currencyName: currency.currency_name,
      revaluationDate,
      targetScope,
      oldRate: bookRate,
      newRate,
      items,
      totals: {
        totalForeignBalance,
        totalUnrealizedGain,
        totalUnrealizedLoss,
        netUnrealizedFx,
        isGain: netUnrealizedFx >= 0
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * تنفيذ دفعة إعادة التقييم المالي وترحيل قيد الأستاذ العام الموزون تلقائياً
 */
export const executeEnterpriseFxRevaluationBatch = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    currencyCode: rawCode = 'USD',
    newRate: rawNewRate,
    revaluationDate: rawDate,
    targetScope = 'ALL',
    notes: rawNotes,
    idempotencyKey: rawIdempotencyKey
  } = req.body || {};

  const currencyCode = String(rawCode || 'USD').trim().toUpperCase();
  const revaluationDate = String(rawDate || new Date().toISOString().slice(0, 10));
  if (!isValidIsoDate(revaluationDate)) {
    return res.status(400).json({ error: 'تاريخ إعادة التقييم غير صالح؛ يجب أن يكون بصيغة YYYY-MM-DD.' });
  }

  const idempotencyKey = String(rawIdempotencyKey || `REV-FX-${currencyCode}-${revaluationDate}`).trim().slice(0, 128);
  const targetBranchId = resolveBranchScope(user);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. فحص عدم التكرار (Idempotency Guard)
      const existingRunRes = await client.query(
        `SELECT r.*, je.entry_number
         FROM fx_revaluation_runs r
         LEFT JOIN journal_entries je ON je.id = r.journal_entry_id
         WHERE r.company_id = $1 AND r.idempotency_key = $2`,
        [companyId, idempotencyKey]
      );

      if (existingRunRes.rows.length > 0) {
        const existingRun = existingRunRes.rows[0];
        return {
          status: 'ALREADY_PROCESSED',
          message: `تم تنفيذ إعادة التقييم الدوري لهذه العملة (${currencyCode}) مسبقاً بنفس المفتاح.`,
          run: existingRun
        };
      }

      // 2. جلب بيانات العملة
      const currRes = await client.query(
        `SELECT * FROM currencies_fx WHERE company_id = $1 AND currency_code = $2 FOR UPDATE`,
        [companyId, currencyCode]
      );

      if (currRes.rows.length === 0) {
        throw new Error(`CURRENCY_NOT_FOUND: العملة المطلوبة (${currencyCode}) غير موجودة.`);
      }

      const currency = currRes.rows[0];
      const oldRate = Number(currency.book_rate || 1);
      const newRate = rawNewRate !== undefined ? Number(rawNewRate) : Number(currency.current_rate || oldRate);

      if (!Number.isFinite(newRate) || newRate <= 0) {
        throw new Error('INVALID_RATE: سعر الصرف الجديد لإعادة التقييم يجب أن يكون رقماً موجباً أكبر من صفر.');
      }

      // 3. بناء بنود التقييم
      const items: RevaluationItem[] = [];

      // البنك
      if (['ALL', 'CASH_BANK'].includes(targetScope)) {
        const foreignBal = Number(currency.foreign_balance || 0);
        if (foreignBal > 0) {
          const bookLocal = round2(foreignBal * oldRate);
          const revaluedLocal = round2(foreignBal * newRate);
          const diff = round2(revaluedLocal - bookLocal);
          const gainOrLoss = diff > 0 ? 'GAIN' : diff < 0 ? 'LOSS' : 'NONE';

          items.push({
            itemType: 'BANK_ACCOUNT',
            accountCode: '1102',
            accountName: `حساب البنك بالعملة الأجنبية (${currencyCode})`,
            foreignBalance: foreignBal,
            bookRate: oldRate,
            bookLocalAmount: bookLocal,
            newRate,
            revaluedLocalAmount: revaluedLocal,
            fxDiffAmount: Math.abs(diff),
            gainOrLoss
          });
        }
      }

      // حسابات العملاء
      if (['ALL', 'RECEIVABLES'].includes(targetScope)) {
        const invRes = await client.query(
          `SELECT i.id, i.invoice_number, i.total_amount, i.exchange_rate, p.id AS partner_id, p.name_ar AS partner_name
           FROM invoices i
           JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
           WHERE i.company_id = $1 AND i.currency_code = $2 AND i.invoice_type = 'SALES' AND i.payment_status <> 'PAID'
           FOR UPDATE`,
          [companyId, currencyCode]
        );

        for (const inv of invRes.rows) {
          const foreignBal = Number(inv.total_amount || 0);
          const invRate = Number(inv.exchange_rate || oldRate);
          const bookLocal = round2(foreignBal * invRate);
          const revaluedLocal = round2(foreignBal * newRate);
          const diff = round2(revaluedLocal - bookLocal);
          const gainOrLoss = diff > 0 ? 'GAIN' : diff < 0 ? 'LOSS' : 'NONE';

          items.push({
            itemType: 'CUSTOMER_RECEIVABLE',
            accountCode: '1103',
            accountName: `العملاء والمدينون - ${inv.partner_name} (فاتورة ${inv.invoice_number})`,
            partnerId: inv.partner_id,
            partnerName: inv.partner_name,
            foreignBalance: foreignBal,
            bookRate: invRate,
            bookLocalAmount: bookLocal,
            newRate,
            revaluedLocalAmount: revaluedLocal,
            fxDiffAmount: Math.abs(diff),
            gainOrLoss
          });
        }
      }

      // حسابات الموردين
      if (['ALL', 'PAYABLES'].includes(targetScope)) {
        const suppRes = await client.query(
          `SELECT i.id, i.invoice_number, i.total_amount, i.exchange_rate, p.id AS partner_id, p.name_ar AS partner_name
           FROM invoices i
           JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
           WHERE i.company_id = $1 AND i.currency_code = $2 AND i.invoice_type = 'PURCHASE' AND i.payment_status <> 'PAID'
           FOR UPDATE`,
          [companyId, currencyCode]
        );

        for (const inv of suppRes.rows) {
          const foreignBal = Number(inv.total_amount || 0);
          const invRate = Number(inv.exchange_rate || oldRate);
          const bookLocal = round2(foreignBal * invRate);
          const revaluedLocal = round2(foreignBal * newRate);
          const diff = round2(revaluedLocal - bookLocal);
          const gainOrLoss = diff > 0 ? 'LOSS' : diff < 0 ? 'GAIN' : 'NONE';

          items.push({
            itemType: 'SUPPLIER_PAYABLE',
            accountCode: '2101',
            accountName: `الموردون والدائنون - ${inv.partner_name} (فاتورة توريد ${inv.invoice_number})`,
            partnerId: inv.partner_id,
            partnerName: inv.partner_name,
            foreignBalance: foreignBal,
            bookRate: invRate,
            bookLocalAmount: bookLocal,
            newRate,
            revaluedLocalAmount: revaluedLocal,
            fxDiffAmount: Math.abs(diff),
            gainOrLoss
          });
        }
      }

      let totalForeignBalance = 0;
      let totalUnrealizedGain = 0;
      let totalUnrealizedLoss = 0;

      for (const item of items) {
        totalForeignBalance = round2(totalForeignBalance + item.foreignBalance);
        if (item.gainOrLoss === 'GAIN') totalUnrealizedGain = round2(totalUnrealizedGain + item.fxDiffAmount);
        else if (item.gainOrLoss === 'LOSS') totalUnrealizedLoss = round2(totalUnrealizedLoss + item.fxDiffAmount);
      }

      const netUnrealizedFx = round2(totalUnrealizedGain - totalUnrealizedLoss);

      if (items.length === 0 || (totalUnrealizedGain === 0 && totalUnrealizedLoss === 0)) {
        return {
          status: 'NO_DIFFERENCE',
          message: 'لا توجد فروق أسعار صرف لإعادة التقييم (سعر الإقفال يطابق السعر الدفتري لجميع الأرصدة).',
          itemsCount: 0
        };
      }

      // 4. بناء قيود الأستاذ العام المتوازنة (Double-Entry Ledger Lines)
      const journalLines: JournalLineInput[] = [];

      // البنود التفصيلية للحسابات
      for (const item of items) {
        if (item.fxDiffAmount <= 0 || item.gainOrLoss === 'NONE') continue;

        if (item.itemType === 'BANK_ACCOUNT') {
          if (item.gainOrLoss === 'GAIN') {
            journalLines.push({
              accountCode: item.accountCode,
              debit: item.fxDiffAmount,
              credit: 0,
              note: `زيادة تقييم الحساب البنكي (${currencyCode}) بسعر صرف ${newRate}`
            });
          } else {
            journalLines.push({
              accountCode: item.accountCode,
              debit: 0,
              credit: item.fxDiffAmount,
              note: `انخفاض تقييم الحساب البنكي (${currencyCode}) بسعر صرف ${newRate}`
            });
          }
        } else if (item.itemType === 'CUSTOMER_RECEIVABLE') {
          if (item.gainOrLoss === 'GAIN') {
            journalLines.push({
              accountCode: item.accountCode,
              debit: item.fxDiffAmount,
              credit: 0,
              note: `إعادة تقييم ذمم العميل ${item.partnerName || ''} (${currencyCode})`
            });
          } else {
            journalLines.push({
              accountCode: item.accountCode,
              debit: 0,
              credit: item.fxDiffAmount,
              note: `تخفيض تقييم ذمم العميل ${item.partnerName || ''} (${currencyCode})`
            });
          }
        } else if (item.itemType === 'SUPPLIER_PAYABLE') {
          if (item.gainOrLoss === 'LOSS') {
            journalLines.push({
              accountCode: item.accountCode,
              debit: 0,
              credit: item.fxDiffAmount,
              note: `زيادة التزام ذمم المورد ${item.partnerName || ''} (${currencyCode})`
            });
          } else {
            journalLines.push({
              accountCode: item.accountCode,
              debit: item.fxDiffAmount,
              credit: 0,
              note: `تخفيض التزام ذمم المورد ${item.partnerName || ''} (${currencyCode})`
            });
          }
        }
      }

      // سطر أرباح فروق التقييم الإجمالية (دائن)
      if (totalUnrealizedGain > 0) {
        journalLines.push({
          accountCode: '4201',
          debit: 0,
          credit: totalUnrealizedGain,
          note: `أرباح فروق تقييم العملات الأجنبية غير المحققة (${currencyCode})`
        });
      }

      // سطر خسائر فروق التقييم الإجمالية (مدين)
      if (totalUnrealizedLoss > 0) {
        journalLines.push({
          accountCode: '5201',
          debit: totalUnrealizedLoss,
          credit: 0,
          note: `خسائر فروق تقييم العملات الأجنبية غير المحققة (${currencyCode})`
        });
      }

      // التحقق من توازن القيد
      const sumDebit = round2(journalLines.reduce((acc, l) => acc + (Number(l.debit) || 0), 0));
      const sumCredit = round2(journalLines.reduce((acc, l) => acc + (Number(l.credit) || 0), 0));

      if (Math.abs(sumDebit - sumCredit) > 0.01) {
        throw new Error(`UNBALANCED_FX_JOURNAL: قيد إعادة التقييم غير متوازن دفترياً (مدين: ${sumDebit}، دائن: ${sumCredit}).`);
      }

      const runCode = `RUN-FX-${currencyCode}-${Date.now().toString().slice(-6)}`;
      const entryNumber = `JE-FX-REV-${Date.now().toString().slice(-6)}`;

      // ترحيل قيد اليومية
      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber,
        entryDate: revaluationDate,
        sourceModule: 'FX_REVALUATION',
        sourceReference: runCode,
        description: `إعادة التقييم المالي الدوري للعملة الأجنبية (${currencyCode}) من سعر ${oldRate} إلى ${newRate}`,
        lines: journalLines
      });

      // حفظ رأس دفعة التقييم
      const runRes = await client.query(
        `INSERT INTO fx_revaluation_runs 
          (company_id, branch_id, run_code, revaluation_date, target_scope, currency_code, old_exchange_rate, new_exchange_rate,
           total_foreign_balance, total_unrealized_gain, total_unrealized_loss, net_unrealized_fx, journal_entry_id, idempotency_key, status, notes, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'POSTED', $15, $16, NOW())
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          runCode,
          revaluationDate,
          targetScope,
          currencyCode,
          oldRate,
          newRate,
          totalForeignBalance,
          totalUnrealizedGain,
          totalUnrealizedLoss,
          netUnrealizedFx,
          journalEntry.id,
          idempotencyKey,
          rawNotes ? String(rawNotes).slice(0, 500) : null,
          user.userId
        ]
      );

      const runRecord = runRes.rows[0];

      // حفظ بنود وسطور التقييم
      for (const item of items) {
        if (item.fxDiffAmount <= 0) continue;
        await client.query(
          `INSERT INTO fx_revaluation_run_items 
            (company_id, run_id, item_type, account_code, account_name, partner_id, partner_name, foreign_balance, book_rate, book_local_amount, new_rate, revalued_local_amount, fx_diff_amount, gain_or_loss)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [
            companyId,
            runRecord.id,
            item.itemType,
            item.accountCode,
            item.accountName,
            item.partnerId || null,
            item.partnerName || null,
            item.foreignBalance,
            item.bookRate,
            item.bookLocalAmount,
            item.newRate,
            item.revaluedLocalAmount,
            item.fxDiffAmount,
            item.gainOrLoss
          ]
        );
      }

      // تحديث سعر الصرف الدفتري ليصبح السعر الجديد ووسم العملة بأنها أُعيد تقييمها
      await client.query(
        `UPDATE currencies_fx 
         SET book_rate = $1, current_rate = $1, revalued = TRUE, last_revalued_at = NOW(), updated_at = NOW()
         WHERE company_id = $2 AND currency_code = $3`,
        [newRate, companyId, currencyCode]
      );

      // تسجيل العملية في سجل التدقيق
      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الخزينة والعملات',
        roleName: user.roleCode,
        actionType: 'EXECUTE_FX_REVALUATION',
        moduleName: 'محرك تقييم العملات الأجنبية FX',
        entityReference: runCode,
        details: `تنفيذ دفعة إعادة تقييم (${currencyCode}) بقيد (${entryNumber}) وصافي أثر مالي ${netUnrealizedFx}`
      });

      return {
        status: 'POSTED',
        runCode,
        journalEntry,
        totalUnrealizedGain,
        totalUnrealizedLoss,
        netUnrealizedFx,
        itemsCount: items.length
      };
    });

    res.status(201).json(result);
  } catch (err: any) {
    const isNotFound = String(err.message || '').includes('PARTNER_NOT_FOUND');
    const requestId = (res.locals as any)?.requestId || undefined;
    res.status(isNotFound ? 404 : 500).json({
      code: isNotFound ? 'PARTNER_NOT_FOUND' : 'INTERNAL_ERROR',
      field: isNotFound ? 'partnerId' : null,
      error: err.message,
      message: err.message,
      requestId
    });
  }
};

/**
 * حساب وترحيل فروق أسعار الصرف المحققة (Realized FX Gain / Loss) عند سداد الفواتير
 */
export const recordAndPostRealizedFxSettlement = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    partnerId,
    invoiceId,
    currencyCode: rawCode = 'USD',
    foreignAmount: rawAmount,
    invoiceRate: rawInvRate,
    settlementRate: rawSetRate,
    paymentDate: rawDate,
    cashAccountCode = '1102',
    idempotencyKey: rawIdempotencyKey,
    note: rawNote
  } = req.body || {};

  if (!isValidUuid(partnerId)) {
    return res.status(400).json({ error: 'معرف الشريك (عميل أو مورد) غير صالح.' });
  }

  const foreignAmount = Number(rawAmount);
  if (!Number.isFinite(foreignAmount) || foreignAmount <= 0) {
    return res.status(400).json({ error: 'المبلغ المسدد بالعملة الأجنبية يجب أن يكون رقماً موجباً أكبر من صفر.' });
  }

  const invoiceRate = Number(rawInvRate);
  const settlementRate = Number(rawSetRate);
  if (!Number.isFinite(invoiceRate) || invoiceRate <= 0 || !Number.isFinite(settlementRate) || settlementRate <= 0) {
    return res.status(400).json({ error: 'سعر صرف الفاتورة وسعر صرف السداد يجب أن يكونا أرقاماً موجبة أكبر من صفر.' });
  }

  const currencyCode = String(rawCode || 'USD').trim().toUpperCase();
  const paymentDate = String(rawDate || new Date().toISOString().slice(0, 10));
  if (!isValidIsoDate(paymentDate)) {
    return res.status(400).json({ error: 'تاريخ السداد غير صالح؛ استخدم YYYY-MM-DD.' });
  }

  const idempotencyKey = String(rawIdempotencyKey || `SET-FX-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`).trim().slice(0, 128);
  const targetBranchId = resolveBranchScope(user);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. فحص الشريك
      const partnerRes = await client.query(
        `SELECT id, partner_type, name_ar FROM partners WHERE id = $1 AND company_id = $2`,
        [partnerId, companyId]
      );
      if (partnerRes.rows.length === 0) {
        throw new Error('PARTNER_NOT_FOUND: الشريك التجاري غير مسجل.');
      }
      const partner = partnerRes.rows[0];
      const isCustomer = partner.partner_type === 'CUSTOMER';

      // 2. حساب الفروق المحققة
      const invoiceLocalAmount = round2(foreignAmount * invoiceRate);
      const settlementLocalAmount = round2(foreignAmount * settlementRate);
      const diff = round2(settlementLocalAmount - invoiceLocalAmount);
      const absDiff = Math.abs(diff);

      const journalLines: JournalLineInput[] = [];
      let isGain = false;

      if (isCustomer) {
        // تحصيل من عميل:
        // نأخذ كاش بالبنك بسعر السداد (مدين)
        journalLines.push({
          accountCode: String(cashAccountCode),
          debit: settlementLocalAmount,
          credit: 0,
          note: `تحصيل ${foreignAmount} ${currencyCode} بسعر صرف ${settlementRate} من ${partner.name_ar}`
        });

        // نغلق ذمة العميل بسعر الفاتورة (دائن)
        journalLines.push({
          accountCode: '1103',
          debit: 0,
          credit: invoiceLocalAmount,
          note: `إغلاق ذمة العميل ${partner.name_ar} بسعر الفاتورة ${invoiceRate}`
        });

        if (diff > 0) {
          isGain = true;
          journalLines.push({
            accountCode: '4201',
            debit: 0,
            credit: absDiff,
            note: `أرباح فروق عملة محققة من تحصيل العميل ${partner.name_ar}`
          });
        } else if (diff < 0) {
          isGain = false;
          journalLines.push({
            accountCode: '5201',
            debit: absDiff,
            credit: 0,
            note: `خسائر فروق عملة محققة من تحصيل العميل ${partner.name_ar}`
          });
        }
      } else {
        // سداد لمورد:
        // نغلق ذمة المورد بسعر الفاتورة (مدين)
        journalLines.push({
          accountCode: '2101',
          debit: invoiceLocalAmount,
          credit: 0,
          note: `سداد التزام المورد ${partner.name_ar} بسعر الفاتورة ${invoiceRate}`
        });

        // يخرج من البنك بسعر السداد (دائن)
        journalLines.push({
          accountCode: String(cashAccountCode),
          debit: 0,
          credit: settlementLocalAmount,
          note: `صرف ${foreignAmount} ${currencyCode} بسعر صرف ${settlementRate} للمورد ${partner.name_ar}`
        });

        if (diff > 0) {
          // سعر السداد ارتفع => دفعنا بالمحلي أكثر من الفاتورة => خسارة محققة
          isGain = false;
          journalLines.push({
            accountCode: '5201',
            debit: absDiff,
            credit: 0,
            note: `خسائر فروق عملة محققة عند سداد المورد ${partner.name_ar}`
          });
        } else if (diff < 0) {
          // سعر السداد انخفض => وفرنا => ربح محقق
          isGain = true;
          journalLines.push({
            accountCode: '4201',
            debit: 0,
            credit: absDiff,
            note: `أرباح فروق عملة محققة عند سداد المورد ${partner.name_ar}`
          });
        }
      }

      // ترحيل قيد اليومية الموزون
      const entryNumber = `JE-FX-RLZ-${Date.now().toString().slice(-6)}`;
      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber,
        entryDate: paymentDate,
        sourceModule: 'FX_REALIZED',
        sourceReference: idempotencyKey,
        description: `تسوية فروق عملة محققة (${currencyCode}) - ${partner.name_ar}${rawNote ? ` — ${rawNote}` : ''}`,
        lines: journalLines
      });

      // حفظ سجل التسوية
      const logRes = await client.query(
        `INSERT INTO fx_realized_gain_loss_logs 
          (company_id, branch_id, partner_id, invoice_id, currency_code, foreign_amount, invoice_rate, settlement_rate,
           invoice_local_amount, settlement_local_amount, realized_diff, gain_or_loss, journal_entry_id, idempotency_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          partnerId,
          invoiceId && isValidUuid(invoiceId) ? invoiceId : null,
          currencyCode,
          foreignAmount,
          invoiceRate,
          settlementRate,
          invoiceLocalAmount,
          settlementLocalAmount,
          absDiff,
          isGain ? 'GAIN' : 'LOSS',
          journalEntry.id,
          idempotencyKey
        ]
      );

      return {
        status: 'POSTED',
        isGain,
        realizedDiff: absDiff,
        invoiceLocalAmount,
        settlementLocalAmount,
        journalEntry,
        log: logRes.rows[0]
      };
    });

    res.status(201).json(result);
  } catch (err: any) {
    const isNotFound = String(err.message || '').includes('PARTNER_NOT_FOUND');
    const requestId = (res.locals as any)?.requestId || undefined;
    res.status(isNotFound ? 404 : 500).json({
      code: isNotFound ? 'PARTNER_NOT_FOUND' : 'INTERNAL_ERROR',
      field: isNotFound ? 'partnerId' : null,
      error: err.message,
      message: err.message,
      requestId
    });
  }
};

/**
 * جلب سجل دفعات إعادة التقييم المالي السابقة
 */
export const listFxRevaluationHistory = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const runsRes = await queryWithTenant(
      companyId,
      `SELECT r.*, je.entry_number, je.description AS journal_description,
              (SELECT COUNT(*) FROM fx_revaluation_run_items i WHERE i.run_id = r.id) AS items_count
       FROM fx_revaluation_runs r
       LEFT JOIN journal_entries je ON je.id = r.journal_entry_id
       WHERE r.company_id = $1
       ORDER BY r.revaluation_date DESC, r.created_at DESC`,
      [companyId]
    );

    const realizedRes = await queryWithTenant(
      companyId,
      `SELECT l.*, p.name_ar AS partner_name, je.entry_number
       FROM fx_realized_gain_loss_logs l
       JOIN partners p ON p.id = l.partner_id
       LEFT JOIN journal_entries je ON je.id = l.journal_entry_id
       WHERE l.company_id = $1
       ORDER BY l.created_at DESC LIMIT 20`,
      [companyId]
    );

    res.json({
      revaluationRuns: runsRes.rows,
      realizedSettlements: realizedRes.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

