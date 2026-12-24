import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Context, ScheduledEvent } from 'aws-lambda';
import { discordAlert, discordAlertNeverRejects } from '@lambda/shared/discord-alert';
import { invokeAsync } from '@lambda/shared/lambda.utils';
import { logCommit } from '@lambda/shared/commit';
import { scanSubscriptions } from './utils/subscriptions.utils';
import { scrapeEvents, scrapingOffsetForHour, subscriptionsForOffset } from './utils/queue.utils';
import { env } from './env';

logCommit();

// The SDK has no request timeout by default. A stalled invoke would hold the run until Lambda's 30 s limit, and Lambda
// would then retry it with events already queued. This keeps the scan (one page) and the invokes to about 10 s each
// and, with the alert's 5 s, the run under the limit.
const clientConfig = {
  region: 'eu-central-1',
  maxAttempts: 2,
  requestHandler: { requestTimeout: 5_000, throwOnRequestTimeout: true },
};

const lambdaClient = new LambdaClient(clientConfig);

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient(clientConfig));

/**
 * Queues the players due at the event's hour. Lambda retries a run that throws, so it throws only while nothing is
 * queued: a retry after that would queue the hour's players twice. An invoke that timed out counts as refused, though
 * Lambda may have queued it: the ingester skips the second entry of a player scraped twice, a skipped hour stays missed.
 */
export const handler = async (event: ScheduledEvent, context: Context) => {
  const scrapingOffset = scrapingOffsetForHour(new Date(event.time));

  const subscriptions = await scanSubscriptions(dynamo, env.SUBSCRIPTIONS_TABLE);

  // the ingester's sync refuses to empty the table, so an empty one was emptied or replaced by hand
  if (!subscriptions.length) {
    await discordAlert(
      env.WEBHOOK_URL,
      'No subscriptions',
      `${env.SUBSCRIPTIONS_TABLE} is empty: no players were queued for offset ${scrapingOffset}.`,
      context,
    );
    return context.logStreamName;
  }

  const due = subscriptionsForOffset(subscriptions, scrapingOffset);

  // `invokeAsync` never rejects
  const invocations = scrapeEvents(due, scrapingOffset, env.PLAYERS_PER_EVENT).map((payload) =>
    invokeAsync(lambdaClient, env.PROCESS_PLAYERS_FUNCTION, payload),
  );

  // events Lambda didn't accept, each logged by `invokeAsync`
  const errors = (await Promise.all(invocations)).filter((accepted) => !accepted).length;

  console.log('RESULT: ', {
    usernamesProcessed: due.length,
    eventsCreated: invocations.length,
    errors,
  });

  if (errors && errors === invocations.length)
    throw new Error(
      `Lambda accepted none of the ${errors} ${env.PROCESS_PLAYERS_FUNCTION} events for offset ${scrapingOffset} (each error is logged above)`,
    );

  // events are queued from here on, so a lost alert must not fail the run
  if (errors)
    await discordAlertNeverRejects(env.WEBHOOK_URL, 'Failed to queue players', `Error count: ${errors}`, context);

  return context.logStreamName;
};
