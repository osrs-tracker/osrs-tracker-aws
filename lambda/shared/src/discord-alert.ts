import type { Context } from 'aws-lambda/handler';
import { DRY_RUN, logDryRun } from './dry-run.utils';
import { USER_AGENT } from './user-agent';

/** @see https://discord.com/developers/docs/resources/message#embed-object-embed-limits */
const DISCORD_DESCRIPTION_MAX_LENGTH = 4096;

/**
 * The part of Discord's execute-webhook body these alerts use: one embed.
 *
 * @see https://discord.com/developers/docs/resources/webhook#execute-webhook
 */
interface DiscordAlertMessage {
  embeds: {
    title: string;
    description: string;
    url: string;
    author: { name: string; url: string };
    color: number;
    timestamp: string;
  }[];
}

/** What changes for an alert that isn't about the invocation sending it. */
export interface DiscordAlertOptions {
  /**
   * The function the alert is about, when it isn't the sender (an alarm forwarded by alarm-to-discord): the title then
   * links to its log group instead of this invocation's log stream, and the author to its monitoring tab.
   */
  functionName?: string;
  /** The title's link, instead of the logs (an alarm on something other than a Lambda). */
  url?: string;
  /** The embed's colour, red by default. */
  color?: number;
}

/**
 * Sends a red Discord alert to `webhookUrl`, linking to this invocation's logs and the function's monitoring tab (see
 * `options` for an alert about another function). Rejects when the alert didn't arrive: a failed or timed-out (5 s)
 * request, or a non-2xx response (e.g. a revoked webhook or rate limiting), so the run counts as an error and raises its
 * alarm. A description over Discord's limit is truncated. Code that must not throw, such as process-players after its
 * send, uses `discordAlertNeverRejects` instead.
 */
export async function discordAlert(
  webhookUrl: string,
  title: string,
  description: string,
  context: Context,
  options: DiscordAlertOptions = {},
): Promise<void> {
  const region = context.invokedFunctionArn.split(':')[3];
  const functionName = options.functionName ?? context.functionName;

  // Discord rejects a longer embed description with HTTP 400, which would lose the whole alert
  if (description.length > DISCORD_DESCRIPTION_MAX_LENGTH)
    description = `${description.slice(0, DISCORD_DESCRIPTION_MAX_LENGTH - 1)}…`;

  const message: DiscordAlertMessage = {
    embeds: [
      {
        title,
        description,
        url:
          options.url ??
          (options.functionName
            ? // the log group, its streams newest first (the console's encoding: `/` as `$252F`)
              `https://console.aws.amazon.com/cloudwatch/home?region=${region}#logsV2:log-groups/log-group/$252Faws$252Flambda$252F${functionName}`
            : `https://console.aws.amazon.com/cloudwatch/home?region=${region}#logEventViewer:group=/aws/lambda/${functionName};stream=${context.logStreamName}`),
        author: {
          name: functionName,
          url: `https://console.aws.amazon.com/lambda/home?region=${region}#/functions/${functionName}?tab=monitoring`,
        },
        color: options.color ?? 0xff0000,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  if (DRY_RUN) return logDryRun('send Discord alert', message);

  // fetch resolves on 4xx/5xx too (e.g. a revoked webhook), so check the status or the alert is lost without a trace
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify(message),
    // undici's own timeouts are 300 s; a stalled request must not hold the Lambda until it times out (process-players
    // would then be retried by Lambda after its send, scraping and requeueing the event a second time)
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`Discord refused the alert "${title}": HTTP ${response.status}`);
}

/** `discordAlert` that never rejects: a failed request or non-2xx response is only logged. */
export async function discordAlertNeverRejects(
  webhookUrl: string,
  title: string,
  description: string,
  context: Context,
): Promise<void> {
  await discordAlert(webhookUrl, title, description, context).catch((e) =>
    console.error('Failed to send Discord alert', e),
  );
}
