'use strict';

const assert = require('node:assert/strict');
const { test, afterEach, beforeEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/b2bPortalController');
function loadController() {
  delete require.cache[controllerPath];
  return require(controllerPath);
}

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    setHeader() {}
  };
}

const originalQueryWithTenant = database.queryWithTenant;
const originalWithTenantTransaction = database.withTenantTransaction;
const originalWriteAuditLog = database.writeAuditLog;

beforeEach(() => {
  database.writeAuditLog = async () => {};
});

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  database.writeAuditLog = originalWriteAuditLog;
  delete require.cache[controllerPath];
});

test('B2B Portal Summary: aggregates partner profile, open POs, submitted bills, and financial position', async () => {
  const reqUser = {
    userId: 'u-admin-1',
    companyId: 'comp-portal-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'مدير المشتريات والحسابات',
    roleCode: 'ADMIN'
  };

  const partnerId = 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';

  database.queryWithTenant = async (companyId, sql, params) => {
    if (sql.includes('FROM partners p') && sql.includes('portal_partner_accounts pa')) {
      return {
        rows: [{
          id: partnerId,
          code: 'SUP-101',
          name_ar: 'شركة الأهرام للمشروبات والتوريدات',
          partner_type: 'SUPPLIER',
          tax_number: '100-200-300',
          portal_role: 'SUPPLIER',
          portal_email: 'supplier@ahram-bev.com',
          portal_active: true,
          last_login_at: '2026-11-02T10:00:00Z'
        }]
      };
    }
    if (sql.includes('FROM purchase_orders po')) {
      return {
        rows: [{
          id: 'po-1',
          order_number: 'PO-2026-901',
          order_total: 50000.00,
          status: 'APPROVED',
          order_date: '2026-11-01'
        }]
      };
    }
    if (sql.includes('FROM portal_supplier_invoices psi')) {
      return {
        rows: [{
          id: 'psi-1',
          supplier_invoice_number: 'INV-SUP-881',
          total_amount: 25000.00,
          status: 'SUBMITTED'
        }]
      };
    }
    if (sql.includes('FROM partner_payment_receipts ppr')) {
      return {
        rows: [{
          id: 'pay-1',
          receipt_number: 'PAY-771',
          amount: 15000.00,
          payment_date: '2026-10-25'
        }]
      };
    }
    if (sql.includes('FROM portal_customer_orders pco')) {
      return { rows: [] };
    }
    if (sql.includes('FROM portal_soa_reconciliations psr')) {
      return { rows: [] };
    }
    if (sql.includes('total_invoiced')) {
      return { rows: [{ total_invoiced: '40000.00' }] };
    }
    if (sql.includes('total_paid')) {
      return { rows: [{ total_paid: '15000.00' }] };
    }
    return { rows: [] };
  };

  const { getPartnerPortalSummary } = loadController();
  const req = {
    user: reqUser,
    query: { partnerId },
    headers: {}
  };
  const res = createResponse();
  await getPartnerPortalSummary(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.partner.name, 'شركة الأهرام للمشروبات والتوريدات');
  assert.equal(res.body.partner.type, 'SUPPLIER');
  assert.equal(res.body.financialPosition.totalInvoiced, 40000.00);
  assert.equal(res.body.financialPosition.totalPaid, 15000.00);
  assert.equal(res.body.financialPosition.netOutstandingBalance, 25000.00); // 40000 - 15000
  assert.equal(res.body.openPurchaseOrders.length, 1);
  assert.equal(res.body.submittedSupplierInvoices.length, 1);
});

test('Statement of Account (SOA): generates chronologically ordered ledger with accurate cumulative running balance', async () => {
  const reqUser = {
    userId: 'u-user-1',
    companyId: 'comp-portal-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'محاسب الموردين',
    roleCode: 'ADMIN'
  };

  const partnerId = 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e';

  database.queryWithTenant = async (companyId, sql, params) => {
    if (sql.includes('SELECT id, code, name_ar, partner_type FROM partners')) {
      return {
        rows: [{
          id: partnerId,
          code: 'CUST-201',
          name_ar: 'شركة النور للتجارة الحديثة',
          partner_type: 'CUSTOMER'
        }]
      };
    }
    if (sql.includes('FROM invoices')) {
      return {
        rows: [
          { id: 'inv-1', doc_number: 'INV-101', trans_date: '2026-10-01', amount: 10000.00, trans_desc: 'فاتورة مبيعات' },
          { id: 'inv-2', doc_number: 'INV-102', trans_date: '2026-10-15', amount: 5000.00, trans_desc: 'فاتورة مبيعات' }
        ]
      };
    }
    if (sql.includes('FROM partner_payment_receipts')) {
      return {
        rows: [
          { id: 'pay-1', doc_number: 'RC-901', trans_date: '2026-10-10', amount: 6000.00, trans_desc: 'سند قبض نقدي' }
        ]
      };
    }
    return { rows: [] };
  };

  const { getPartnerStatementOfAccount } = loadController();
  const req = {
    user: reqUser,
    query: { partnerId, startDate: '2026-10-01', endDate: '2026-10-31' },
    headers: {}
  };
  const res = createResponse();
  await getPartnerStatementOfAccount(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.partner.name, 'شركة النور للتجارة الحديثة');
  assert.equal(res.body.lines.length, 3);

  // Line 1: Oct 1: Invoice +10000 => running = 10000
  assert.equal(res.body.lines[0].date, '2026-10-01');
  assert.equal(res.body.lines[0].debit, 10000.00);
  assert.equal(res.body.lines[0].credit, 0.00);
  assert.equal(res.body.lines[0].runningBalance, 10000.00);

  // Line 2: Oct 10: Payment -6000 => running = 4000
  assert.equal(res.body.lines[1].date, '2026-10-10');
  assert.equal(res.body.lines[1].debit, 0.00);
  assert.equal(res.body.lines[1].credit, 6000.00);
  assert.equal(res.body.lines[1].runningBalance, 4000.00);

  // Line 3: Oct 15: Invoice +5000 => running = 9000
  assert.equal(res.body.lines[2].date, '2026-10-15');
  assert.equal(res.body.lines[2].debit, 5000.00);
  assert.equal(res.body.lines[2].credit, 0.00);
  assert.equal(res.body.lines[2].runningBalance, 9000.00);

  assert.equal(res.body.summary.closingBalance, 9000.00);
});

