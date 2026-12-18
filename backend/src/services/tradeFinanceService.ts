// ============================================================================
// Nuzum Cloud ERP v4.0 - Trade Finance, Letters of Credit & Bank Guarantees Service
// LC / LG Margin Accounting, Landed Cost Capitalization & Exposure Engine
// ============================================================================

import { round2 } from './ledgerService';

export interface LgMarginCalculation {
  lgAmount: number;
  cashMarginPct: number;
  cashMarginAmount: number;
  bankCommission: number;
  totalBankDeduction: number;
}

export interface JournalLineDraft {
  accountCode: string;
  debit: number;
  credit: number;
  note: string;
}

/**
 * احتساب الغطاء النقدي والعمولة البنكية لخطاب الضمان
 */
export function calculateBankGuaranteeMargin(
  lgAmount: number,
  cashMarginPct: number = 10,
  bankCommission: number = 0
): LgMarginCalculation {
  const amount = round2(Number(lgAmount || 0));
  const marginPct = Math.max(0, Math.min(100, Number(cashMarginPct || 0)));
  const cashMarginAmount = round2(amount * (marginPct / 100));
  const commission = round2(Number(bankCommission || 0));
  const totalBankDeduction = round2(cashMarginAmount + commission);

  return {
    lgAmount: amount,
    cashMarginPct: marginPct,
    cashMarginAmount,
    bankCommission: commission,
    totalBankDeduction
  };
}

/**
 * توليد بنود قيد إصدار خطاب الضمان وحجز الغطاء النقدي والعمولة
 * مدين 1108 (غطاء خطابات ضمان) + مدين 5106 (عمولات بنكية) / دائن 1102 (البنك)
 */
export function buildBankGuaranteeIssuanceJournal(
  lgNumber: string,
  beneficiary: string = '',
  marginAmount: number,
  commission: number = 0,
  creditAccountCode: string = '1102'
): JournalLineDraft[] {
  const margin = round2(Number(marginAmount || 0));
  const comm = round2(Number(commission || 0));
  const total = round2(margin + comm);
  const lines: JournalLineDraft[] = [];

  if (margin > 0) {
    lines.push({
      accountCode: '1108',
      debit: margin,
      credit: 0,
      note: `حجز غطاء نقدي لخطاب ضمان رقم (${lgNumber}) لصالح (${beneficiary})`
    });
  }

  if (comm > 0) {
    lines.push({
      accountCode: '5106',
      debit: comm,
      credit: 0,
      note: `عمولة ومصاريف إصدار خطاب ضمان رقم (${lgNumber})`
    });
  }

  lines.push({
    accountCode: creditAccountCode || '1102',
    debit: 0,
    credit: total,
    note: `خصم الغطاء النقدي والعمولة البنكية لخطاب الضمان (${lgNumber})`
  });

  return lines;
}

/**
 * توليد بنود قيد الإفراج واسترداد خطاب الضمان وإعادة الغطاء النقدي للبنك
 * مدين 1102 (البنك) / دائن 1108 (غطاء خطابات ضمان)
 */
export function buildBankGuaranteeReleaseJournal(
  lgNumber: string,
  marginAmount: number,
  debitAccountCode: string = '1102'
): JournalLineDraft[] {
  const margin = round2(Number(marginAmount || 0));
  if (margin <= 0) return [];

  return [
    {
      accountCode: debitAccountCode || '1102',
      debit: margin,
      credit: 0,
      note: `استرداد وإيداع الغطاء النقدي لخطاب الضمان المفرج عنه (${lgNumber})`
    },
    {
      accountCode: '1108',
      debit: 0,
      credit: margin,
      note: `إلغاء وإقفال الغطاء النقدي لخطاب الضمان المنتهي (${lgNumber})`
    }
  ];
}

/**
 * توليد بنود قيد تسييل ومصادرة خطاب الضمان لصالح المستفيد
 * مدين 5204 (خسائر تسييل خطابات الضمان) / دائن 1108 (الغطاء النقدي) + دائن 1102 (البنك)
 */
export function buildBankGuaranteeLiquidationJournal(
  lgNumber: string,
  lgAmount: number,
  marginAmount: number,
  bankAccountCode: string = '1102'
): JournalLineDraft[] {
  const amount = round2(Number(lgAmount || 0));
  const margin = round2(Number(marginAmount || 0));
  const bankDifference = round2(Math.max(0, amount - margin));
  const lines: JournalLineDraft[] = [];

  lines.push({
    accountCode: '5204',
    debit: amount,
    credit: 0,
    note: `إثبات خسائر ومطالبات تسييل خطاب الضمان (${lgNumber}) ومصادرته من المستفيد`
  });

  if (margin > 0) {
    lines.push({
      accountCode: '1108',
      debit: 0,
      credit: margin,
      note: `تسوية الغطاء النقدي المحجوز سابقاً لخطاب الضمان المسيل (${lgNumber})`
    });
  }

  if (bankDifference > 0) {
    lines.push({
      accountCode: bankAccountCode || '1102',
      debit: 0,
      credit: bankDifference,
      note: `خصم الفارق المتبقي من رصيد الحساب البنكي لصالح تسييل خطاب الضمان (${lgNumber})`
    });
  }

  return lines;
}

