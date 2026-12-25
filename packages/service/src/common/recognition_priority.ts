export type RecognitionPriority = 'local' | 'qq';

export const DEFAULT_RECOGNITION_PRIORITIES = {
  ocr: 'local',
  voice: 'local',
} as const satisfies Record<'ocr' | 'voice', RecognitionPriority>;
