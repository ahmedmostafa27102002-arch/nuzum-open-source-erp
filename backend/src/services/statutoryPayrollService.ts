import { round2 } from './ledgerService';

export interface TaxBracketDefinition {
  min: number;
  max: number | null;
  rate: number;
}

export interface StatutoryPayrollConfig {
  annualPersonalExemption: number;
  minInsuranceWage: number;
  maxInsuranceWage: number;
  employeeInsuranceRate: number;
  employerInsuranceRate: number;
  employeeHealthInsuranceRate: number;
  employerHealthInsuranceRate: number;
}

/**
 * المعايير القانونية القياسية للرواتب والضرائب والتأمينات في جمهورية مصر العربية
 * وفقاً للقانون 91 لسنة 2005 المعدل بالقانون 175 لسنة 2023 والقانون 7 لسنة 2024،
 * وقانون التأمينات رقم 148 لسنة 2019، وقانون التأمين الصحي الشامل رقم 2 لسنة 2018.
 */
export const DEFAULT_EGYPT_STATUTORY_CONFIG: StatutoryPayrollConfig = {
  annualPersonalExemption: 20000,       // حد الإعفاء الشخصي السنوي (20,000 ج.م)
  minInsuranceWage: 2700,              // الحد الأدنى للأجر التأميني (2026 وفق القانون 148 لسنة 2019)
  maxInsuranceWage: 16700,             // الحد الأقصى للأجر التأميني (2026 وفق القانون 148 لسنة 2019)
  employeeInsuranceRate: 0.11,         // حصة العامل في التأمينات الاجتماعية (11%)
  employerInsuranceRate: 0.1875,       // حصة صاحب العمل في التأمينات الاجتماعية (18.75%)
  employeeHealthInsuranceRate: 0.01,   // حصة العامل في التأمين الصحي الشامل (1%)
  employerHealthInsuranceRate: 0.0025  // المساهمة التكافلية لصاحب العمل (0.25%)
};

/**
 * حساب ضريبة كسب العمل السنوية والشهرية وفق شرائح الدخل التصاعدية
 * مع مراعاة استبعاد الشرائح الأولى لأصحاب الدخول المرتفعة (أكثر من 600 ألف ج.م سنوياً)
 */
