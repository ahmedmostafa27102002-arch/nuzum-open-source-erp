// ============================================================================
// Nuzum Cloud ERP v4.0 - Enterprise Fixed Assets & Maintenance Service
// Asset Disposal, Capital Gains/Losses, Maintenance Orders & Capitalization
// ============================================================================

import { round2 } from './ledgerService';

export interface DisposalCalculationResult {
  purchaseCost: number;
  accumulatedDepreciation: number;
  netBookValue: number;
  proceeds: number;
  gainOrLoss: number;
  isGain: boolean;
  isLoss: boolean;
  isEven: boolean;
  journalLines: Array<{
    accountCode: string;
    debit: number;
    credit: number;
    note: string;
  }>;
}

/**
 * احتساب الأرباح أو الخسائر الرأسمالية الناتجة عن بيع أو استبعاد أو تكهين الأصل الثابت
 * وتوليد بنود القيد المحاسبي المتوازن 100% وفق المعايير المحاسبية الدولية (IAS 16 / EAS 10)
 */
export function calculateDisposalGainOrLoss(
  purchaseCost: number,
  accumulatedDepreciation: number,
  proceeds: number,
  paymentAccountCode: string = '1102',
  assetCode: string = '',
  assetName: string = ''
): DisposalCalculationResult {
  const cost = round2(Number(purchaseCost || 0));
  const acc = round2(Number(accumulatedDepreciation || 0));
  const netBookValue = round2(Math.max(0, cost - acc));
  const proc = round2(Number(proceeds || 0));
  const gainOrLoss = round2(proc - netBookValue);

  const isGain = gainOrLoss > 0.001;
  const isLoss = gainOrLoss < -0.001;
  const isEven = !isGain && !isLoss;

  const lines: Array<{ accountCode: string; debit: number; credit: number; note: string }> = [];

  // 1. إقفال مجمع إهلاك الأصل الثابت (مدين 1202)
  if (acc > 0) {
    lines.push({
      accountCode: '1202',
      debit: acc,
      credit: 0,
      note: `إقفال مجمع الإهلاك التراكمي للأصل المستبعد (${assetName || assetCode})`
    });
  }

  // 2. إثبات المتحصلات النقدية / البنكية أو المدينين (مدين 1102 / 1101 / 1103)
  if (proc > 0) {
    lines.push({
      accountCode: paymentAccountCode || '1102',
      debit: proc,
      credit: 0,
      note: `متحصلات بيع الأصل الثابت (${assetCode})`
    });
  }

  // 3. إثبات الخسائر الرأسمالية إن وجدت (مدين 5203)
  if (isLoss) {
    lines.push({
      accountCode: '5203',
      debit: Math.abs(gainOrLoss),
      credit: 0,
      note: `خسائر رأسمالية من استبعاد/تكهين أصل ثابت (${assetCode})`
    });
  }

  // 4. إقفال التكلفة التاريخية للأصل الثابت (دائن 1201)
  lines.push({
    accountCode: '1201',
    debit: 0,
    credit: cost,
    note: `استبعاد التكلفة التاريخية للأصل الثابت (${assetName || assetCode}) من الدفاتر`
  });

  // 5. إثبات الأرباح الرأسمالية إن وجدت (دائن 4203)
  if (isGain) {
    lines.push({
      accountCode: '4203',
      debit: 0,
      credit: Math.abs(gainOrLoss),
      note: `أرباح رأسمالية محققة من بيع أصل ثابت بأعلى من قيمته الدفترية (${assetCode})`
    });
  }

  return {
    purchaseCost: cost,
    accumulatedDepreciation: acc,
    netBookValue,
    proceeds: proc,
    gainOrLoss,
    isGain,
    isLoss,
    isEven,
    journalLines: lines
  };
}

/**
 * توليد بنود القيد المحاسبي لأوامر صيانة الأصول (التشغيلية أو الرأسمالية)
 */
export function buildMaintenanceJournalLines(
  costTreatment: string,
  maintenanceCost: number,
  assetCode: string = '',
  assetName: string = '',
  creditAccountCode: string = '1102'
): Array<{ accountCode: string; debit: number; credit: number; note: string }> {
  const cost = round2(Number(maintenanceCost || 0));
  if (cost <= 0) return [];

  const isCapitalized = String(costTreatment || '').trim().toUpperCase() === 'CAPITALIZED';

  if (isCapitalized) {
    // صيانة رأسمالية (عمرة جسيمة): تضاف للقيمة الرأسمالية للأصل في حـ/ 1201
    return [
      {
        accountCode: '1201',
        debit: cost,
        credit: 0,
        note: `رأسمالية تكلفة عمرة وصيانة جسيمة للأصل الثابت (${assetName || assetCode})`
      },
      {
        accountCode: creditAccountCode || '1102',
        debit: 0,
        credit: cost,
        note: `سداد تكاليف صيانة رأسمالية للأصل (${assetCode})`
      }
    ];
  } else {
    // صيانة تشغيلية دورية / وقائية: تحمل كمصروف فترة في حـ/ 5105
    return [
      {
        accountCode: '5105',
        debit: cost,
        credit: 0,
        note: `مصروفات صيانة وإصلاح دورية للأصل الثابت (${assetName || assetCode})`
      },
      {
        accountCode: creditAccountCode || '1102',
        debit: 0,
        credit: cost,
        note: `سداد تكلفة صيانة دورية للأصل (${assetCode})`
      }
    ];
  }
}