test('Supplier Invoice Upload & Duplicate Guard: validates math, inserts bill, and rejects duplicate submission', async () => {
  const reqUser = {
    userId: 'u-supp-1',
    companyId: 'comp-portal-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'مندوب المورد',
    roleCode: 'ADMIN'
  };

  const partnerId = 'c3d4e5f6-a7b8-9c0d-1e2f-3a4b5c6d7e8f';
  const invoiceNumber = 'BILL-2026-4412';

  // 1. Math validation: Total does not match subtotal + tax
  {
    const { submitSupplierInvoice } = loadController();
    const req = {
      user: reqUser,
      body: {
        partnerId,
        supplierInvoiceNumber: invoiceNumber,
        invoiceDate: '2026-11-02',
        subtotalAmount: 1000.00,
        taxAmount: 140.00,
        totalAmount: 1500.00 // Mismatch!
      }
    };
    const res = createResponse();
    await submitSupplierInvoice(req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /لا يتطابق مع المجموع/);
  }

  // 2. Successful Upload
  {
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('SELECT id, name_ar, partner_type FROM partners')) {
            return { rows: [{ id: partnerId, name_ar: 'مورد البضائع', partner_type: 'SUPPLIER' }] };
          }
          if (sql.includes('SELECT id FROM portal_supplier_invoices')) {
            return { rows: [] }; // No duplicate
          }
          if (sql.includes('INSERT INTO portal_supplier_invoices')) {
            return {
              rows: [{
                id: 'psi-new-1',
                company_id: companyId,
                partner_id: partnerId,
                supplier_invoice_number: params[3],
                subtotal_amount: params[6],
                tax_amount: params[7],
                total_amount: params[8],
                status: 'SUBMITTED'
              }]
            };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    const { submitSupplierInvoice } = loadController();
    const req = {
      user: reqUser,
      body: {
        partnerId,
        supplierInvoiceNumber: invoiceNumber,
        invoiceDate: '2026-11-02',
        subtotalAmount: 10000.00,
        taxAmount: 1400.00,
        totalAmount: 11400.00,
        attachmentDocRef: 'doc_hash_sha256_9988.pdf'
      }
    };
    const res = createResponse();
    await submitSupplierInvoice(req, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.invoice.status, 'SUBMITTED');
    assert.equal(res.body.invoice.total_amount, 11400.00);
  }

  // 3. Duplicate Prevention: rejects already uploaded invoice number
  {
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('SELECT id, name_ar, partner_type FROM partners')) {
            return { rows: [{ id: partnerId, name_ar: 'مورد البضائع' }] };
          }
          if (sql.includes('SELECT id FROM portal_supplier_invoices')) {
            return { rows: [{ id: 'psi-existing-id' }] }; // DUPLICATE!
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    const { submitSupplierInvoice } = loadController();
    const req = {
      user: reqUser,
      body: {
        partnerId,
        supplierInvoiceNumber: invoiceNumber,
        invoiceDate: '2026-11-02',
        subtotalAmount: 10000.00,
        taxAmount: 1400.00,
        totalAmount: 11400.00
      }
    };
    const res = createResponse();
    await submitSupplierInvoice(req, res);
    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /مسجلة مسبقاً/);
  }
});

