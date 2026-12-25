import { stabilizeRows } from './stableRows';

const fieldSelector =
  '.weq-profile-data-row, .weq-profile-section-head, .weq-profile-disclosure-head, .weq-contact-description, .weq-profile-entry-row';

export function stabilizeProfile(body: HTMLElement, content: HTMLElement) {
  return stabilizeRows(body, content, fieldSelector);
}
