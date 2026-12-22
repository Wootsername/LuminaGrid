'use strict';

const path = require('node:path');
const { HttpError } = require('./auth-middleware');
const ReportExporter = require(path.resolve(__dirname, '../../js/report-exporter.js'));

const AUTHORIZED_ROLES = new Set(['super', 'finance']);

function createAnalyticsService({ db, audit }) {
  async function generateReportData(actor, { reportType = 'energy_summary', timeframe = 'monthly', startDate = '', endDate = '' } = {}) {
    if (!AUTHORIZED_ROLES.has(actor.role)) {
      throw new HttpError(403, 'forbidden', 'Your role is not authorized to access financial energy reports.');
    }
    // Strictly read ONLY energy_monthly, streetlight, and system_config — NEVER sensor_reading or fault_report!
    const [monthlySnap, streetlightsSnap, configSnap] = await Promise.all([
      db.ref('energy_monthly').once('value'),
      db.ref('streetlight').once('value'),
      db.ref('system_config').once('value'),
    ]);

    const monthly = monthlySnap.val() || {};
    const streetlights = Object.values(streetlightsSnap.val() || {}).filter(Boolean);
    const config = configSnap.val() || {};
    const ratePerKwh =
      typeof config.energy_rate_per_kwh === 'number' && Number.isFinite(config.energy_rate_per_kwh)
        ? config.energy_rate_per_kwh
        : 13.6;

    try {
      return ReportExporter.buildAuthorizedEnergyReport({
        role: actor.role,
        reportType,
        timeframe,
        startDate,
        endDate,
        ratePerKwh,
        monthly,
        streetlights,
        config,
      });
    } catch (err) {
      throw new HttpError(400, 'invalid_report_params', err && err.message ? err.message : 'Invalid report parameters.');
    }
  }

  async function exportReport(actor, { format = 'csv', reportType = 'energy_summary', timeframe = 'monthly', startDate = '', endDate = '' } = {}) {
    const fmt = String(format || 'csv').trim().toLowerCase();
    if (!['csv', 'xlsx', 'pdf', 'docx'].includes(fmt)) {
      throw new HttpError(400, 'invalid_format', 'Export format must be csv, xlsx, pdf, or docx.');
    }
    const report = await generateReportData(actor, { reportType, timeframe, startDate, endDate });

    let bytes;
    let contentType;
    let ext;
    if (fmt === 'csv') {
      bytes = Buffer.from(ReportExporter.generateCsvBytes(report));
      contentType = 'text/csv; charset=utf-8';
      ext = 'csv';
    } else if (fmt === 'xlsx') {
      bytes = Buffer.from(ReportExporter.generateXlsxBytes(report));
      contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      ext = 'xlsx';
    } else if (fmt === 'pdf') {
      bytes = Buffer.from(ReportExporter.generatePdfBytes(report));
      contentType = 'application/pdf';
      ext = 'pdf';
    } else {
      bytes = Buffer.from(ReportExporter.generateDocxBytes(report));
      contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      ext = 'docx';
    }

    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `luminagrid-${reportType}-${timeframe}-${stamp}.${ext}`;

    await audit.recordAudit({
      actor,
      action: 'ENERGY_REPORT_EXPORT',
      target: `reports/energy.${ext}`,
      details: { format: ext, reportType, timeframe, startDate: startDate || null, endDate: endDate || null, bytes: bytes.length },
    });

    return { bytes, contentType, filename, report };
  }

  return {
    generateReportData,
    exportReport,
  };
}

module.exports = { createAnalyticsService };
