import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

const BEARER_HEADER_PATTERN = /^bearer ([^\s]+)$/i;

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
    const match = typeof authHeader === 'string' ? BEARER_HEADER_PATTERN.exec(authHeader) : null;
    const token = match?.[1] ?? '';

    if (
      token.length === 0 ||
      expectedToken.length === 0 ||
      !timingSafeEquals(token, expectedToken)
    ) {
      reply.header('WWW-Authenticate', 'Bearer');
      return reply.code(401).send({
        ok: false,
        message: 'Unauthorized.',
      });
    }
  };
}

export const createAdminAuthPreHandler = createBearerAuthPreHandler;
