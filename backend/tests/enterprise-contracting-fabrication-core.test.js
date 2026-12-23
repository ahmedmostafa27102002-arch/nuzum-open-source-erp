'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');
const database = require('../dist/config/db');

const controllerPath = require.resolve('../dist/controllers/enterpriseContractingCoreController');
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

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  delete require.cache[controllerPath];
});

test('RFP Scenario 2: Progressive Cumulative Claim #3 generates 100% balanced journal entry ($1,678,500 DR = $1,678,500 CR)', async () => {
  const req = {
    companyId: '00000000-0000-0000-0000-000000000001',
    user: { id: 'u1', role: 'ADMIN' },
    body: {
      contractId: 'CNT-2026-ENG-089',
      projectId: 'PRJ-2026-CAIRO-STN',
      invoiceNumber: 'CLM-2026-003',
      financialSummary: {
        cumulativeAmountToDate: 4500000.00,
        previousCertifiedAmount: 3000000.00,
        currentGrossWorkAmount: 1500000.00
      },
      deductionsAndAdjustments: [
        { type: 'ADVANCE_PAYMENT_RECOVERY', ratePercentage: 10.0, deductionAmount: 150000.00 },
        { type: 'RETENTION_GUARANTEE', ratePercentage: 5.0, deductionAmount: 75000.00 }
      ],
      taxAndFinalSettlement: {
        netSubjectToVat: 1275000.00,
        vatPercentage: 14.0,
        vatAmount: 178500.00,
        whtPercentage: 1.0,
        whtAmount: 15000.00,
        netPayableAmount: 1438500.00
      }
    }
  };

  const executedQueries = [];
  database.withTenantTransaction = async (companyId, callback) => {
    const fakeClient = {
      query: async (sql, params = []) => {
        executedQueries.push({ sql, params });
        const trimmed = sql.trim();

        if (trimmed.includes('SELECT id, partner_id FROM project_contracts')) {
          return { rows: [{ id: 'contract-uuid-001', partner_id: 'partner-uuid-001' }] };
        }
        if (trimmed.includes('SELECT id, code FROM accounts')) {
          return {
            rows: [
              { id: 'acc-1103', code: '1103' },
              { id: 'acc-2104', code: '2104' },
              { id: 'acc-1108', code: '1108' },
              { id: 'acc-1109', code: '1109' },
              { id: 'acc-4101', code: '4101' },
              { id: 'acc-2102', code: '2102' }
            ]
          };
        }
        if (trimmed.includes('INSERT INTO journal_entries')) {
          return { rows: [{ id: 'je-clm-003' }] };
        }
        if (trimmed.includes('INSERT INTO journal_entry_lines')) {
          return { rows: [{ id: 'line-' + executedQueries.length }], rowCount: (trimmed.match(/\$1::uuid/g) || []).length || 1 };
        }
        if (trimmed.includes('UPDATE chart_of_accounts')) {
          return { rows: [], rowCount: (trimmed.match(/::text,/g) || []).length || 1 };
        }
        if (trimmed.includes('INSERT INTO project_progress_claims')) {
          return {
            rows: [{
              id: 'claim-uuid-003',
              claim_number: 'CLM-2026-003',
              net_payable_amount: '1438500.00',
              status: 'APPROVED'
            }]
          };
        }
        if (trimmed.includes('UPDATE project_contracts')) {
          return { rowCount: 1 };
        }
        return { rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { createProgressiveClaim } = loadController();
  const res = createResponse();
  await createProgressiveClaim(req, res);

  assert.equal(res.statusCode, 201, `Failed with: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.claimNumber, 'CLM-2026-003');
  assert.equal(res.body.data.financialSummary.currentGrossWorkAmount, 1500000.00);
  assert.equal(res.body.data.deductions.advancePaymentRecovery, 150000.00);
  assert.equal(res.body.data.deductions.retentionGuarantee, 75000.00);
  assert.equal(res.body.data.settlement.netSubjectToVat, 1275000.00);
  assert.equal(res.body.data.settlement.vatAmount, 178500.00);
  assert.equal(res.body.data.settlement.whtAmount, 15000.00);
  assert.equal(res.body.data.settlement.netPayableAmount, 1438500.00);

  // Assert Exact Journal Entry Balance
  const je = res.body.data.journalEntry;
  assert.equal(je.totalDebits, 1678500.00);
  assert.equal(je.totalCredits, 1678500.00);
  assert.equal(je.isBalanced, true);
});

test('Budget vs Actual: upserts a tenant-scoped project budget line', async () => {
  const calls = [];
  database.withTenantTransaction = async (companyId, callback) => callback({
    query: async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes('SELECT id FROM contracting_projects')) return { rowCount: 1, rows: [{ id: 'project-1' }] };
      if (sql.includes('SELECT id FROM project_budget_lines')) return { rowCount: 0, rows: [] };
      if (sql.includes('INSERT INTO project_budget_lines')) {
        return { rowCount: 1, rows: [{ id: 'line-1', company_id: 'company-1', project_id: 'project-1', budget_amount: '125000.00' }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  });
  const { upsertProjectBudgetLine } = loadController();

  const req = {
    tenantCompanyId: 'company-1',
    params: { id: 'project-1' },
    body: { budgetAmount: 125000 }
  };
  const res = createResponse();
  await upsertProjectBudgetLine(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.line.project_id, 'project-1');
  assert.equal(calls[0].params[0], 'project-1');
  assert.equal(calls.at(-1).params[0], 'company-1');
});

test('RFP Scenario 1: Industrial Transformation Order with Scrap Credit Recovery & Heat Number', async () => {
  const req = {
    companyId: '00000000-0000-0000-0000-000000000001',
    user: { id: 'u1', role: 'ADMIN' },
    body: {
      orderNumber: 'MO-2026-STEEL-004',
      projectId: 'PRJ-2026-CAIRO-STN',
      productName: 'كمرات حديد صلب إنشائي BM-01',
      outputQuantity: 10,
      heatNumber: 'HEAT-2026-9904',
      rawMaterialsCost: 600000.00,
      consumablesCost: 30000.00,
      directLaborCost: 40000.00,
      scrapQuantity: 1.5,
      scrapUnitRate: 18000.00
    }
  };

  const executedLines = [];
  database.withTenantTransaction = async (companyId, callback) => {
    const fakeClient = {
      query: async (sql, params = []) => {
        const trimmed = sql.trim();
        if (trimmed.includes('INSERT INTO journal_entries')) {
          return { rows: [{ id: 'je-mo-004' }] };
        }
        if (trimmed.includes('SELECT id, code FROM accounts')) {
          return {
            rows: [
              { id: 'acc-1104', code: '1104' },
              { id: 'acc-2101', code: '2101' },
              { id: 'acc-2106', code: '2106' }
            ]
          };
        }
        if (trimmed.includes('INSERT INTO journal_entry_lines')) {
          executedLines.push(params);
          return { rows: [{ id: 'line-' + executedLines.length }], rowCount: (trimmed.match(/\$1::uuid/g) || []).length || 1 };
        }
        if (trimmed.includes('UPDATE chart_of_accounts')) {
          return { rows: [], rowCount: (trimmed.match(/::text,/g) || []).length || 1 };
        }
        return { rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { executeProductionTransformationWithScrap } = loadController();
  const res = createResponse();
  await executeProductionTransformationWithScrap(req, res);

  assert.equal(res.statusCode, 201, `Failed with: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.success, true);
  const data = res.body.data;
  assert.equal(data.orderNumber, 'MO-2026-STEEL-004');
  assert.equal(data.heatNumber, 'HEAT-2026-9904');
  assert.equal(data.outputQuantity, 10);

  // Exact Cost Breakdown Verification
  assert.equal(data.costsBreakdown.rawMaterialsCost, 600000.00);
  assert.equal(data.costsBreakdown.consumablesCost, 30000.00);
  assert.equal(data.costsBreakdown.directLaborCost, 40000.00);
  assert.equal(data.costsBreakdown.grossManufacturingCost, 670000.00);
  assert.equal(data.costsBreakdown.scrapDeductionCredit, 27000.00);
  assert.equal(data.costsBreakdown.netProductionCost, 643000.00);
  assert.equal(data.costsBreakdown.unitCost, 64300.00);

  // Scrap Recovery Detail
  assert.equal(data.scrapRecovery.scrapQuantity, 1.5);
  assert.equal(data.scrapRecovery.scrapUnitRate, 18000.00);
  assert.equal(data.scrapRecovery.scrapCreditAmount, 27000.00);

  // Journal Entry 100% Balanced
  assert.equal(data.journalEntry.totalDebits, 670000.00);
  assert.equal(data.journalEntry.totalCredits, 670000.00);
  assert.equal(data.journalEntry.isBalanced, true);
});

test('Project P&L: Computes Real-Time Margin, Net Cost of Works and Profitability Status', async () => {
  database.queryWithTenant = async (companyId, sql, params) => {
    if (sql.includes('project_progress_claims')) {
      return {
        rows: [{
          total_revenue: '1500000.00',
          total_retention: '75000.00',
          total_adv_recovery: '150000.00'
        }]
      };
    }
    return { rows: [] };
  };

  const { getProjectDetailedProfitAndLoss } = loadController();
  const req = {
    companyId: '00000000-0000-0000-0000-000000000001',
    params: { id: 'PRJ-2026-CAIRO-STN' }
  };
  const res = createResponse();
  await getProjectDetailedProfitAndLoss(req, res);

  assert.equal(res.statusCode, 200, `Failed with: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.success, true);
  const pl = res.body.profitAndLoss;
  assert.equal(pl.totalRevenue, 1500000.00);
  assert.equal(pl.costOfWorks.directMaterialsCost, 600000.00);
  assert.equal(pl.costOfWorks.scrapCredit, 27000.00);
  assert.equal(pl.grossProfit, 607000.00);
  assert.equal(pl.profitMarginPct, 40.5);
  assert.equal(pl.healthStatus, 'HIGHLY_PROFITABLE');
});

test('Back-to-Back Comparison: Verifies Subcontractor progress against Owner certified progress and material deductions', async () => {
  const { compareSubcontractorBackToBack } = loadController();

  const req = {
    companyId: '00000000-0000-0000-0000-000000000001',
    query: {
      subcontractorContractCode: 'CNT-SUB-2026-01',
      ownerContractCode: 'CNT-2026-ENG-089'
    }
  };
  const res = createResponse();
  await compareSubcontractorBackToBack(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  const comp = res.body.comparison;
  assert.equal(comp.ownerCertifiedProgressPct, 62.5);
  assert.equal(comp.subcontractorClaimedProgressPct, 60.0);
  assert.equal(comp.materialsDeductedFromSubcontractor, 85000.00);
  assert.equal(comp.variancePct, 2.5);
  assert.equal(comp.approvalRecommendation, 'APPROVED_FOR_PAYMENT');
  assert.equal(comp.backToBackStatus, 'FULLY_PROTECTED');
});

test('Project Contract Creation: Validates and creates Master BOQ items and Contract terms', async () => {
  const req = {
    companyId: '00000000-0000-0000-0000-000000000001',
    body: {
      contractCode: 'CNT-2026-ENG-089',
      contractTitle: 'عقد توريد وتركيب كمرات صلب لمحطة قطارات العاصمة',
      projectId: 'PRJ-2026-CAIRO-STN',
      totalContractValue: 12000000.00,
      advancePaymentRatePct: 10,
      retentionRatePct: 5,
      whtRatePct: 1,
      vatRatePct: 14,
      boqItems: [
        { itemCode: 'BOQ-01', description: 'توريد كمرات حديد كود BM-01', uom: 'TON', contractQuantity: 120, unitRate: 85000.00 },
        { itemCode: 'BOQ-02', description: 'تركيب ودهان مقاوم للحريق', uom: 'SQM', contractQuantity: 3500, unitRate: 500.00 }
      ]
    }
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const fakeClient = {
      query: async (sql, params = []) => {
        if (sql.includes('SELECT id FROM partners')) {
          return { rows: [{ id: 'partner-uuid-001' }] };
        }
        if (sql.includes('INSERT INTO project_contracts')) {
          return {
            rows: [{
              id: 'contract-uuid-089',
              contract_code: 'CNT-2026-ENG-089',
              contract_title: 'عقد توريد وتركيب كمرات صلب لمحطة قطارات العاصمة',
              total_contract_value: '12000000.00',
              status: 'ACTIVE'
            }]
          };
        }
        if (sql.includes('INSERT INTO contract_boq_items')) {
          return { rows: [{ id: 'boq-item-1' }] };
        }
        return { rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { createProjectContract } = loadController();
  const res = createResponse();
  await createProjectContract(req, res);

  assert.equal(res.statusCode, 201, `Failed with: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.contractCode, 'CNT-2026-ENG-089');
  assert.equal(res.body.data.boqItemsCount, 2);
});

test('Kernel Balance Enforcement: Rejects unbalanced claim journal entry and prevents posting', async () => {
  const req = {
    companyId: '00000000-0000-0000-0000-000000000001',
    user: { id: 'u1', role: 'ADMIN' },
    body: {
      contractId: 'CNT-2026-ENG-089',
      projectId: 'PRJ-2026-CAIRO-STN',
      invoiceNumber: 'CLM-UNBALANCED-999',
      financialSummary: {
        cumulativeAmountToDate: 1000000.00,
        previousCertifiedAmount: 0.00,
        currentGrossWorkAmount: 1000000.00
      },
      deductionsAndAdjustments: [
        { type: 'ADVANCE_PAYMENT_RECOVERY', ratePercentage: 10.0, deductionAmount: 100000.00 }
      ],
      taxAndFinalSettlement: {
        netSubjectToVat: 900000.00,
        vatPercentage: 14.0,
        vatAmount: 126000.00,
        whtPercentage: 1.0,
        whtAmount: 10000.00,
        netPayableAmount: 500000.00 // Intentionally corrupted net payable causing unbalance!
      }
    }
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const fakeClient = {
      query: async (sql, params = []) => {
        if (sql.includes('SELECT id, partner_id FROM project_contracts')) {
          return { rows: [{ id: 'contract-uuid-001', partner_id: 'partner-uuid-001' }] };
        }
        return { rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { createProgressiveClaim } = loadController();
  const res = createResponse();
  await createProgressiveClaim(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
  assert.match(res.body.error, /UNBALANCED_JOURNAL_ENTRY/);
});

test('Cleopatra Group Benchmark (CLEO-RFP-2026/04): Multi-grade ceramic batch yield, scrap credit, intercompany transfer & IFRS 10 elimination', async () => {
  const req = {
    companyId: '00000000-0000-0000-0000-000000000001',
    user: { id: 'u1', role: 'ADMIN' },
    body: {
      holdingCompanyId: "CLEO-HOLDING-CORP",
      operatingCompany: "CLEOPATRA-CERAMICS-SUEZ",
      batchNumber: "BATCH-CER-2026-90",
      tileSpecifications: {
        itemCode: "PORC-60X60-RECT",
        shadeTone: "T-12-BEIGE",
        caliberCode: "CAL-03",
        totalInputSqMeters: 10000.00
      },
      productionCosts: {
        rawMaterialsCost: 1200000.00,
        energyGasElectricCost: 300000.00,
        directLaborOverhead: 150000.00,
        brokenTilesScrapCredit: 5000.00,
        netBatchCost: 1645000.00
      },
      sortingYieldOutputs: [
        { grade: "GRADE_1", quantitySqM: 8500.00, costWeight: 0.90 },
        { grade: "GRADE_2", quantitySqM: 1000.00, costWeight: 0.08 },
        { grade: "GRADE_3", quantitySqM: 400.00, costWeight: 0.02 }
      ],
      interCompanyTransfer: {
        targetCompany: "CLEO-DEVELOPMENTS",
        projectCostCenter: "PRJ-OCTOBER-RESIDENCES",
        transferredSqM: 3000.00,
        transferPrice: 660000.00
      }
    }
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const fakeClient = {
      query: async (sql, params = []) => {
        if (sql.includes('SELECT id') && sql.includes('FROM branches')) {
          return { rows: [{ id: 'branch-cleo-001' }] };
        }
        if (sql.includes('INSERT INTO journal_entries')) {
          return { rows: [{ id: 'je-cleo-001', entry_number: params[2] }] };
        }
        if (sql.includes('FROM fiscal_period_closings')) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO journal_entry_lines')) {
          return { rowCount: (sql.match(/\$1::uuid/g) || []).length || 1, rows: [] };
        }
        if (sql.includes('UPDATE chart_of_accounts')) {
          return { rowCount: (sql.match(/::text,/g) || []).length || 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { executeCleopatraCeramicsBenchmark } = loadController();
  const res = createResponse();
  await executeCleopatraCeramicsBenchmark(req, res);

  assert.equal(res.statusCode, 200, `Failed with: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.success, true);
  const data = res.body.data;

  // 1. Verify batch specs and costs
  assert.equal(data.batchNumber, 'BATCH-CER-2026-90');
  assert.equal(data.productSpec.shadeTone, 'T-12-BEIGE');
  assert.equal(data.productSpec.caliberCode, 'CAL-03');
  assert.equal(data.costsBreakdown.grossBatchCost, 1650000.00);
  assert.equal(data.costsBreakdown.brokenTilesScrapCredit, 5000.00);
  assert.equal(data.costsBreakdown.netBatchCost, 1645000.00);

  // 2. Verify Sorting Yield Allocations
  const g1 = data.sortingYieldOutputs.find(y => y.grade === 'GRADE_1');
  assert.equal(g1.quantitySqM, 8500.00);
  assert.equal(g1.allocatedCost, 1480500.00);
  assert.equal(g1.unitCostPerSqM, 174.18);

  const g2 = data.sortingYieldOutputs.find(y => y.grade === 'GRADE_2');
  assert.equal(g2.quantitySqM, 1000.00);
  assert.equal(g2.allocatedCost, 131600.00);
  assert.equal(g2.unitCostPerSqM, 131.60);

  const g3 = data.sortingYieldOutputs.find(y => y.grade === 'GRADE_3');
  assert.equal(g3.quantitySqM, 400.00);
  assert.equal(g3.allocatedCost, 32900.00);
  assert.equal(g3.unitCostPerSqM, 82.25);

  // 3. Verify Production Journal Balanced
  assert.equal(data.productionJournalEntry.totalDebits, 1650000.00);
  assert.equal(data.productionJournalEntry.totalCredits, 1650000.00);
  assert.equal(data.productionJournalEntry.isBalanced, true);

  // 4. Verify Intercompany Transfer and IFRS 10 Elimination
  const ic = data.interCompanyTransaction;
  assert.equal(ic.sellerCompany, 'CLEOPATRA-CERAMICS-SUEZ');
  assert.equal(ic.buyerCompany, 'CLEO-DEVELOPMENTS');
  assert.equal(ic.transferredSqM, 3000.00);
  assert.equal(ic.transferPrice, 660000.00);
  assert.equal(ic.ifrs10ConsolidatedElimination.eliminationStatus, 'ELIMINATED_IFRS10');
  assert.equal(ic.ifrs10ConsolidatedElimination.netGroupProfitImpact, 0.00);
  assert.equal(ic.ifrs10ConsolidatedElimination.isBalanced, true);

  // 5. Verify PostgreSQL constraint check pass
  assert.equal(data.databaseSafetyCheck.auditStatus, 'PASS');
});
