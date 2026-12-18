import { createHash } from 'crypto';
import { round2 } from './ledgerService';

export interface ApprovalTierRule {
  tierLevel: number;
  minAmount: number;
  maxAmount: number | null;
  approverRole: string;
  requiresAllTiersBelow: boolean;
}

export const DEFAULT_APPROVAL_TIERS: Record<string, ApprovalTierRule[]> = {
  DEFAULT: [
    { tierLevel: 1, minAmount: 0, maxAmount: 50000, approverRole: 'BRANCH_MANAGER', requiresAllTiersBelow: false },
    { tierLevel: 2, minAmount: 50000.01, maxAmount: 250000, approverRole: 'FIN_DIRECTOR', requiresAllTiersBelow: true },
    { tierLevel: 3, minAmount: 250000.01, maxAmount: null, approverRole: 'EXECUTIVE_DIRECTOR', requiresAllTiersBelow: true }
  ],
  PURCHASE_ORDER: [
    { tierLevel: 1, minAmount: 0, maxAmount: 50000, approverRole: 'BRANCH_MANAGER', requiresAllTiersBelow: false },
    { tierLevel: 2, minAmount: 50000.01, maxAmount: 250000, approverRole: 'FIN_DIRECTOR', requiresAllTiersBelow: true },
    { tierLevel: 3, minAmount: 250000.01, maxAmount: null, approverRole: 'EXECUTIVE_DIRECTOR', requiresAllTiersBelow: true }
  ],
  MANUAL_JOURNAL: [
    { tierLevel: 1, minAmount: 0, maxAmount: 50000, approverRole: 'CHIEF_ACCOUNTANT', requiresAllTiersBelow: false },
    { tierLevel: 2, minAmount: 50000.01, maxAmount: 250000, approverRole: 'FIN_DIRECTOR', requiresAllTiersBelow: true },
    { tierLevel: 3, minAmount: 250000.01, maxAmount: null, approverRole: 'EXECUTIVE_DIRECTOR', requiresAllTiersBelow: true }
  ],
  CONTRACT_CLAIM: [
    { tierLevel: 1, minAmount: 0, maxAmount: 100000, approverRole: 'PROJECT_MANAGER', requiresAllTiersBelow: false },
    { tierLevel: 2, minAmount: 100000.01, maxAmount: 500000, approverRole: 'FIN_DIRECTOR', requiresAllTiersBelow: true },
    { tierLevel: 3, minAmount: 500000.01, maxAmount: null, approverRole: 'EXECUTIVE_DIRECTOR', requiresAllTiersBelow: true }
  ]
};

/**
 * تحديد عدد المستويات المطلوبة لاعتماد المستند وفق مصفوفة تفويض الصلاحيات (DOA Matrix)
 */
export function resolveRequiredApprovalTiers(
  documentType: string,
  totalAmount: number,
  customRules?: any
): {
  requiredLevelsCount: number;
  tiers: ApprovalTierRule[];
  highestTier: ApprovalTierRule;
} {
  const normalizedAmount = round2(Math.max(0, Number(totalAmount || 0)));
  const rules = customRules && customRules.length > 0
    ? [...customRules].sort((a, b) => a.tierLevel - b.tierLevel)
    : (DEFAULT_APPROVAL_TIERS[documentType] || DEFAULT_APPROVAL_TIERS.DEFAULT);

  // البحث عن الشريحة التي يقع فيها المبلغ
  let matchedTier = rules[0];
  for (const r of rules) {
    if (normalizedAmount >= r.minAmount && (r.maxAmount === null || normalizedAmount <= r.maxAmount)) {
      matchedTier = r;
      break;
    }
  }

  // إذا تجاوز أعلى شريحة محددة، يأخذ الشريحة القصوى
  if (!matchedTier) {
    matchedTier = rules[rules.length - 1];
  }

  // إذا كانت الشريحة تتطلب المرور بكافة المستويات السابقة
  const requiredLevelsCount = matchedTier.requiresAllTiersBelow
    ? matchedTier.tierLevel
    : (matchedTier.tierLevel > 1 ? matchedTier.tierLevel : 1);

  const activeTiers = rules.filter(r => r.tierLevel <= requiredLevelsCount);

  return {
    requiredLevelsCount,
    tiers: activeTiers,
    highestTier: matchedTier
  };
}

/**
 * توليد البصمة الرقمية المشفرة (SHA-256) للتوقيع الإلكتروني للاعتماد
 */
export function generateDigitalApprovalSignature(params: any): string {
  const content = [
    params.requestId,
    params.tierLevel,
    params.approverUserId,
    params.approverRole,
    params.action,
    params.payloadHash,
    params.timestamp
  ].join('|');

  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * التحقق من صلاحية المعتمد للمستوى المطلوب ومطابقة الأدوار
 */
export function isRoleAuthorizedForTier(
  userRole: string,
  targetRole: string,
  isSystemAdmin: boolean = false
): boolean {
  if (isSystemAdmin || userRole === 'SUPER_ADMIN' || userRole === 'COMPANY_ADMIN') {
    return true;
  }

  if (userRole === targetRole) {
    return true;
  }

  // التسلسل الهرمي للصلاحيات القيادية:
  // EXECUTIVE_DIRECTOR / GENERAL_MANAGER يملكان صلاحية اعتماد المستويات الأقل
  const hierarchyLevels: Record<string, number> = {
    BRANCH_MANAGER: 1,
    PROJECT_MANAGER: 1,
    CHIEF_ACCOUNTANT: 1,
    FIN_DIRECTOR: 2,
    EXECUTIVE_DIRECTOR: 3,
    GENERAL_MANAGER: 3,
    CEO: 4,
    BOARD_MEMBER: 5
  };

  const userLevel = hierarchyLevels[userRole] || 0;
  const targetLevel = hierarchyLevels[targetRole] || 0;

  return userLevel >= targetLevel && targetLevel > 0;
}
