import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';

import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import type { Api } from './http';
import { deferred } from './lock-holders';
import type { Command } from './medusa-process.mts' with { 'resolution-mode': 'import' };

const STARTED_WITHIN_MS = 90_000;
const STOPPED_WITHIN_MS = 5000;

const answer = z.union([
  z.object({ ready: z.literal(true) }),
  z.object({ lockRequested: z.array(z.string()) }),
  z.object({ id: z.number(), error: z.string().optional() }),
]);

async function listeningPortOf(server: Server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return z.object({ port: z.number() }).parse(server.address()).port;
}

async function freePort() {
  const server = createServer();
  const port = await listeningPortOf(server);
  server.close();
  return port;
}

async function askFetchOfThisProcess(request: IncomingMessage) {
  const body = await text(request);
  const headers = Object.entries(request.headers).map(([name, value]): [string, string] => [name, String(value)]);
  return fetch(request.url?.slice(1) ?? '', { method: request.method ?? 'GET', headers, ...(body && { body }) });
}

// Answers the PayPal calls of the other processes with the fetch that fakePayPal() stubs in this one
export async function startPayPalStandIn() {
  const server = createServer((request, response) => {
    void askFetchOfThisProcess(request)
      .then(async (reply) => response.writeHead(reply.status, [...reply.headers].flat()).end(await reply.text()))
      .catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  const port = await listeningPortOf(server);
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

function forkMedusa(mode: 'server' | 'worker', port: number, env: Record<string, string>) {
  return fork(join(__dirname, 'medusa-process.mts'), {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ...process.env, ...env, PORT: String(port), MEDUSA_WORKER_MODE: mode, DISABLE_MEDUSA_ADMIN: 'true' },
  });
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const kill = setTimeout(() => child.kill('SIGKILL'), STOPPED_WITHIN_MS);
  child.kill();
  await once(child, 'exit');
  clearTimeout(kill);
}

async function untilReady(child: ChildProcess, ready: Promise<void>) {
  const started = await Promise.race([
    ready.then(() => true),
    once(child, 'exit').then(() => false),
    sleep(STARTED_WITHIN_MS, false, { ref: false }),
  ]);
  if (!started) {
    await stop(child);
    throw new MedusaError(
      MedusaError.Types.UNEXPECTED_STATE,
      `A Medusa process did not start: ${process.env['LOG_FILE']}`,
    );
  }
}

export async function startMedusa(mode: 'server' | 'worker', env: Record<string, string>) {
  const port = await freePort();
  const child = forkMedusa(mode, port, env);
  const running = new Map<number, (error?: string) => void>();
  const requestedLocks: string[] = [];
  const ready = deferred();
  child.on('message', (message) => {
    const told = answer.parse(message);
    if ('ready' in told) {
      ready.resolve();
    } else if ('lockRequested' in told) {
      requestedLocks.push(...told.lockRequested);
    } else {
      running.get(told.id)?.(told.error);
    }
  });
  await untilReady(child, ready.promise);

  const run = async (command: Command) => {
    const { promise, resolve } = deferred<string | undefined>();
    const id = running.size;
    running.set(id, resolve);
    child.send({ id, command });
    const error = await promise;
    if (error !== undefined) {
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `${command} failed: ${error}`);
    }
  };
  return {
    name: `${mode} ${port}`,
    origin: `http://localhost:${port}`,
    run,
    stop: () => stop(child),
    requestsOfLock: (key: string) => requestedLocks.filter((requested) => requested === key).length,
  };
}

export type MedusaProcess = Awaited<ReturnType<typeof startMedusa>>;

export function apiAt(origin: string, api: Api): Api {
  return {
    get: (url, config) => api.get(`${origin}${url}`, config),
    post: (url, body, config) => api.post(`${origin}${url}`, body, config),
    delete: (url, config) => api.delete(`${origin}${url}`, config),
  };
}
