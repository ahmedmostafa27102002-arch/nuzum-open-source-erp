import { createHash } from 'crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import { withTenantTransaction, queryWithTenant, writeAuditLog } from '../config/db';
import { requireBranchScope, resolveBranchScope, isValidUuid } from '../middleware/rbac';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

const approvalThreshold = 50000;

function isValidJournalDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const JournalApprovalPayloadSchema = z.object({
  entryNumber: z.string().trim().min(1).max(40),
  entryDate: z.string().refine(isValidJournalDate, 'تاريخ القيد غير صالح؛ استخدم YYYY-MM-DD'),
  branchId: z.guid(),
  description: z.string().trim().min(2).max(500),
  lines: z.array(z.object({
    accountCode: z.string().trim().min(2).max(40),
    note: z.string().trim().max(500).optional(),
    description: z.string().trim().max(500).optional(),
    debit: z.number().finite().nonnegative(),
    credit: z.number().finite().nonnegative()
  }).refine(
    line => (line.debit > 0 || line.credit > 0) && !(line.debit > 0 && line.credit > 0),
    'يجب أن يحتوي كل سطر على مدين أو دائن فقط وبمبلغ أكبر من صفر.'
  )).min(2)
});

type JournalApprovalPayload = z.infer<typeof JournalApprovalPayloadSchema>;

function normalizeApprovalPayload(payload: any): JournalApprovalPayload {
  const lines = payload.lines as Array<{ accountCode: string; note?: string; description?: string; debit: number; credit: number }>;
  return {
    ...payload,
    branchId: payload.branchId.toLowerCase(),
    lines: lines.map((line) => ({
      accountCode: line.accountCode,
      note: line.note || line.description || payload.description,
      debit: round2(line.debit),
      credit: round2(line.credit)
    }))
  };
}

function payloadHash(payload: any): string {
  return createHash('sha256').update(JSON.stringify(normalizeApprovalPayload(payload)), 'utf8').digest('hex');
}

function respondWithApprovalError(res: Response, error: any) {
  const message = String(error?.message || 'تعذر معالجة طلب اعتماد القيد.');
  const code = message.split(':', 1)[0];
  const statusByCode: Record<string, number> = {
    APPROVAL_NOT_FOUND: 404,
    MAKER_CANNOT_REVIEW: 403,
    APPROVAL_BRANCH_SCOPE_DENIED: 403,
    APPROVAL_ALREADY_DECIDED: 409,
    ENTRY_NUMBER_REUSED: 409,
    JOURNAL_ENTRY_ALREADY_EXISTS: 409,
    BRANCH_NOT_FOUND: 422,
    APPROVAL_PAYLOAD_INVALID: 422,
    APPROVAL_PAYLOAD_MISMATCH: 422
  };
  const status = statusByCode[code];
  if (!status) {
    console.error('[JOURNAL_APPROVAL_ERROR]', error);
    return res.status(500).json({
      code: 'INTERNAL_ERROR',
      error: 'تعذر معالجة طلب اعتماد القيد بسبب خطأ داخلي.'
    });
  }
  return res.status(status).json({ code, error: message, message });
}