/**
 * توليد بنود قيد فتح الاعتماد المستندي وحجز الغطاء والعمولة
 * مدين 1107 (غطاء اعتمادات مستندية) + مدين 5106 (عمولات) / دائن 1102 (البنك)
 */
export function buildLcIssuanceJournal(
  lcNumber: string,
  marginAmount: number,
  commission: number = 0,
  creditAccountCode: string = '1102'
): JournalLineDraft[] {
  const margin = round2(Number(marginAmount || 0));
  const comm = round2(Number(commission || 0));
  const total = round2(margin + comm);
  const lines: JournalLineDraft[] = [];

  if (margin > 0) {
    lines.push({
      accountCode: '1107',
      debit: margin,
      credit: 0,
      note: `حجز غطاء نقدي لفتح اعتماد مستندي رقم (${lcNumber})`
    });
  }

  if (comm > 0) {
    lines.push({
      accountCode: '5106',
      debit: comm,
      credit: 0,
      note: `عمولة ومصاريف فتح الاعتماد المستندي (${lcNumber})`
    });
  }

  lines.push({
    accountCode: creditAccountCode || '1102',
    debit: 0,
    credit: total,
    note: `سداد غطاء ومصاريف فتح الاعتماد المستندي (${lcNumber})`
  });

  return lines;
}

/**
 * توليد قيد رسملة تكاليف الاستيراد الكلية للاعتماد المستندي في تكلفة المخزون (Landed Cost)
 * مدين 1104 (المخزون السلعي) / دائن 1107 (الغطاء) + دائن 1102 (سداد المتبقي والشحن والجمارك)
 */
export function buildLcLandedCostCapitalizationJournal(
  lcNumber: string,
  fobAmountEgp: number,
  freightInsurance: number = 0,
  customsDuty: number = 0,
  marginAmount: number = 0,
  inventoryAccountCode: string = '1104',
  bankAccountCode: string = '1102'
): JournalLineDraft[] {
  const fob = round2(Number(fobAmountEgp || 0));
  const freight = round2(Number(freightInsurance || 0));
  const customs = round2(Number(customsDuty || 0));
  const totalLanded = round2(fob + freight + customs);
  const margin = round2(Number(marginAmount || 0));
  const bankBalanceToSettle = round2(Math.max(0, totalLanded - margin));

  const lines: JournalLineDraft[] = [];

  lines.push({
    accountCode: inventoryAccountCode || '1104',
    debit: totalLanded,
    credit: 0,
    note: `رسملة تكلفة الاستيراد الكلية (FOB + شحن وتأمين + جمارك) للاعتماد (${lcNumber}) على المخزون`
  });

  if (margin > 0) {
    lines.push({
      accountCode: '1107',
      debit: 0,
      credit: margin,
      note: `تسوية وإقفال الغطاء النقدي المحجوز للاعتماد المستندي (${lcNumber})`
    });
  }

  if (bankBalanceToSettle > 0) {
    lines.push({
      accountCode: bankAccountCode || '1102',
      debit: 0,
      credit: bankBalanceToSettle,
      note: `سداد وتسوية الفارق ومصاريف الجمارك والشحن للاعتماد (${lcNumber})`
    });
  }

  return lines;
}

/**
 * حساب حالة ومدة انتهاء خطاب الضمان لتنبيهات التجديد
 */
export function calculateLgExpiryStatus(expiryDate: string): {
  daysRemaining: number;
  isExpired: boolean;
  isExpiringSoon: boolean;
  badgeLabel: string;
} {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const exp = new Date(expiryDate);
  exp.setHours(0, 0, 0, 0);

  const diffTime = exp.getTime() - today.getTime();
  const daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

  const isExpired = daysRemaining < 0;
  const isExpiringSoon = daysRemaining >= 0 && daysRemaining <= 30;

  let badgeLabel = `ساري (${daysRemaining} يوم متبقي)`;
  if (isExpired) {
    badgeLabel = `منتهي الصلاحية (${Math.abs(daysRemaining)} يوم مضت)`;
  } else if (isExpiringSoon) {
    badgeLabel = `يوشك على الانتهاء (${daysRemaining} يوم)`;
  }

  return {
    daysRemaining,
    isExpired,
    isExpiringSoon,
    badgeLabel
  };
}

