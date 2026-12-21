import { z } from 'zod/v3';
import {
  DEFAULT_DEBUG_PACKET_TIMEOUT_MS,
  MAX_DEBUG_PACKET_TIMEOUT_MS,
} from '@weq/service/debug-packet';
import { executeDebugPacket, getDebugPacketStatus } from '../../debug_packet';
import { procedure, router } from '../trpc';

export const debugPacketInputSchema = z.object({
  cmd: z.string().trim().min(1, '请填写命令字。').max(256),
  kind: z.enum(['auto', 'oidb', 'raw']).default('auto'),
  body: z
    .string()
    .max(4 * 1024 * 1024)
    .default(''),
  encoding: z.enum(['auto', 'hex', 'base64']).default('auto'),
  isUid: z.boolean().default(false),
  stripEnvelope: z.boolean().default(true),
  signMode: z.enum(['auto', 'sign', 'unsigned']).default('auto'),
  vmMode: z.union([z.literal(2), z.literal(3)]).optional(),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(MAX_DEBUG_PACKET_TIMEOUT_MS)
    .default(DEFAULT_DEBUG_PACKET_TIMEOUT_MS),
});

export const debugPacketRouter = router({
  status: procedure.query(() => getDebugPacketStatus()),
  send: procedure
    .input(debugPacketInputSchema)
    .mutation(({ input }) => executeDebugPacket(input, 'ui')),
});