export async function submitManualJournalApproval(
  req: Request,
  res: Response,
  payload: any,
  totalAmount: number
) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const normalizedPayload = normalizeApprovalPayload(payload);
  const hash = payloadHash(normalizedPayload);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const branch = await client.query(
        `SELECT id FROM branches WHERE id = $1 AND company_id = $2`,
        [normalizedPayload.branchId, companyId]
      );
      if (branch.rowCount !== 1) throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');

      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${companyId}:${normalizedPayload.entryNumber}`]
      );
      const existingApproval = await client.query(
        `SELECT id, payload_hash, status, journal_entry_id
         FROM manual_journal_approval_requests
         WHERE company_id = $1 AND entry_number = $2
         FOR UPDATE`,
        [companyId, normalizedPayload.entryNumber]
      );
      if (existingApproval.rows[0]) {
        const existing = existingApproval.rows[0];
        if (existing.payload_hash !== hash) {
          throw new Error('ENTRY_NUMBER_REUSED: رقم القيد مرتبط بطلب اعتماد ببيانات مختلفة.');
        }
        if (existing.status === 'REJECTED') {
          throw new Error('APPROVAL_ALREADY_DECIDED: رُفض طلب الاعتماد؛ استخدم رقم قيد جديدًا بعد تصحيح البيانات.');
        }
        return {
          status: existing.status === 'APPROVED' ? 'APPROVED' : 'PENDING_APPROVAL',
          approvalRequestId: existing.id,
          journalEntryId: existing.journal_entry_id,
          entryNumber: normalizedPayload.entryNumber,
          duplicate: true
        };
      }

      const existingJournal = await client.query(
        `SELECT id FROM journal_entries WHERE company_id = $1 AND entry_number = $2`,
        [companyId, normalizedPayload.entryNumber]
      );
      if ((existingJournal.rowCount ?? 0) > 0) {
        throw new Error('JOURNAL_ENTRY_ALREADY_EXISTS: رقم القيد مستخدم في اليومية.');
      }

      const inserted = await client.query(
        `INSERT INTO manual_journal_approval_requests
          (company_id, branch_id, entry_number, entry_date, description, request_payload,
           payload_hash, total_amount, requested_by)
         VALUES ($1, $2, $3, $4::date, $5, $6::jsonb, $7, $8, $9)
         RETURNING id`,
        [
          companyId,
          normalizedPayload.branchId,
          normalizedPayload.entryNumber,
          normalizedPayload.entryDate,
          normalizedPayload.description,
          JSON.stringify(normalizedPayload),
          hash,
          round2(totalAmount),
          user.userId
        ]
      );
      const approvalRequestId = inserted.rows[0].id;
      await writeAuditLog(client, {
        companyId,
        branchId: normalizedPayload.branchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'REQUEST_JOURNAL_APPROVAL',
        moduleName: 'المحرك المحاسبي',
        entityReference: normalizedPayload.entryNumber,
        details: `طلب اعتماد قيد يدوي مرتفع القيمة (${normalizedPayload.entryNumber}) بقيمة ${round2(totalAmount)}؛ لم يُرحّل بعد.`
      });
      return {
        status: 'PENDING_APPROVAL',
        approvalRequestId,
        entryNumber: normalizedPayload.entryNumber,
        totalAmount: round2(totalAmount),
        duplicate: false
      };
    });

    return res.status(result.status === 'PENDING_APPROVAL' ? (result.duplicate ? 200 : 202) : 200).json(result);
  } catch (error) {
    return respondWithApprovalError(res, error);
  }
}

export async function listManualJournalApprovals(req: Request, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = resolveBranchScope(user, req.query.branchId as string);
  const params: any[] = [companyId];
  let branchFilter = '';
  if (branchId) {
    params.push(branchId);
    branchFilter = `AND r.branch_id = $${params.length}`;
  }
  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT r.id, r.branch_id, r.entry_number, r.entry_date, r.description,
              r.request_payload, r.total_amount, r.requested_by, u.full_name AS requested_by_name,
              r.created_at
       FROM manual_journal_approval_requests r
       LEFT JOIN users u ON u.id = r.requested_by AND u.company_id = r.company_id
       WHERE r.company_id = $1 AND r.status = 'PENDING' ${branchFilter}
       ORDER BY r.created_at ASC`,
      params
    );
    return res.json({ approvals: result.rows });
  } catch (error: any) {
    return res.status(500).json({ error: 'تعذر تحميل طلبات اعتماد القيود.', message: error.message });
  }
}

export async function approveManualJournalApproval(req: Request, res: Response) {
  return decideManualJournalApproval(req, res, true);
}

export async function rejectManualJournalApproval(req: Request, res: Response) {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'سبب الرفض مطلوب وبطول 5 إلى 500 حرف.' });
  }
  return decideManualJournalApproval(req, res, false, reason);
}