export function calculateProgressiveIncomeTax(
  monthlyTaxableBase: number,
  annualPersonalExemption: number = DEFAULT_EGYPT_STATUTORY_CONFIG.annualPersonalExemption
): {
  annualTaxableIncome: number;
  annualTax: number;
  monthlyTax: number;
  effectiveRatePct: number;
  bracketBreakdown: Array<{ bracket: string; rate: number; taxableInBracket: number; taxAmount: number }>;
} {
  const normalizedMonthly = Math.max(0, monthlyTaxableBase);
  const annualGrossTaxable = round2(normalizedMonthly * 12);
  const netAnnualTaxable = Math.max(0, round2(annualGrossTaxable - annualPersonalExemption));

  if (netAnnualTaxable <= 0) {
    return {
      annualTaxableIncome: 0,
      annualTax: 0,
      monthlyTax: 0,
      effectiveRatePct: 0,
      bracketBreakdown: []
    };
  }

  // شرائح الضريبة السنوية المعيارية
  // الشريحة 1: 0 - 40,000 -> 0%
  // الشريحة 2: 40,000 - 55,000 (15,000) -> 10%
  // الشريحة 3: 55,000 - 70,000 (15,000) -> 15%
  // الشريحة 4: 70,000 - 200,000 (130,000) -> 20%
  // الشريحة 5: 200,000 - 400,000 (200,000) -> 22.5%
  // الشريحة 6: 400,000 - 1,200,000 (800,000) -> 25%
  // الشريحة 7: ما زاد عن 1,200,000 -> 27.5%

  const brackets: Array<{ label: string; min: number; max: number | null; rate: number }> = [
    { label: 'الشريحة الأولى (معفاة حتى 40,000)', min: 0, max: 40000, rate: 0.00 },
    { label: 'الشريحة الثانية (40,000 - 55,000)', min: 40000, max: 55000, rate: 0.10 },
    { label: 'الشريحة الثالثة (55,000 - 70,000)', min: 55000, max: 70000, rate: 0.15 },
    { label: 'الشريحة الرابعة (70,000 - 200,000)', min: 70000, max: 200000, rate: 0.20 },
    { label: 'الشريحة الخامسة (200,000 - 400,000)', min: 200000, max: 400000, rate: 0.225 },
    { label: 'الشريحة السادسة (400,000 - 1,200,000)', min: 400000, max: 1200000, rate: 0.25 },
    { label: 'الشريحة السابعة (أكثر من 1,200,000)', min: 1200000, max: null, rate: 0.275 }
  ];

  // تطبيق أحكام استبعاد الشرائح الصفرية والمنخفضة وفقاً لوعاء الدخل السنوي
  // (قانون 26 لسنة 2020 / قانون 175 لسنة 2023)
  if (netAnnualTaxable > 600000 && netAnnualTaxable <= 700000) {
    // يلغى الشريحة الأولى (0%) ويبدأ الحساب من 10% للشريحة الأولى
    brackets[0].rate = 0.10;
  } else if (netAnnualTaxable > 700000 && netAnnualTaxable <= 800000) {
    brackets[0].rate = 0.15;
    brackets[1].rate = 0.15;
  } else if (netAnnualTaxable > 800000 && netAnnualTaxable <= 900000) {
    brackets[0].rate = 0.20;
    brackets[1].rate = 0.20;
    brackets[2].rate = 0.20;
  } else if (netAnnualTaxable > 900000 && netAnnualTaxable <= 1200000) {
    brackets[0].rate = 0.225;
    brackets[1].rate = 0.225;
    brackets[2].rate = 0.225;
    brackets[3].rate = 0.225;
  } else if (netAnnualTaxable > 1200000) {
    brackets[0].rate = 0.25;
    brackets[1].rate = 0.25;
    brackets[2].rate = 0.25;
    brackets[3].rate = 0.25;
    brackets[4].rate = 0.25;
  }

  let totalAnnualTax = 0;
  const breakdown: Array<{ bracket: string; rate: number; taxableInBracket: number; taxAmount: number }> = [];

  for (const b of brackets) {
    if (netAnnualTaxable > b.min) {
      const taxableSpan = b.max !== null
        ? Math.min(netAnnualTaxable, b.max) - b.min
        : netAnnualTaxable - b.min;

      if (taxableSpan > 0) {
        const taxInThisBracket = round2(taxableSpan * b.rate);
        totalAnnualTax = round2(totalAnnualTax + taxInThisBracket);
        breakdown.push({
          bracket: b.label,
          rate: b.rate,
          taxableInBracket: round2(taxableSpan),
          taxAmount: taxInThisBracket
        });
      }
    }
  }

  const roundedAnnualTax = round2(totalAnnualTax);
  const monthlyTax = round2(roundedAnnualTax / 12);
  const effectiveRate = netAnnualTaxable > 0 ? round2((roundedAnnualTax / netAnnualTaxable) * 100) : 0;

  return {
    annualTaxableIncome: netAnnualTaxable,
    annualTax: roundedAnnualTax,
    monthlyTax,
    effectiveRatePct: effectiveRate,
    bracketBreakdown: breakdown
  };
}

/**
 * حساب التأمينات الاجتماعية (حصة العامل 11% وحصة صاحب العمل 18.75%)
 * مع إخضاع الأجر التأميني لحدود السقف الدنيا والعليا
 */
export function calculateSocialInsurance(
  salarySubjectToInsurance: number,
  options?: any
): {
  insuranceWage: number;
  employeeInsurance: number;
  employerInsurance: number;
  totalInsuranceRemittance: number;
} {
  const minCap = options?.minCap ?? DEFAULT_EGYPT_STATUTORY_CONFIG.minInsuranceWage;
  const maxCap = options?.maxCap ?? DEFAULT_EGYPT_STATUTORY_CONFIG.maxInsuranceWage;
  const empRate = options?.employeeRate ?? DEFAULT_EGYPT_STATUTORY_CONFIG.employeeInsuranceRate;
  const emplyrRate = options?.employerRate ?? DEFAULT_EGYPT_STATUTORY_CONFIG.employerInsuranceRate;

  let wage = options?.explicitInsuranceWage && options.explicitInsuranceWage > 0
    ? options.explicitInsuranceWage
    : salarySubjectToInsurance;

  // تطبيق حدود السقف
  const cappedWage = round2(Math.min(maxCap, Math.max(minCap, wage)));
  const employeeInsurance = round2(cappedWage * empRate);
  const employerInsurance = round2(cappedWage * emplyrRate);
  const totalInsuranceRemittance = round2(employeeInsurance + employerInsurance);

  return {
    insuranceWage: cappedWage,
    employeeInsurance,
    employerInsurance,
    totalInsuranceRemittance
  };
}

