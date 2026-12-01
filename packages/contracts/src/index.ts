import { z } from 'zod';

export const bodySystemIdSchema = z.enum([
  'cardiovascular',
  'endocrine_metabolic',
  'hepatobiliary',
  'renal_urinary',
  'digestive',
  'respiratory',
  'hematology_immune',
  'musculoskeletal',
  'neurological',
  'sensory_oral',
  'reproductive',
  'dermatological'
]);

export type BodySystemId = z.infer<typeof bodySystemIdSchema>;

export * from './v4-ipc.js';
