import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { updateDevFlow } from './update.mjs';

const html = await readFile(new URL('./view.html', import.meta.url), 'utf8');

export function createServer(listSessions, currentSession, workflow, listSharedRuns = async () => [], update = updateDevFlow, hideSession, listActiveSessions = listSessions) {
  const token = randomBytes(24).toString('hex');
  const base = `/${token}/`;
  let server;
  let opening;
  let updating = false;

  return {
    async open() {
      if (opening) return opening;
      server = createHttpServer(async (request, response) => {
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'");
        if (request.url === `${base}update` && request.method === 'POST') {
          const origin = `http://127.0.0.1:${server.address().port}`;
          if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
            response.writeHead(403).end();
            return;
          }
          if (updating) {
            response.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'An update is already running.' }));
            return;
          }
          updating = true;
          try {
            await update();
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Update complete. Restart Copilot CLI to load the updated extension and agent.' }));
          } catch (error) {
            response.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `Update failed: ${error.message}` }));
          } finally {
            updating = false;
          }
        } else if (request.url === `${base}instructions/open` && request.method === 'POST' && workflow) {
          const origin = `http://127.0.0.1:${server.address().port}`;
          if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
            response.writeHead(403).end();
            return;
          }
          try {
            let body = '';
            for await (const chunk of request) {
              body += chunk;
              if (Buffer.byteLength(body) > 40000) throw Object.assign(new Error('Request is too large.'), { statusCode: 413 });
            }
            let value;
            try { value = JSON.parse(body); } catch { throw Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 }); }
            if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.step !== 'string') {
              throw Object.assign(new Error('Request body must include an instruction step.'), { statusCode: 400 });
            }
            if (!['setup', 'planning', 'implementation', 'integration'].includes(value.step)) {
              throw Object.assign(new Error('Unknown instruction step.'), { statusCode: 400 });
            }
            const opened = await workflow.openInstruction(value.step);
            const cwd = await workflow.context();
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...opened, cwd }));
          } catch (error) {
            response.writeHead(error.statusCode || 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }));
          }
        } else if (request.url === `${base}queue` && request.method === 'POST' && workflow) {
          const origin = `http://127.0.0.1:${server.address().port}`;
          if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
            response.writeHead(403).end();
            return;
          }
          try {
            let body = '';
            for await (const chunk of request) {
              body += chunk;
              if (Buffer.byteLength(body) > 40000) throw new Error('Request is too large.');
            }
            const { prompt } = JSON.parse(body);
            const item = workflow.enqueue(prompt);
            response.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify(item));
          } catch (error) {
            response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }));
          }
        } else if (request.url?.startsWith(`${base}queue/`) && workflow) {
          const origin = `http://127.0.0.1:${server.address().port}`;
          if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
            response.writeHead(403).end();
            return;
          }
          const [encodedId, action, ...extra] = request.url.slice(`${base}queue/`.length).split('/');
          if (!encodedId || extra.length || (action && action !== 'move') || (request.method !== 'POST' && request.method !== 'DELETE') || (request.method === 'DELETE' && action)) {
            response.writeHead(404).end();
            return;
          }
          try {
            let body = '';
            for await (const chunk of request) {
              body += chunk;
              if (Buffer.byteLength(body) > 40000) throw Object.assign(new Error('Request is too large.'), { statusCode: 413 });
            }
            const id = decodeURIComponent(encodedId);
            const item = request.method === 'DELETE'
              ? workflow.removeQueuedTask(id)
              : workflow.moveQueuedTask(id, JSON.parse(body)?.direction);
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(item));
          } catch (error) {
            response.writeHead(error.statusCode || 400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }));
          }
        } else if (request.url?.startsWith(`${base}sessions/`) && request.method === 'DELETE' && hideSession) {
          const origin = `http://127.0.0.1:${server.address().port}`;
          if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
            response.writeHead(403).end();
            return;
          }
          try {
            const encodedId = request.url.slice(`${base}sessions/`.length);
            if (!encodedId || encodedId.includes('/')) throw Object.assign(new Error('Invalid session ID.'), { statusCode: 400 });
            let id;
            try { id = decodeURIComponent(encodedId); } catch {
              throw Object.assign(new Error('Session ID must be URL-encoded.'), { statusCode: 400 });
            }
            const result = await hideSession(id);
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
          } catch (error) {
            response.writeHead(error.statusCode || 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }));
          }
        } else if (request.url?.startsWith(`${base}runs/`) && workflow) {
          const origin = `http://127.0.0.1:${server.address().port}`;
          if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
            response.writeHead(403).end();
            return;
          }
          const [encodedId, action, ...extra] = request.url.slice(`${base}runs/`.length).split('/');
          const removing = request.method === 'DELETE' && action === undefined;
          if (!encodedId || extra.length || !(removing || (request.method === 'POST' && ['retry', 'resume', 'answer'].includes(action)))) {
            response.writeHead(404).end();
            return;
          }
          try {
            let id;
            try { id = decodeURIComponent(encodedId); } catch {
              throw Object.assign(new Error('Run ID must be URL-encoded.'), { statusCode: 400 });
            }
            if (removing) {
              const run = await workflow.removeRun(id);
              response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(run));
              return;
            }
            let body = '';
            for await (const chunk of request) {
              body += chunk;
              if (Buffer.byteLength(body) > 40000) throw Object.assign(new Error('Request is too large.'), { statusCode: 413 });
            }
            let value;
            try { value = JSON.parse(body); } catch { throw Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 }); }
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
              throw Object.assign(new Error('Request body must be a JSON object.'), { statusCode: 400 });
            }
            const run = action === 'answer' ? await workflow.answer(id, value.answer) : await workflow[action](id);
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(run));
          } catch (error) {
            response.writeHead(error.statusCode || 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }));
          }
        } else if (request.url === `${base}runs` && request.method === 'POST' && workflow) {
          const origin = `http://127.0.0.1:${server.address().port}`;
          if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
            response.writeHead(403).end();
            return;
          }
          try {
            let body = '';
            for await (const chunk of request) {
              body += chunk;
              if (Buffer.byteLength(body) > 40000) throw new Error('Request is too large.');
            }
            const { prompt } = JSON.parse(body);
            const run = workflow.start(prompt);
            response.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify(run));
          } catch (error) {
            response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }));
          }
        } else if (request.method !== 'GET') {
          response.writeHead(405).end();
        } else if (request.url === base) {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
        } else if (request.url === `${base}instructions` && workflow) {
          try {
            const instructions = await workflow.instructions();
            const cwd = await workflow.context();
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ instructions, cwd }));
          } catch (error) {
            response.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `Could not read instructions: ${error.message}` }));
          }
        } else if (request.url === `${base}runs` && workflow) {
          try {
            const persistedRuns = await workflow.listPersisted();
            const persistedRunIds = new Set(persistedRuns.map((run) => run.id));
            const runs = new Map(persistedRuns.map((run) => [run.id, run]));
            for (const run of await listSharedRuns()) {
              if (persistedRunIds.has(run.id)) runs.set(run.id, run);
            }
            for (const run of workflow.list()) {
              if (persistedRunIds.has(run.id)) runs.set(run.id, run);
            }
            const cwd = await workflow.context();
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ runs: [...runs.values()], cwd }));
          } catch (error) {
            response.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `Could not read runs: ${error.message}` }));
          }
        } else if (request.url === `${base}queue` && workflow) {
          response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(workflow.listQueue()));
        } else if (request.url === `${base}sessions`) {
          try {
            const sessions = await listSessions();
            const activeSessions = await listActiveSessions();
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ sessions, activeSessions, currentSession }));
          } catch (error) {
            response.writeHead(500, { 'Content-Type': 'application/json' })
              .end(JSON.stringify({ error: `Could not read sessions: ${error.message}` }));
          }
        } else {
          response.writeHead(404).end();
        }
      });
      opening = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve(`http://127.0.0.1:${server.address().port}${base}`);
        });
      });
      try {
        return await opening;
      } catch (error) {
        opening = undefined;
        server = undefined;
        throw error;
      }
    },
    async close() {
      if (!server) return;
      await opening;
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server = undefined;
      opening = undefined;
    },
  };
}
