import { isAllTimeYear, reportPeriodLabel } from '@weq/service/report-time';

export function annualReportExportOutput(year: number, extension: 'html' | 'pdf' | 'png') {
  const prefix = isAllTimeYear(year) ? 'QQ聊天报告' : 'QQ年度报告';
  return {
    kind: 'file' as const,
    name: `${prefix}_${reportPeriodLabel(year)}${extension === 'png' ? '_长图' : ''}`,
    extension,
  };
}