/**
 * حساب اشتراك التأمين الصحي الشامل والمساهمة التكافلية (قانون 2 لسنة 2018)
 */
export function calculateComprehensiveHealthInsurance(
  grossSalary: number,
  options?: any
): {
  employeeHealthInsurance: number;
  employerHealthContribution: number;
  totalHealthRemittance: number;
} {
  const empRate = options?.employeeRate ?? DEFAULT_EGYPT_STATUTORY_CONFIG.employeeHealthInsuranceRate;
  const emplyrRate = options?.employerRate ?? DEFAULT_EGYPT_STATUTORY_CONFIG.employerHealthInsuranceRate;

  const employeeHealthInsurance = round2(grossSalary * empRate);
  const employerHealthContribution = round2(grossSalary * emplyrRate);
  const totalHealthRemittance = round2(employeeHealthInsurance + employerHealthContribution);

  return {
    employeeHealthInsurance,
    employerHealthContribution,
    totalHealthRemittance
  };
}

export interface EmployeePayslipInput {
  employeeId: string;
  empCode: string;
  fullName: string;
  jobTitle?: string;
  department?: string;
  nationalId?: string;
  bankName?: string;
  bankIban?: string;
  bankCode?: string;
  baseSalary: number;
  allowances: number;
  overtimeAmount?: number;
  explicitInsuranceDeduction?: number;
  explicitInsuranceWage?: number;
  isTaxExempt?: boolean;
  loanInstallmentAmount?: number;
  loanCode?: string;
  loanInstallmentId?: string;
  attendancePenaltyDeduction?: number;
  unpaidLeaveDeduction?: number;
}

export interface StatutoryPayslipResult {
  employeeId: string;
  empCode: string;
  fullName: string;
  jobTitle: string;
  department: string;
  nationalId: string;
  bankName: string;
  bankIban: string;
  bankCode: string;

  // استحقاقات (Gross Earnings)
  baseSalary: number;
  allowances: number;
  overtimeAmount: number;
  grossSalary: number;

  // التأمينات الاجتماعية
  insuranceWage: number;
  employeeInsurance: number;
  employerInsurance: number;

  // ضريبة كسب العمل
  taxableIncome: number;
  incomeTax: number;
  effectiveTaxRatePct: number;

  // التأمين الصحي الشامل
  employeeHealthInsurance: number;
  employerHealthContribution: number;

  // استقطاعات أخرى
  loanInstallmentDeduction: number;
  loanCode: string | null;
  loanInstallmentId: string | null;
  attendancePenaltyDeduction: number;
  totalDeductions: number;

  // صافي الراتب المستحق للصرف
  netSalary: number;

  // التكلفة الكلية على المنشأة (Total Employer Cost)
  totalEmployerCost: number;
}

/**
 * احتساب مفردات الراتب القانونية لموظف مفرد
 */
