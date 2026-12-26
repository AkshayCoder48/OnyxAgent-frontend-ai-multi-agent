import type { ExecutionContext, MessageBatch, QueueJobMessage, WorkerEnv } from "./types";
import {
  appendJobEvents,
  getJobRecord,
  hasProcessedQueueMessage,
  markProcessedQueueMessage,
  transitionJobStatus,
} from "./job-manager";
import { processQueueJobMessage } from "./job-processor";

const MAX_QUEUE_RETRIES = 4;

export async function handleQueueBatch(
  batch: MessageBatch<QueueJobMessage>,
  env: WorkerEnv,
  _ctx: ExecutionContext,
): Promise<void> {
  for (const msg of batch.messages) {
    const body = msg.body;
    if (!body?.jobId) {
      msg.ack();
      continue;
    }

    // LIFECYCLE TRACE (2026-12-26 tab-freeze PRD): every continuation death
    // must be visible in the job's event log. The stuck-run repro showed a
    // checkpoint+queue handoff after which NO slice ever ran again and NO
    // error existed anywhere — this event marks DELIVERY itself, so "no
    // delivery" (queue broken) is distinguishable from "delivered and died
    // in the processor" (the debug:slice.* events below never appear).
    await appendJobEvents(env, { jobId: body.jobId } as never, [
      {
        type: "debug",
        data: {
          stage: "consumer.received",
          action: body.action ?? "start",
          msgId: msg.id,
          attempts: msg.attempts ?? 0,
          checkpointId: body.checkpointId ?? null,
        },
      },
    ]).catch(() => undefined);

    try {
      const alreadyDone = await hasProcessedQueueMessage(env, body.jobId, msg.id);
      if (alreadyDone) {
        msg.ack();
        continue;
      }

      const outcome = await processQueueJobMessage(env, body, msg.id);
      if (outcome === "acked") {
        await markProcessedQueueMessage(env, body.jobId, msg.id);
        msg.ack();
      } else {
        msg.retry({ delaySeconds: Math.min(30, Math.pow(2, msg.attempts)) });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const job = await getJobRecord(env, body.jobId).catch(() => null);
      if (msg.attempts >= MAX_QUEUE_RETRIES) {
        if (job) {
          const failedJob = await transitionJobStatus(env, job, "FAILED", {
            error: `Job exhausted ${MAX_QUEUE_RETRIES} retries: ${message}`,
            completedAt: Date.now(),
          });
          await appendJobEvents(env, failedJob, [
            { type: "error", data: { message } },
            { type: "done", data: { status: "FAILED", error: message } },
          ]);
        }
        if (env.AGENT_DLQ) {
          await env.AGENT_DLQ.send({ ...body, attempt: msg.attempts }).catch(() => {});
        }
        await markProcessedQueueMessage(env, body.jobId, msg.id).catch(() => {});
        msg.ack();
      } else {
        if (job) {
          await transitionJobStatus(env, job, "RETRYING", {
            error: message,
            attempt: msg.attempts + 1,
          }).catch(() => {});
          // HONEST RETRY PROGRESS: without this event the whole retry
          // window (4 × the model timeout + backoff — minutes) painted
          // NOTHING in the UI while the bubble sat at "Working…". The
          // event passes through the vocabulary translation untouched and
          // is visible in the run's event log.
          await appendJobEvents(env, job, [
            {
              type: "job.retry",
              data: {
                attempt: msg.attempts,
                maxAttempts: MAX_QUEUE_RETRIES,
                error: message.slice(0, 300),
              },
            },
          ]).catch(() => {});
        }
        msg.retry({ delaySeconds: Math.min(60, Math.pow(2, msg.attempts + 1)) });
      }
    }
  }
}
