import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function timingSafeEquals(provided: string, expected: string): boolean {
  return crypto.timingSafeEqual(sha256(provided), sha256(expected));
}

export function createBearerAuthPreHandler(expectedToken: string) {
  return async function bearerAuthPreHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | void> {
    const authHeader = request.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return reply.code(401).send({
        ok: false,
        message: 'Unauthorized.',
      });
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (
      token.length === 0 ||
      expectedToken.length === 0 ||
      !timingSafeEquals(token, expectedToken)
    ) {
      return reply.code(401).send({
        ok: false,
        message: 'Unauthorized.',
      });
    }
  };
}

export const createAdminAuthPreHandler = createBearerAuthPreHandler;