export function calculateStatutoryEmployeePayslip(
  input: any,
  config: any = DEFAULT_EGYPT_STATUTORY_CONFIG
): StatutoryPayslipResult {
  const baseSalary = round2(Number(input.baseSalary || 0));
  const allowances = round2(Number(input.allowances || 0));
  const overtime = round2(Number(input.overtimeAmount || 0));
  const grossSalary = round2(baseSalary + allowances + overtime);

  // 1. التأمينات الاجتماعية
  const insuranceResult = calculateSocialInsurance(grossSalary, {
    minCap: config.minInsuranceWage,
    maxCap: config.maxInsuranceWage,
    employeeRate: config.employeeInsuranceRate,
    employerRate: config.employerInsuranceRate,
    explicitInsuranceWage: input.explicitInsuranceWage || (input.explicitInsuranceDeduction ? round2(input.explicitInsuranceDeduction / config.employeeInsuranceRate) : undefined)
  });

  // إذا تم تحديد خصم تأميني صريح يدوي وكان الموظف محدد سابقاً، نستخدمه
  const employeeInsurance = input.explicitInsuranceDeduction !== undefined && input.explicitInsuranceDeduction > 0
    ? round2(input.explicitInsuranceDeduction)
    : insuranceResult.employeeInsurance;

  const employerInsurance = input.explicitInsuranceDeduction !== undefined && input.explicitInsuranceDeduction > 0
    ? round2(insuranceResult.insuranceWage * config.employerInsuranceRate)
    : insuranceResult.employerInsurance;

  // 2. ضريبة كسب العمل (وعاء الضريبة = إجمالي الأجر - التأمينات الاجتماعية للعامل)
  let incomeTax = 0;
  let effectiveTaxRatePct = 0;
  const taxableIncome = Math.max(0, round2(grossSalary - employeeInsurance));

  if (!input.isTaxExempt) {
    const taxRes = calculateProgressiveIncomeTax(taxableIncome, config.annualPersonalExemption);
    incomeTax = taxRes.monthlyTax;
    effectiveTaxRatePct = taxRes.effectiveRatePct;
  }

  // 3. التأمين الصحي الشامل والمساهمة التكافلية
  const healthRes = calculateComprehensiveHealthInsurance(grossSalary, {
    employeeRate: config.employeeHealthInsuranceRate,
    employerRate: config.employerHealthInsuranceRate
  });

  // 4. استقطاعات القروض والجزاءات
  const loanDed = round2(Number(input.loanInstallmentAmount || 0));
  const penaltyDed = round2(Number(input.attendancePenaltyDeduction || 0) + Number(input.unpaidLeaveDeduction || 0));

  // إجمالي الاستقطاعات
  const totalDeductions = round2(
    employeeInsurance +
    incomeTax +
    healthRes.employeeHealthInsurance +
    loanDed +
    penaltyDed
  );

  // صافي الراتب المستحق
  const netSalary = round2(Math.max(0, grossSalary - totalDeductions));

  // التكلفة الكلية على المنشأة (الأجر الإجمالي + حصة المنشأة في التأمينات + مساهمة التأمين الصحي الشامل)
  const totalEmployerCost = round2(
    grossSalary + employerInsurance + healthRes.employerHealthContribution
  );

  return {
    employeeId: input.employeeId,
    empCode: input.empCode,
    fullName: input.fullName,
    jobTitle: input.jobTitle || 'موظف',
    department: input.department || 'عام',
    nationalId: input.nationalId || '29000000000000',
    bankName: input.bankName || 'البنك التجاري الدولي CIB',
    bankIban: input.bankIban || `EG00CIB0000000${input.empCode.replace(/\D/g, '').padEnd(10, '0')}`,
    bankCode: input.bankCode || 'CIB-EG',
    baseSalary,
    allowances,
    overtimeAmount: overtime,
    grossSalary,
    insuranceWage: insuranceResult.insuranceWage,
    employeeInsurance,
    employerInsurance,
    taxableIncome,
    incomeTax,
    effectiveTaxRatePct,
    employeeHealthInsurance: healthRes.employeeHealthInsurance,
    employerHealthContribution: healthRes.employerHealthContribution,
    loanInstallmentDeduction: loanDed,
    loanCode: input.loanCode || null,
    loanInstallmentId: input.loanInstallmentId || null,
    attendancePenaltyDeduction: penaltyDed,
    totalDeductions,
    netSalary,
    totalEmployerCost
  };
}

/**
 * توليد سطور القيد المحاسبي المتوازن 100% لمسير الرواتب القانوني
 */
