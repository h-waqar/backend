import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function timingSafeEquals(provided: string, expected: string): boolean {
  return crypto.timingSafeEqual(sha256(provided), sha256(expected));
}

export function createAdminAuthPreHandler(adminApiKey: string) {
  return async function adminAuthPreHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      await reply.code(401).send({
        ok: false,
        message: 'Unauthorized. Provide a valid Bearer API key.',
      });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (token.length === 0 || !timingSafeEquals(token, adminApiKey)) {
      await reply.code(401).send({
        ok: false,
        message: 'Unauthorized. Invalid API key.',
      });
      return;
    }
  };
}
