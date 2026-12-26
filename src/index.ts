import { AlertDatabase } from './database.js';
import {
  formatIstTimestamp,
  getDateInTimeZone,
  getNextScheduledExecutionIst,
} from './filters.js';
import { getWhatsAppPublicStatus } from './notification.js';
import { runIpoAlertCycle } from './scheduler.js';
import { getTelegramPublicStatus } from './telegram.js';
import { Env, asNonEmptyString, isValidIpoSlug, parseRuntimeConfig } from './validation.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
    },
  });
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

async function authorizeAdminRequest(
  request: Request,
  env: Env,
): Promise<Response | null> {
  const configuredToken = asNonEmptyString(env.ADMIN_TRIGGER_TOKEN);
  if (!configuredToken) {
    return jsonResponse({ error: 'Admin endpoint disabled' }, 503);
  }

  const authHeader = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const providedToken = match?.[1]?.trim();

  if (!providedToken || !(await constantTimeEqual(providedToken, configuredToken))) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  return null;
}

export default {
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const scheduledDate = Number.isFinite(controller.scheduledTime)
      ? new Date(controller.scheduledTime)
      : new Date();

    ctx.waitUntil(
      runIpoAlertCycle(env, { now: scheduledDate, isManual: false }).then((summary) => {
        console.log(
          JSON.stringify({
            event: 'scheduled_execution_complete',
            ...summary,
          }),
        );
      }),
    );
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (request.method === 'GET' && url.pathname === '/health') {
        return jsonResponse({
          status: 'ok',
          service: 'indian-ipo-alert-bot',
        });
      }

      if (request.method === 'GET' && url.pathname === '/api/dashboard') {
        const config = parseRuntimeConfig(env);
        const now = new Date();
        const todayIst = getDateInTimeZone(now, config.timeZone);
        const db = new AlertDatabase(env.DB);
        const data = await db.getDashboardSnapshot(
          todayIst,
          config.qibThreshold,
          config.timeZone,
        );

        const qibThresholdCrossedCount = data.todaysClosingIpos.filter(
          (i) => i.thresholdCrossed,
        ).length;

        const latestExecution = data.executionHistory[0] ?? null;
        const systemStatus = !latestExecution
          ? 'Awaiting First Run'
          : latestExecution.executionStatus === 'SUCCESS'
            ? 'Healthy'
            : 'Degraded';

        return jsonResponse({
          todayIst,
          generatedAtIst: formatIstTimestamp(now, config.timeZone),
          threshold: config.qibThreshold,
          scheduleCron: '30 7,9 * * *',
          nextScheduledIst: getNextScheduledExecutionIst(now, config.timeZone),
          whatsappStatus: getWhatsAppPublicStatus(env, config),
          telegramStatus: getTelegramPublicStatus(env, config),
          summary: {
            activeMainboardCount: data.activeIpos.length,
            closingTodayCount: data.todaysClosingIpos.length,
            qibThresholdCrossedCount,
            lastDataRetrieval: data.lastDataRetrieval,
            lastDataRetrievalIst: data.lastDataRetrieval
              ? formatIstTimestamp(data.lastDataRetrieval, config.timeZone)
              : null,
            lastSuccessfulExecution: data.lastSuccessfulExecution,
            systemStatus,
          },
          todaysClosingIpos: data.todaysClosingIpos,
          activeIpos: data.activeIpos,
          executionHistory: data.executionHistory,
        });
      }

      if (request.method === 'GET' && url.pathname === '/api/history') {
        const rawDays = url.searchParams.get('days');
        let days = 7;
        if (rawDays !== null) {
          const parsedDays = Number(rawDays);
          if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 30) {
            return jsonResponse({ error: 'Invalid days parameter (1-30)' }, 400);
          }
          days = parsedDays;
        }

        const rawIpoId = url.searchParams.get('ipoId');
        if (rawIpoId !== null && !isValidIpoSlug(rawIpoId)) {
          return jsonResponse({ error: 'Invalid ipoId parameter' }, 400);
        }

        const config = parseRuntimeConfig(env);
        const now = new Date();
        const cutoffDate = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
        const cutoffTimestampIso = cutoffDate.toISOString();
        const cutoffDateIst = getDateInTimeZone(cutoffDate, config.timeZone);

        const db = new AlertDatabase(env.DB);
        const ipos = await db.getHistoricalSnapshots(cutoffTimestampIso, cutoffDateIst, {
          ...(rawIpoId ? { ipoId: rawIpoId } : {}),
          timeZone: config.timeZone,
        });

        return jsonResponse({
          days,
          cutoffDateIst,
          threshold: config.qibThreshold,
          ipos,
        });
      }

      if (request.method === 'POST' && url.pathname === '/admin/run') {
        const authFailure = await authorizeAdminRequest(request, env);
        if (authFailure) return authFailure;

        const summary = await runIpoAlertCycle(env, { isManual: true });
        return jsonResponse(summary, summary.executionStatus === 'FAILED' ? 502 : 200);
      }

      if (request.method === 'GET' && url.pathname === '/admin/logs') {
        const authFailure = await authorizeAdminRequest(request, env);
        if (authFailure) return authFailure;

        const db = new AlertDatabase(env.DB);
        const logs = await db.getRecentExecutionLogs(20);
        return jsonResponse({ logs });
      }

      if (env.ASSETS && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/admin/')) {
        return env.ASSETS.fetch(request);
      }

      return jsonResponse({ error: 'Not found' }, 404);
    } catch {
      return jsonResponse({ error: 'Internal server error' }, 500);
    }
  },
};