export function generateStatutoryPayrollJournalLines(params: any): Array<{ accountCode: string; debit: number; credit: number; note: string }> {
  const {
    monthLabel,
    employeesCount,
    totalGross,
    totalNet,
    totalEmployeeInsurance,
    totalEmployerInsurance,
    totalIncomeTax,
    totalEmployeeHealth,
    totalEmployerHealth,
    totalLoanDeductions,
    totalPenalties,
    disbursementAccountCode = '1102'
  } = params;

  const lines: Array<{ accountCode: string; debit: number; credit: number; note: string }> = [];

  // ==================== أطراف المدين (DEBITS) ====================
  // 1. مصروف الرواتب والأجور والبدلات والعمل الإضافي الإجمالي
  lines.push({
    accountCode: '5102',
    debit: round2(totalGross),
    credit: 0,
    note: `إجمالي استحقاقات الرواتب والأجور والبدلات لشهر (${monthLabel}) لعدد (${employeesCount}) موظف`
  });

  // 2. مصروف مساهمة صاحب العمل في التأمينات الاجتماعية (18.75%)
  if (totalEmployerInsurance > 0) {
    lines.push({
      accountCode: '5102',
      debit: round2(totalEmployerInsurance),
      credit: 0,
      note: `مصروف حصة المنشأة في التأمينات الاجتماعية (18.75%) لشهر (${monthLabel})`
    });
  }

  // 3. مصروف المساهمة التكافلية للتأمين الصحي الشامل (0.25%)
  if (totalEmployerHealth > 0) {
    lines.push({
      accountCode: '5102',
      debit: round2(totalEmployerHealth),
      credit: 0,
      note: `مصروف المساهمة التكافلية للتأمين الصحي الشامل لصاحب العمل (0.25%) لشهر (${monthLabel})`
    });
  }

  // ==================== أطراف الدائن (CREDITS) ====================
  // 1. صافي الرواتب المحولة للبنك / مستحقة للعاملين
  lines.push({
    accountCode: disbursementAccountCode,
    debit: 0,
    credit: round2(totalNet),
    note: `صافي الرواتب المستحقة والمحولة للعاملين عبر البنك لشهر (${monthLabel})`
  });

  // 2. مصلحة الضرائب المصرية - ضريبة كسب العمل المستقطعة
  if (totalIncomeTax > 0) {
    lines.push({
      accountCode: '2106',
      debit: 0,
      credit: round2(totalIncomeTax),
      note: `استقطاعات ضريبة كسب العمل المستحقة لمصلحة الضرائب لشهر (${monthLabel})`
    });
  }

  // 3. الهيئة القومية للتأمين الاجتماعي (حصة العامل 11% + حصة المنشأة 18.75% = 29.75%)
  const totalInsuranceLiability = round2(totalEmployeeInsurance + totalEmployerInsurance);
  if (totalInsuranceLiability > 0) {
    lines.push({
      accountCode: '2103',
      debit: 0,
      credit: totalInsuranceLiability,
      note: `مستحقات الهيئة القومية للتأمين الاجتماعي (11% موظف + 18.75% شركة) لشهر (${monthLabel})`
    });
  }

  // 4. التأمين الصحي الشامل والمساهمة التكافلية (1% موظف + 0.25% شركة)
  const totalHealthLiability = round2(totalEmployeeHealth + totalEmployerHealth);
  if (totalHealthLiability > 0) {
    lines.push({
      accountCode: '2104',
      debit: 0,
      credit: totalHealthLiability,
      note: `مستحقات منظومة التأمين الصحي الشامل والمساهمة التكافلية (1% + 0.25%) لشهر (${monthLabel})`
    });
  }

  // 5. استرداد سلف وقروض العاملين
  if (totalLoanDeductions > 0) {
    lines.push({
      accountCode: '1107',
      debit: 0,
      credit: round2(totalLoanDeductions),
      note: `استرداد وتخفيض رصيد سلف العاملين بخصم أقساط شهر (${monthLabel})`
    });
  }

  // 6. جزاءات الحضور والانصراف والغياب غير مدفوع الأجر (تخفيض مصروف الأجور)
  if (totalPenalties > 0) {
    lines.push({
      accountCode: '5102',
      debit: 0,
      credit: round2(totalPenalties),
      note: `استقطاعات جزاءات الحضور والانصراف والغياب لشهر (${monthLabel})`
    });
  }

  return lines;
}

/**
 * توليد ملف حماية الأجور (WPS / SIF) المعتمد للتحويلات البنكية ومطابقة الرواتب
 */
