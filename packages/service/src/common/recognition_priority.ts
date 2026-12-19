export type RecognitionPriority = 'local' | 'qq';

export const DEFAULT_RECOGNITION_PRIORITIES = { ocr: 'qq', voice: 'qq' } as const satisfies Record<
  'ocr' | 'voice',
  RecognitionPriority
>;