async function decideManualJournalApproval(req: Request, res: Response, approve: boolean, reason?: string) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const approvalId = req.params.id;
  if (!isValidUuid(approvalId)) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'معرّف طلب الاعتماد غير صالح.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const locked = await client.query(
        `SELECT * FROM manual_journal_approval_requests
         WHERE id = $1 AND company_id = $2
         FOR UPDATE`,
        [approvalId, companyId]
      );
      const request = locked.rows[0];
      if (!request) throw new Error('APPROVAL_NOT_FOUND: طلب الاعتماد غير موجود.');
      if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && request.branch_id !== user.branchId) {
        throw new Error('APPROVAL_BRANCH_SCOPE_DENIED: لا يمكنك مراجعة طلب من فرع آخر.');
      }
      if (request.requested_by === user.userId) {
        throw new Error('MAKER_CANNOT_REVIEW: لا يمكن لمنشئ طلب الاعتماد اعتماده أو رفضه.');
      }
      if (request.status === 'APPROVED') {
        return { status: 'APPROVED', journalEntryId: request.journal_entry_id, entryNumber: request.entry_number, duplicate: true };
      }
      if (request.status !== 'PENDING') {
        throw new Error('APPROVAL_ALREADY_DECIDED: سبق اتخاذ قرار نهائي بشأن طلب الاعتماد.');
      }

      if (approve) {
        const parsed = JournalApprovalPayloadSchema.safeParse(request.request_payload);
        if (!parsed.success) throw new Error('APPROVAL_PAYLOAD_INVALID: بيانات القيد المحفوظة غير صالحة.');
        const payload = normalizeApprovalPayload(parsed.data);
        const hash = payloadHash(payload);
        if (hash !== request.payload_hash ||
            payload.entryNumber !== request.entry_number ||
            payload.branchId !== request.branch_id ||
            round2(payload.lines.reduce((sum, line) => sum + line.debit, 0)) !== round2(Number(request.total_amount))) {
          throw new Error('APPROVAL_PAYLOAD_MISMATCH: بصمة أو إجمالي طلب الاعتماد لا يطابق البيانات المحفوظة.');
        }
        const posted = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: request.branch_id,
          userId: request.requested_by,
          entryNumber: request.entry_number,
          entryDate: payload.entryDate,
          sourceModule: 'MANUAL',
          sourceReference: `approval:${request.id}`,
          description: payload.description,
          lines: payload.lines.map((line) => ({
            accountCode: line.accountCode,
            note: line.note || line.description || payload.description,
            debit: line.debit,
            credit: line.credit
          }))
        });
        await client.query(
          `UPDATE manual_journal_approval_requests
           SET status = 'APPROVED', reviewed_by = $1, reviewed_at = NOW(), journal_entry_id = $2
           WHERE id = $3 AND company_id = $4 AND status = 'PENDING'`,
          [user.userId, posted.journalEntryId, request.id, companyId]
        );
        await writeAuditLog(client, {
          companyId,
          branchId: request.branch_id,
          userId: user.userId,
          userName: user.fullName || user.roleCode,
          roleName: user.roleCode,
          actionType: 'APPROVE_MANUAL_JOURNAL',
          moduleName: 'المحرك المحاسبي',
          entityReference: request.entry_number,
          details: `اعتماد وترحيل القيد اليدوي (${request.entry_number}) بعد مراجعة مستقلة.`
        });
        return { status: 'APPROVED', ...posted, approvalRequestId: request.id, duplicate: false };
      }

      await client.query(
        `UPDATE manual_journal_approval_requests
         SET status = 'REJECTED', reviewed_by = $1, reviewed_at = NOW(), review_note = $2
         WHERE id = $3 AND company_id = $4 AND status = 'PENDING'`,
        [user.userId, reason, request.id, companyId]
      );
      await writeAuditLog(client, {
        companyId,
        branchId: request.branch_id,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'REJECT_MANUAL_JOURNAL',
        moduleName: 'المحرك المحاسبي',
        entityReference: request.entry_number,
        details: `رفض طلب القيد اليدوي (${request.entry_number})؛ السبب: ${reason}`
      });
      return { status: 'REJECTED', approvalRequestId: request.id, entryNumber: request.entry_number };
    });
    return res.status(result.duplicate ? 200 : approve ? 201 : 200).json(result);
  } catch (error) {
    return respondWithApprovalError(res, error);
  }
}

export const manualJournalApprovalThreshold = approvalThreshold;
