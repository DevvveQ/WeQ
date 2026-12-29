export { QQMailService } from './client';
export {
  MailAuth,
  MAIL_DEVICE_COOKIE_KEYS,
  buildMailLoginForm,
  buildMailLoginJumpUrl,
  parseMailLoginResponse,
  type MailAuthOptions,
  type MailDeviceCookieStore,
  type MailNative,
} from './auth';
export {
  MailHttp,
  mailRequestTarget,
  MAIL_LOCAL_HOST,
  type MailHttpOptions,
  type MailRequest,
  type MailResponse,
  type MailTransport,
} from './http';
export { MailFailure } from './types';
export { exportMailMessages, exportAllMailMessages, previewMailExport } from './export';
export type {
  MailAddress,
  MailFolder,
  MailSummary,
  MailDetail,
  MailAttachment,
  MailPage,
  MailComposeInput,
  MailListInput,
  MailExportFilter,
  MailStatus,
  MailEvent,
  MailMutation,
  MailAction,
  MailNotice,
} from './types';
