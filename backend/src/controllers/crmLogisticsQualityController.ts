import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const getCrmPipelineAndLogistics = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [deals, shipments, tickets] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM crm_deals WHERE company_id = $1 ORDER BY created_at DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM logistics_shipments WHERE company_id = $1 ORDER BY delivered_at DESC NULLS FIRST', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM quality_maintenance_tickets WHERE company_id = $1 ORDER BY created_at DESC', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      deals: deals.rows,
      shipments: shipments.rows,
      qualityTickets: tickets.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const convertQuotationToInvoice = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { dealCode, clientName = 'عميل مؤسسي', title = 'توريد أجهزة وأنظمة', productSku = 'PRD-101', qty = 1, amount = 0, taxRate = 14 } = req.body;

  const netSubtotal = round2(amount);
  const vatAmount = round2(netSubtotal * (Number(taxRate) / 100));
  const grandTotal = round2(netSubtotal + vatAmount);

  if (netSubtotal <= 0) {
    return res.status(400).json({ error: 'قيمة عرض السعر يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = dealCode || `CRM-${Date.now().toString().slice(-5)}`;
      await client.query(
        `INSERT INTO crm_deals (company_id, branch_id, deal_code, client_name, title, product_sku, qty, estimated_value, probability, stage)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 100, 'WON_INVOICED')
         ON CONFLICT (company_id, deal_code)
         DO UPDATE SET stage = 'WON_INVOICED', probability = 100`,
        [companyId, user.branchId, code, clientName, title, productSku, qty, netSubtotal]
      );

      const invNumber = `INV-CRM-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-${invNumber}`,
        sourceModule: 'CRM_QUOTATION',
        sourceReference: code,
        description: `تحويل عرض سعر CRM (${code}) للعميل (${clientName}) إلى فاتورة مبيعات ضريبية #${invNumber}`,
        lines: [
          { accountCode: '1103', debit: grandTotal, credit: 0, note: `مديونية العميل (${clientName}) عن فاتورة ${invNumber}` },
          { accountCode: '4101', debit: 0, credit: netSubtotal, note: `صافي إيرادات مبيعات عرض السعر (${code})` },
          ...(vatAmount > 0 ? [{ accountCode: '2102', debit: 0, credit: vatAmount, note: `ضريبة القيمة المضافة 14% للفاتورة ${invNumber}` }] : [])
        ]
      });

      const invRes = await client.query(
        `INSERT INTO invoices
         (company_id, branch_id, invoice_number, invoice_type, subtotal, tax_amount, total_amount, payment_status, einvoice_status, journal_entry_id, created_by)
         VALUES ($1, $2, $3, 'SALES', $4, $5, $6, 'CREDIT', 'PENDING', $7, $8)
         RETURNING *`,
        [companyId, user.branchId, invNumber, netSubtotal, vatAmount, grandTotal, je.journalEntryId, user.userId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول المبيعات CRM',
        roleName: user.roleCode,
        actionType: 'CRM_CONVERT_INVOICE',
        moduleName: 'إدارة علاقات العملاء CRM',
        entityReference: invNumber,
        details: `تحويل عرض السعر (${code}) للعميل (${clientName}) إلى فاتورة مبيعات (${invNumber}) بقيمة ${grandTotal}`
      });

      return { dealCode: code, invoice: invRes.rows[0], journalEntry: je };
    });

    res.status(201).json({
      status: 'CONVERTED_TO_INVOICE',
      ...result
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const confirmShipmentDeliveryPod = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { shipmentCode, invoiceRef = 'INV-901', customerName = 'عميل مؤسسي', destination = 'القاهرة', vehicleInfo = 'مركبة نقل #1', driverName = 'سائق التوزيع', shippingCost = 0 } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = shipmentCode || `SHP-${Date.now().toString().slice(-5)}`;
      const shRes = await client.query(
        `INSERT INTO logistics_shipments
         (company_id, branch_id, shipment_code, invoice_ref, customer_name, destination, vehicle_info, driver_name, shipping_cost, status, delivered_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'DELIVERED_POD', NOW())
         ON CONFLICT (company_id, shipment_code)
         DO UPDATE SET status = 'DELIVERED_POD', delivered_at = NOW()
         RETURNING *`,
        [companyId, user.branchId, code, invoiceRef, customerName, destination, vehicleInfo, driverName, round2(shippingCost)]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول اللوجستيات',
        roleName: user.roleCode,
        actionType: 'SHIPMENT_POD_CONFIRMED',
        moduleName: 'الشحن والأسطول اللوجستي',
        entityReference: code,
        details: `تأكيد تسليم الشحنة (${code}) للعميل (${customerName}) وإثبات التوقيع الإلكتروني POD`
      });

      return shRes.rows[0];
    });

    res.json({ status: 'DELIVERED_POD', shipment: result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const approveQualityOrSlaTicket = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { ticketCode, ticketType = 'QC_INSPECTION', itemDescription = 'فحص جودة دفعة واردة', inspectorName = 'مهندس الجودة' } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = ticketCode || `QC-${Date.now().toString().slice(-5)}`;
      const tkRes = await client.query(
        `INSERT INTO quality_maintenance_tickets
         (company_id, branch_id, ticket_code, ticket_type, item_description, inspector_name, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'PASSED_APPROVED')
         ON CONFLICT (company_id, ticket_code)
         DO UPDATE SET status = 'PASSED_APPROVED'
         RETURNING *`,
        [companyId, user.branchId, code, ticketType, itemDescription, inspectorName]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مهندس الجودة',
        roleName: user.roleCode,
        actionType: 'QC_SLA_APPROVED',
        moduleName: 'إدارة الجودة والصيانة SLA',
        entityReference: code,
        details: `اعتماد مطابقة الجودة/الصيانة للتذكرة (${code} - ${itemDescription})`
      });

      return tkRes.rows[0];
    });

    res.json({ status: 'PASSED_APPROVED', ticket: result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const getCrmDeals = getCrmPipelineAndLogistics;
export const convertCrmDealToInvoice = convertQuotationToInvoice;
export const confirmShipmentPod = confirmShipmentDeliveryPod;
export const approveQualityTicket = approveQualityOrSlaTicket;