test('Accountant Review Lifecycle: approves supplier invoice for payment with audit notes', async () => {
  const reqUser = {
    userId: 'u-accountant-1',
    companyId: 'comp-portal-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'رئيس حسابات الموردين',
    roleCode: 'ADMIN'
  };

  const invoiceId = 'd4e5f6a7-b8c9-0d1e-2f3a-4b5c6d7e8f9a';

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('UPDATE portal_supplier_invoices')) {
          return {
            rows: [{
              id: invoiceId,
              status: params[0],
              review_notes: params[1],
              reviewed_by: params[2]
            }]
          };
        }
        if (sql.includes('SELECT') && sql.includes('portal_supplier_invoices')) {
          return {
            rows: [{
              id: invoiceId,
              supplier_name: 'شركة النصر للاستيراد',
              total_amount: 50000.00,
              status: 'SUBMITTED'
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { reviewAndApproveSupplierInvoice } = loadController();
  const req = {
    user: reqUser,
    params: { id: invoiceId },
    body: {
      decision: 'APPROVED_FOR_PAYMENT',
      reviewNotes: 'تمت مطابقة الفاتورة مع أمر الشراء وأمر الاستلام المخزني بنجاح.'
    }
  };
  const res = createResponse();
  await reviewAndApproveSupplierInvoice(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.invoice.status, 'APPROVED_FOR_PAYMENT');
  assert.match(res.body.message, /جاهزة للتسوية والصرف/);
});

test('Electronic Balance Confirmation: produces cryptographic signature on match, and records dispute on variance', async () => {
  const reqUser = {
    userId: 'u-auditor-1',
    companyId: 'comp-portal-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'المراجع الخارجي والشريك',
    roleCode: 'ADMIN'
  };

  const partnerId = 'e5f6a7b8-c9d0-1e2f-3a4b-5c6d7e8f9a0b';

  // 1. Matched Balance: Status = CONFIRMED + SHA-256 Signature
  {
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('total_invoiced')) {
            return { rows: [{ total_invoiced: '100000.00' }] };
          }
          if (sql.includes('total_paid')) {
            return { rows: [{ total_paid: '40000.00' }] };
          }
          // System balance = 60000.00
          if (sql.includes('INSERT INTO portal_soa_reconciliations')) {
            return {
              rows: [{
                id: 'soa-recon-1',
                system_balance: params[3],
                partner_claimed_balance: params[4],
                variance_amount: params[5],
                status: params[6],
                signature_hash: params[9]
              }]
            };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    const { submitPartnerBalanceConfirmation } = loadController();
    const req = {
      user: reqUser,
      body: {
        partnerId,
        asOfDate: '2026-11-02',
        partnerClaimedBalance: 60000.00, // Exact match with 100,000 - 40,000
        confirmedByName: 'م. أيمن عبد الرحيم المدير المالي للشريك'
      }
    };
    const res = createResponse();
    await submitPartnerBalanceConfirmation(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.reconciliation.status, 'CONFIRMED');
    assert.equal(res.body.reconciliation.variance_amount, 0.00);
    assert.ok(res.body.reconciliation.signature_hash.length === 64, 'Signature must be a 64-char SHA256 hex string');
  }

  // 2. Variance Discrepancy: Status = DISPUTED
  {
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('total_invoiced')) return { rows: [{ total_invoiced: '100000.00' }] };
          if (sql.includes('total_paid')) return { rows: [{ total_paid: '40000.00' }] };
          // System balance = 60000.00, partner claims 55000.00 (variance -5000)
          if (sql.includes('INSERT INTO portal_soa_reconciliations')) {
            return {
              rows: [{
                id: 'soa-recon-2',
                system_balance: params[3],
                partner_claimed_balance: params[4],
                variance_amount: params[5],
                status: params[6],
                dispute_reason: params[7]
              }]
            };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    const { submitPartnerBalanceConfirmation } = loadController();
    const req = {
      user: reqUser,
      body: {
        partnerId,
        asOfDate: '2026-11-02',
        partnerClaimedBalance: 55000.00,
        confirmedByName: 'م. أيمن عبد الرحيم',
        disputeReason: 'توجد فاتورة مرتجع بضاعة رقم RT-10 بقيمة 5000 جنيه لم تُسجل بعد في دفاتركم.'
      }
    };
    const res = createResponse();
    await submitPartnerBalanceConfirmation(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.reconciliation.status, 'DISPUTED');
    assert.equal(res.body.reconciliation.variance_amount, -5000.00);

    // 3. Provision Access Key
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('FROM partners')) {
            return { rows: [{ id: partnerId, name_ar: 'شركة الأمل' }] };
          }
          if (sql.includes('INSERT INTO portal_partner_accounts')) {
            return {
              rows: [{
                partner_id: partnerId,
                portal_role: params[2],
                access_key: params[3],
                portal_email: params[4],
                is_active: true
              }]
            };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    const { provisionPartnerPortalAccess } = loadController();
    const provReq = {
      user: reqUser,
      body: {
        partnerId,
        portalEmail: 'finance@alamal.com',
        portalRole: 'SUPPLIER'
      }
    };
    const provRes = createResponse();
    await provisionPartnerPortalAccess(provReq, provRes);
    assert.equal(provRes.statusCode, 201);
    assert.ok(provRes.body.account.access_key.startsWith('nzm_b2b_'));
  }
});
