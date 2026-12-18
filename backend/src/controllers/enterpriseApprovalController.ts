import { Response } from 'express';
import { createHash } from 'crypto';
import { AuthRequest } from '../middleware/auth';
import { isValidUuid } from '../middleware/rbac';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import {
  DEFAULT_APPROVAL_TIERS,
  resolveRequiredApprovalTiers,
  generateDigitalApprovalSignature,
  isRoleAuthorizedForTier,
  ApprovalTierRule
} from '../services/enterpriseApprovalService';

/**
 * استرجاع قواعد مصفوفة الصلاحيات المعتمدة للمنشأة
 */
export async function listApprovalMatrixRules(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const docType = String(req.query.documentType || '').trim().toUpperCase();

  try {
    let sql = `SELECT * FROM approval_policy_rules WHERE company_id = $1`;
    const params: any[] = [companyId];
    if (docType) {
      sql += ` AND document_type = $2`;
      params.push(docType);
    }
    sql += ` ORDER BY document_type ASC, tier_level ASC`;

    const result = await queryWithTenant(companyId, sql, params);

    // إذا لم تكن هناك قواعد مخصصة، نعرض القواعد الافتراضية القياسية
    const rules = (result.rowCount ?? 0) > 0
      ? result.rows
      : (docType ? (DEFAULT_APPROVAL_TIERS[docType] || DEFAULT_APPROVAL_TIERS.DEFAULT) : DEFAULT_APPROVAL_TIERS);

    return res.json({
      companyId,
      documentType: docType || 'ALL',
      rulesCount: result.rowCount,
      rules
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}

/**
 * صندوق الوارد لاعتمادات وموافقات المستخدم الحالية (Approval Inbox)
 */
export async function listApprovalInbox(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const statusFilter = String(req.query.status || 'PENDING_MY_ACTION').toUpperCase();

  try {
    let sql = `SELECT r.*, u.full_name as maker_name, b.name_ar as branch_name
               FROM enterprise_approval_requests r
               JOIN users u ON r.maker_user_id = u.id
               LEFT JOIN branches b ON r.branch_id = b.id
               WHERE r.company_id = $1`;
    const params: any[] = [companyId];

    if (statusFilter === 'PENDING_MY_ACTION') {
      sql += ` AND r.status IN ('PENDING', 'IN_PROGRESS')`;
      // استبعاد الطلبات التي أنشأها المستخدم بنفسه (Maker-Checker)
      sql += ` AND r.maker_user_id != $2`;
      params.push(user.userId);
    } else if (statusFilter !== 'ALL') {
      sql += ` AND r.status = $2`;
      params.push(statusFilter);
    }

    // تقييد الفرع إذا لم يكن للمستخدم صلاحية شاملة
    if (user.branchId && user.roleCode !== 'SUPER_ADMIN' && user.roleCode !== 'EXECUTIVE_DIRECTOR' && user.roleCode !== 'FIN_DIRECTOR') {
      sql += ` AND (r.branch_id = $${params.length + 1} OR r.branch_id IS NULL)`;
      params.push(user.branchId);
    }

    sql += ` ORDER BY r.created_at DESC LIMIT 100`;

    const result = await queryWithTenant(companyId, sql, params);
    return res.json({
      inboxCount: result.rowCount,
      requests: result.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}

/**
 * تقديم مستند جديد إلى مسار الاعتمادات والموافقات المالية
 */
export async function submitEnterpriseApprovalRequest(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    documentType,
    documentReference,
    totalAmount,
    currency = 'EGP',
    branchId,
    payload
  } = req.body;

  if (!documentType || !documentReference) {
    return res.status(400).json({ error: 'نوع المستند ومرجعه إجباريان لبدء مسار الاعتماد.' });
  }

  const normalizedAmount = round2(Math.max(0, Number(totalAmount || 0)));
  const effectiveBranchId = isValidUuid(branchId) ? branchId : user.branchId;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. استرجاع قواعد الصلاحيات المخصصة للمنشأة إن وجدت
      const rulesRes = await client.query(
        `SELECT tier_level as "tierLevel", min_amount as "minAmount", max_amount as "maxAmount",
                approver_role as "approverRole", requires_all_tiers_below as "requiresAllTiersBelow"
         FROM approval_policy_rules
         WHERE company_id = $1 AND document_type = $2 AND is_active = TRUE
         ORDER BY tier_level ASC`,
        [companyId, documentType]
      );

      const customRules: ApprovalTierRule[] = rulesRes.rows;
      const tierResolution = resolveRequiredApprovalTiers(documentType, normalizedAmount, customRules);

      // 2. حساب البصمة الرقمية للبيانات
      const payloadString = JSON.stringify(payload || { documentReference, totalAmount: normalizedAmount });
      const payloadHash = createHash('sha256').update(payloadString, 'utf8').digest('hex');

      // 3. منع تكرار نفس المستند إذا كان معتمداً أو قيد الانتظار
      const dupCheck = await client.query(
        `SELECT id, request_code, status, current_level
         FROM enterprise_approval_requests
         WHERE company_id = $1 AND document_type = $2 AND document_reference = $3 AND status IN ('PENDING', 'IN_PROGRESS', 'APPROVED')
         LIMIT 1`,
        [companyId, documentType, documentReference]
      );

      if (dupCheck.rowCount && dupCheck.rowCount > 0) {
        const existing = dupCheck.rows[0];
        if (existing.status === 'APPROVED') {
          throw new Error(`DOCUMENT_ALREADY_APPROVED: المستند (${documentReference}) معتمد مسبقاً بالطلب رقم (${existing.request_code}).`);
        }
        return {
          duplicate: true,
          requestId: existing.id,
          requestCode: existing.request_code,
          status: existing.status,
          currentLevel: existing.current_level,
          requiredLevelsCount: tierResolution.requiredLevelsCount
        };
      }

      const requestCode = `APR-${Date.now().toString().slice(-6)}-${documentType.slice(0, 3)}`;

      // 4. إدراج طلب الاعتماد
      const insRes = await client.query(
        `INSERT INTO enterprise_approval_requests
         (company_id, branch_id, request_code, document_type, document_reference, total_amount, currency,
          maker_user_id, required_levels_count, current_level, status, payload_snapshot, payload_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 'PENDING', $10::jsonb, $11)
         RETURNING *`,
        [
          companyId,
          effectiveBranchId,
          requestCode,
          documentType,
          documentReference,
          normalizedAmount,
          currency,
          user.userId,
          tierResolution.requiredLevelsCount,
          payloadString,
          payloadHash
        ]
      );

      const createdRequest = insRes.rows[0];

      // 5. توثيق سجل الرقابة
      await writeAuditLog(client, {
        companyId,
        branchId: effectiveBranchId,
        userId: user.userId,
        userName: user.fullName || 'مقدم الطلب',
        roleName: user.roleCode,
        actionType: 'SUBMIT_APPROVAL_REQUEST',
        moduleName: 'مصفوفة الاعتمادات والموافقات المالية',
        entityReference: requestCode,
        details: `تقديم مستند (${documentReference}) بقيمة ${normalizedAmount} ${currency} للاعتماد ويتطلب ${tierResolution.requiredLevelsCount} مستويات موافقة.`
      });

      return {
        requestId: createdRequest.id,
        requestCode: createdRequest.request_code,
        documentType,
        documentReference,
        totalAmount: normalizedAmount,
        requiredLevelsCount: tierResolution.requiredLevelsCount,
        currentLevel: 1,
        status: 'PENDING',
        tiersRequired: tierResolution.tiers
      };
    });

    return res.status(201).json({
      message: 'تم تسجيل طلب الاعتماد بنجاح وتوجيهه إلى أصحاب الصلاحيات وفق مصفوفة التفويض المالي',
      ...result
    });
  } catch (err: any) {
    const status = err.message?.includes('DOCUMENT_ALREADY_APPROVED') ? 409 : 400;
    return res.status(status).json({ error: err.message, message: err.message });
  }
}

/**
 * اتخاذ قرار بشأن خطوة اعتماد (موافقة أو رفض) وتدرج المستويات أو ترحيل الإجراء النهائي
 */
export async function decideEnterpriseApprovalStep(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const requestId = req.params.id;
  const { action, decisionNotes, overrideReason } = req.body;

  if (!isValidUuid(requestId)) {
    return res.status(400).json({ error: 'معرّف طلب الاعتماد غير صالح.' });
  }

  const normalizedAction = String(action || '').trim().toUpperCase();
  if (!['APPROVED', 'REJECTED'].includes(normalizedAction)) {
    return res.status(400).json({ error: 'الإجراء غير صالح؛ استخدم APPROVED أو REJECTED.' });
  }

  if (normalizedAction === 'REJECTED' && !decisionNotes?.trim()) {
    return res.status(400).json({ error: 'يلزم إبداء سبب الرفض بالتفصيل في خانة الملاحظات.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. قفل السجل لمنع الـ Race Conditions
      const reqRes = await client.query(
        `SELECT * FROM enterprise_approval_requests
         WHERE id = $1 AND company_id = $2
         FOR UPDATE`,
        [requestId, companyId]
      );

      if (reqRes.rowCount === 0) {
        throw new Error('APPROVAL_REQUEST_NOT_FOUND: طلب الاعتماد غير موجود أو غير تابع للشركة.');
      }

      const approvalReq = reqRes.rows[0];

      if (['APPROVED', 'REJECTED', 'CANCELLED'].includes(approvalReq.status)) {
        throw new Error(`APPROVAL_ALREADY_DECIDED: تم البت في هذا الطلب مسبقاً بحالة (${approvalReq.status}).`);
      }

      // 2. مبدأ الفصل الصارم بين المنشئ والمعتمد (Strict Maker-Checker Separation)
      if (approvalReq.maker_user_id === user.userId && user.roleCode !== 'SUPER_ADMIN') {
        throw new Error('MAKER_CANNOT_APPROVE: غير مسموح لمنشئ المستند باعتماد طلبه بنفسه؛ يلزم اعتماد مالي مستقل.');
      }

      // 3. التحقق من صلاحية المعتمد للمستوى الحالي (Role Authorization)
      const currentLevel = approvalReq.current_level;
      const totalLevels = approvalReq.required_levels_count;

      // استرجاع الدور المستهدف للمستوى الحالي
      const ruleRes = await client.query(
        `SELECT approver_role FROM approval_policy_rules
         WHERE company_id = $1 AND document_type = $2 AND tier_level = $3
         LIMIT 1`,
        [companyId, approvalReq.document_type, currentLevel]
      );

      const targetRole = ruleRes.rows[0]?.approver_role || (currentLevel === 1 ? 'BRANCH_MANAGER' : currentLevel === 2 ? 'FIN_DIRECTOR' : 'EXECUTIVE_DIRECTOR');
      const isAuthorized = isRoleAuthorizedForTier(user.roleCode, targetRole, user.roleCode === 'SUPER_ADMIN');

      if (!isAuthorized) {
        throw new Error(`UNAUTHORIZED_APPROVER_TIER: دورك الحالي (${user.roleCode}) لا يمتلك صلاحية اعتماد المستوى (${currentLevel}) المطلوب لدور (${targetRole}).`);
      }

      // 4. توليد التوقيع الرقمي المشفر للاعتماد
      const timestamp = new Date().toISOString();
      const digitalSignature = generateDigitalApprovalSignature({
        requestId: approvalReq.id,
        tierLevel: currentLevel,
        approverUserId: user.userId,
        approverRole: user.roleCode,
        action: normalizedAction,
        payloadHash: approvalReq.payload_hash,
        timestamp
      });

      // 5. تسجيل خطوة الاعتماد
      await client.query(
        `INSERT INTO enterprise_approval_steps
         (approval_request_id, company_id, tier_level, approver_role, approver_user_id,
          action, decision_notes, digital_signature_hash, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          approvalReq.id,
          companyId,
          currentLevel,
          user.roleCode,
          user.userId,
          normalizedAction,
          decisionNotes || (normalizedAction === 'APPROVED' ? 'تمت الموافقة والاعتماد المالي' : 'مرفوض'),
          digitalSignature,
          timestamp
        ]
      );

      // 6. إذا كان القرار رفضا: إنهاء الطلب بحالة REJECTED
      if (normalizedAction === 'REJECTED') {
        await client.query(
          `UPDATE enterprise_approval_requests
           SET status = 'REJECTED', rejection_reason = $1, completed_at = NOW()
           WHERE id = $2`,
          [decisionNotes, approvalReq.id]
        );

        await writeAuditLog(client, {
          companyId,
          branchId: approvalReq.branch_id,
          userId: user.userId,
          userName: user.fullName || 'المعتمد',
          roleName: user.roleCode,
          actionType: 'REJECT_APPROVAL_STEP',
          moduleName: 'مصفوفة الاعتمادات والموافقات المالية',
          entityReference: approvalReq.request_code,
          details: `رفض طلب الاعتماد (${approvalReq.request_code}) في المستوى ${currentLevel} بسبب: ${decisionNotes}`
        });

        return {
          status: 'REJECTED',
          requestId: approvalReq.id,
          requestCode: approvalReq.request_code,
          rejectedAtLevel: currentLevel,
          rejectionReason: decisionNotes,
          digitalSignature
        };
      }

      // 7. إذا كان القرار موافقة (APPROVED):
      if (currentLevel < totalLevels) {
        // الانتقال للمستوى التالي
        const nextLevel = currentLevel + 1;
        await client.query(
          `UPDATE enterprise_approval_requests
           SET current_level = $1, status = 'IN_PROGRESS'
           WHERE id = $2`,
          [nextLevel, approvalReq.id]
        );

        await writeAuditLog(client, {
          companyId,
          branchId: approvalReq.branch_id,
          userId: user.userId,
          userName: user.fullName || 'المعتمد',
          roleName: user.roleCode,
          actionType: 'APPROVE_STEP_ADVANCE',
          moduleName: 'مصفوفة الاعتمادات والموافقات المالية',
          entityReference: approvalReq.request_code,
          details: `اعتماد المستوى ${currentLevel} لطلب (${approvalReq.request_code}) والانتقال للمستوى ${nextLevel} من إجمالي ${totalLevels}`
        });

        return {
          status: 'IN_PROGRESS',
          requestId: approvalReq.id,
          requestCode: approvalReq.request_code,
          approvedLevel: currentLevel,
          nextLevel,
          requiredLevelsCount: totalLevels,
          digitalSignature
        };
      }

      // 8. اكتمال كافة مستويات الاعتماد (FULLY_APPROVED):
      await client.query(
        `UPDATE enterprise_approval_requests
         SET status = 'APPROVED', completed_at = NOW()
         WHERE id = $1`,
        [approvalReq.id]
      );

      // 9. تنفيذ الإجراء النهائي التلقائي بحسب نوع المستند
      let executionResult: any = null;
      const snapshot = typeof approvalReq.payload_snapshot === 'string'
        ? JSON.parse(approvalReq.payload_snapshot)
        : approvalReq.payload_snapshot;

      if (approvalReq.document_type === 'MANUAL_JOURNAL' && snapshot.lines) {
        // ترحيل القيد المحاسبي المتوازن إلى الأستاذ العام
        const jeResult = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: approvalReq.branch_id || user.branchId,
          userId: user.userId,
          entryNumber: approvalReq.document_reference,
          entryDate: snapshot.entryDate || new Date().toISOString().slice(0, 10),
          sourceModule: 'ENTERPRISE_APPROVAL',
          sourceReference: approvalReq.request_code,
          description: `قيد مرحل بعد اكتمال اعتمادات مصفوفة الصلاحيات بالطلب (${approvalReq.request_code}): ${snapshot.description || ''}`,
          lines: snapshot.lines
        });
        executionResult = { journalEntryId: jeResult.journalEntryId, entryNumber: jeResult.entryNumber };
      } else if (approvalReq.document_type === 'PURCHASE_ORDER') {
        // تحديث أمر الشراء إلى معتمد
        await client.query(
          `UPDATE purchase_orders
           SET status = 'APPROVED'
           WHERE company_id = $1 AND order_number = $2`,
          [companyId, approvalReq.document_reference]
        );
        executionResult = { poApproved: true, poNumber: approvalReq.document_reference };
      } else if (approvalReq.document_type === 'CONTRACT_CLAIM') {
        // اعتماد مستخلص المقاولات للصرف
        await client.query(
          `UPDATE project_progress_claims
           SET status = 'APPROVED'
           WHERE company_id = $1 AND claim_number = $2`,
          [companyId, approvalReq.document_reference]
        );
        executionResult = { claimApproved: true, claimCode: approvalReq.document_reference };
      }

      await writeAuditLog(client, {
        companyId,
        branchId: approvalReq.branch_id,
        userId: user.userId,
        userName: user.fullName || 'المعتمد النهائي',
        roleName: user.roleCode,
        actionType: 'FINAL_APPROVAL_EXECUTION',
        moduleName: 'مصفوفة الاعتمادات والموافقات المالية',
        entityReference: approvalReq.request_code,
        details: `اكتمال الاعتماد النهائي لطلب (${approvalReq.request_code}) لعدد ${totalLevels} مستويات وتنفيذ الترحيل المالي والتشغيلي بنجاح.`
      });

      return {
        status: 'APPROVED',
        isFullyApproved: true,
        requestId: approvalReq.id,
        requestCode: approvalReq.request_code,
        completedAt: timestamp,
        digitalSignature,
        executionResult
      };
    });

    return res.json({
      message: result.status === 'APPROVED'
        ? 'تم اكتمال كافة مستويات الاعتماد بنجاح وتنفيذ الإجراء النهائي وتوثيق التوقيع الرقمي'
        : (result.status === 'REJECTED' ? 'تم تسجيل رفض الطلب وتجميد المسار' : 'تم اعتماد هذا المستوى بنجاح وتصعيد الطلب للمستوى التالي'),
      ...result
    });
  } catch (err: any) {
    const status = err.message?.includes('MAKER_CANNOT_APPROVE')
      ? 403
      : (err.message?.includes('UNAUTHORIZED_APPROVER_TIER') ? 403 : (err.message?.includes('APPROVAL_ALREADY_DECIDED') ? 409 : 400));
    return res.status(status).json({ error: err.message, message: err.message });
  }
}

/**
 * استعراض سجل وسلسلة التدقيق الرقمي لطلب اعتماد معين (Approval History & Signatures)
 */
export async function getApprovalRequestHistory(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const requestId = req.params.id;

  if (!isValidUuid(requestId)) {
    return res.status(400).json({ error: 'معرّف طلب الاعتماد غير صالح.' });
  }

  try {
    const reqRes = await queryWithTenant(
      companyId,
      `SELECT r.*, u.full_name as maker_name, b.name_ar as branch_name
       FROM enterprise_approval_requests r
       JOIN users u ON r.maker_user_id = u.id
       LEFT JOIN branches b ON r.branch_id = b.id
       WHERE r.id = $1 AND r.company_id = $2`,
      [requestId, companyId]
    );

    if (reqRes.rowCount === 0) {
      return res.status(404).json({ error: 'طلب الاعتماد غير موجود.' });
    }

    const stepsRes = await queryWithTenant(
      companyId,
      `SELECT s.*, u.full_name as approver_name
       FROM enterprise_approval_steps s
       LEFT JOIN users u ON s.approver_user_id = u.id
       WHERE s.approval_request_id = $1 AND s.company_id = $2
       ORDER BY s.tier_level ASC, s.decided_at ASC`,
      [requestId, companyId]
    );

    return res.json({
      request: reqRes.rows[0],
      steps: stepsRes.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}
