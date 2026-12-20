import type { FastifyPluginAsync } from 'fastify';
import { consolePage } from './page';

/**
 * Open on purpose: the page holds no data and no secret, it asks for the token itself. A static
 * route, so `GET /console` never reaches `GET /:code` and never counts as a failed lookup.
 */
export const consoleRoutes: FastifyPluginAsync = async (app) => {
  app.get('/console', async (_request, reply) =>
    reply
      .code(200)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(consolePage),
  );
};