export function generateWageProtectionFile(params: any): {
  sifContent: string;
  csvContent: string;
  fileReference: string;
  recordsCount: number;
  totalSalaries: number;
} {
  const {
    companyTaxNumber,
    companyName,
    employerBankCode,
    monthLabel,
    payslips,
    valueDate = new Date().toISOString().slice(0, 10)
  } = params;

  const payrollSlips = payslips as Array<{ netSalary: number }>;
  const totalSalaries = round2(payrollSlips.reduce((sum, p) => sum + p.netSalary, 0));
  const recordsCount = payslips.length;
  const fileReference = `WPS-${employerBankCode || 'CIB'}-${monthLabel.replace('-', '')}-${Date.now().toString().slice(-4)}`;

  // 1. تنسيق SIF القياسي المعتمد في البنوك (Salary Information File)
  // سجل الرأس (SCR): نوع السجل، الرقم الضريبي للمنشأة، كود البنك، الشهر، تاريخ الاستحقاق، الإجمالي، عدد الموظفين، العملة
  const scrHeader = [
    'SCR',
    companyTaxNumber || '100-000-000',
    employerBankCode || 'CIB-EG',
    monthLabel,
    valueDate,
    totalSalaries.toFixed(2),
    recordsCount,
    'EGP',
    fileReference
  ].join(',');

  // سطور الموظفين (EDR): نوع السجل، كود الموظف، الرقم القومي، رقم الآيبان، كود البنك، الصافي، الأساسي، البدلات، الخصومات، الاسم
  const edrLines = payslips.map((p: any) => {
    const net = Number(p.netSalary || 0);
    const base = Number(p.baseSalary || 0);
    const allowOvertime = Number(p.allowances || 0) + Number(p.overtimeAmount || 0);
    const ded = Number(p.totalDeductions || 0);
    return [
      'EDR',
      p.empCode || 'EMP',
      p.nationalId || '29000000000000',
      p.bankIban || 'EG00000000000000000000',
      p.bankCode || 'CIB-EG',
      net.toFixed(2),
      base.toFixed(2),
      allowOvertime.toFixed(2),
      ded.toFixed(2),
      `"${String(p.fullName || 'موظف').replace(/"/g, '""')}"`
    ].join(',');
  });

  const sifContent = [scrHeader, ...edrLines].join('\r\n');

  // 2. ملف CSV للتصدير والاستعراض الإداري
  const csvHeaders = [
    'كود الموظف',
    'اسم الموظف',
    'الرقم القومي',
    'البنك',
    'الآيبان IBAN',
    'الأجر الأساسي',
    'البدلات والإضافي',
    'الأجر الشامل Gross',
    'تأمينات اجتماعية (11%)',
    'كسب العمل (الضرائب)',
    'تأمين صحي شامل (1%)',
    'قسط السلفة',
    'جزاءات وغياب',
    'إجمالي الخصومات',
    'صافي الراتب المستحق Net'
  ].join(',');

  const csvRows = payslips.map((p: any) => {
    const base = Number(p.baseSalary || 0);
    const allowOver = Number(p.allowances || 0) + Number(p.overtimeAmount || 0);
    const gross = Number(p.grossSalary || (base + allowOver));
    const empIns = Number(p.employeeInsurance || 0);
    const tax = Number(p.incomeTax || 0);
    const health = Number(p.employeeHealthInsurance || 0);
    const loan = Number(p.loanInstallmentDeduction || 0);
    const att = Number(p.attendancePenaltyDeduction || 0);
    const totalDed = Number(p.totalDeductions || (empIns + tax + health + loan + att));
    const net = Number(p.netSalary || (gross - totalDed));

    return [
      p.empCode || 'EMP',
      `"${String(p.fullName || 'موظف').replace(/"/g, '""')}"`,
      p.nationalId || '29000000000000',
      p.bankName || 'البنك التجاري الدولي',
      p.bankIban || 'EG00000000000000000000',
      base.toFixed(2),
      allowOver.toFixed(2),
      gross.toFixed(2),
      empIns.toFixed(2),
      tax.toFixed(2),
      health.toFixed(2),
      loan.toFixed(2),
      att.toFixed(2),
      totalDed.toFixed(2),
      net.toFixed(2)
    ].join(',');
  });

  const csvContent = [csvHeaders, ...csvRows].join('\r\n');

  return {
    sifContent,
    csvContent,
    fileReference,
    recordsCount,
    totalSalaries
  };
}
