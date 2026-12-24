import type { Context, ScheduledEvent } from 'aws-lambda';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discordAlert, discordAlertNeverRejects } from '@lambda/shared/discord-alert';
import { invokeAsync } from '@lambda/shared/lambda.utils';
import { handler } from './index';
import { scanSubscriptions } from './utils/subscriptions.utils';

vi.mock('./utils/subscriptions.utils', () => ({ scanSubscriptions: vi.fn() }));
vi.mock('@lambda/shared/lambda.utils', () => ({ invokeAsync: vi.fn() }));
vi.mock('@lambda/shared/discord-alert', () => ({
  discordAlert: vi.fn(),
  discordAlertNeverRejects: vi.fn(),
}));

const context = {
  functionName: 'osrs-tracker_queue-players',
  logStreamName: 'stream',
  invokedFunctionArn: 'arn:aws:lambda:eu-central-1:123456789012:function:osrs-tracker_queue-players',
} as Context;
const run = (time = '2026-10-14T03:00:00Z') => handler({ time } as ScheduledEvent, context);

/** Makes the table hold one subscription per username, each to `offset`, plus one player on another offset. */
function players(offset: number, ...usernames: string[]) {
  vi.mocked(scanSubscriptions).mockResolvedValue([
    ...usernames.map((username) => ({ username, scrapingOffsets: new Set([offset]) })),
    { username: 'elsewhere', scrapingOffsets: new Set([offset + 1]) },
  ]);
}

const payloads = () => vi.mocked(invokeAsync).mock.calls.map(([, , payload]) => payload);

describe('handler', () => {
  beforeEach(() => {
    vi.mocked(invokeAsync).mockResolvedValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it("invokes process-players once per PLAYERS_PER_EVENT of the hour's players", async () => {
    // PLAYERS_PER_EVENT is 2
    players(3, 'alice', 'bob', 'carol');

    expect(await run()).toBe('stream');

    expect(scanSubscriptions).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'osrs-tracker_subscriptions');
    expect(vi.mocked(invokeAsync).mock.calls.every(([, functionName]) => functionName === 'process-players')).toBe(
      true,
    );
    expect(payloads()).toEqual([
      { usernames: ['alice', 'bob'], scrapingOffset: 3 },
      { usernames: ['carol'], scrapingOffset: 3 },
    ]);
    expect(discordAlert).not.toHaveBeenCalled();
  });

  it("sends a Hardcore main's hiscore table, in events apart from the main table's", async () => {
    vi.mocked(scanSubscriptions).mockResolvedValue([
      { username: 'alice', scrapingOffsets: new Set([3]) },
      { username: 'bob', scrapingOffsets: new Set([3]), table: 'hiscore_oldschool_hardcore_mains' },
      { username: 'carol', scrapingOffsets: new Set([3]) },
    ]);

    await run();

    expect(payloads()).toEqual([
      { usernames: ['alice', 'carol'], scrapingOffset: 3 },
      { usernames: ['bob'], scrapingOffset: 3, table: 'hiscore_oldschool_hardcore_mains' },
    ]);
  });

  it('invokes nothing when no player has the offset', async () => {
    players(3);

    await run('2026-10-14T23:00:00Z');

    expect(invokeAsync).not.toHaveBeenCalled();
    expect(discordAlert).not.toHaveBeenCalled();
  });

  it('invokes nothing and alerts when the table is empty', async () => {
    vi.mocked(scanSubscriptions).mockResolvedValue([]);

    expect(await run()).toBe('stream');

    expect(invokeAsync).not.toHaveBeenCalled();
    expect(discordAlert).toHaveBeenCalledExactlyOnceWith(
      'https://discord.invalid/webhook',
      'No subscriptions',
      'osrs-tracker_subscriptions is empty: no players were queued for offset 3.',
      context,
    );
  });

  it('rejects without invoking anything when the table is empty and the alert does not arrive', async () => {
    vi.mocked(scanSubscriptions).mockResolvedValue([]);
    vi.mocked(discordAlert).mockRejectedValue(new Error('HTTP 429'));

    await expect(run()).rejects.toThrow('HTTP 429');

    expect(invokeAsync).not.toHaveBeenCalled();
  });

  it('rejects without invoking anything when the scan fails', async () => {
    vi.mocked(scanSubscriptions).mockRejectedValue(new Error('Throughput exceeded'));

    await expect(run()).rejects.toThrow('Throughput exceeded');

    expect(invokeAsync).not.toHaveBeenCalled();
  });

  it('rejects without an alert when Lambda refuses every event, so the retry queues them', async () => {
    players(3, 'alice', 'bob', 'carol');
    vi.mocked(invokeAsync).mockResolvedValue(false);

    await expect(run()).rejects.toThrow('Lambda accepted none of the 2 process-players events for offset 3');

    expect(invokeAsync).toHaveBeenCalledTimes(2);
    expect(discordAlert).not.toHaveBeenCalled();
    expect(discordAlertNeverRejects).not.toHaveBeenCalled();
  });

  it('still invokes the other events, then alerts once with the count, when Lambda refuses some', async () => {
    players(3, 'alice', 'bob', 'carol', 'dave', 'erin');
    vi.mocked(invokeAsync).mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    expect(await run()).toBe('stream');

    expect(invokeAsync).toHaveBeenCalledTimes(3);
    expect(discordAlertNeverRejects).toHaveBeenCalledExactlyOnceWith(
      'https://discord.invalid/webhook',
      'Failed to queue players',
      'Error count: 2',
      context,
    );
  });

  it('resolves when some events are queued and Discord is down: a retry would queue them twice', async () => {
    const { discordAlertNeverRejects: real } =
      await vi.importActual<typeof import('@lambda/shared/discord-alert')>('@lambda/shared/discord-alert');
    vi.mocked(discordAlertNeverRejects).mockImplementation(real);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 429 }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    players(3, 'alice', 'bob', 'carol');
    vi.mocked(invokeAsync).mockResolvedValueOnce(false);

    expect(await run()).toBe('stream');

    expect(invokeAsync).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith('Failed to send Discord alert', expect.any(Error));
  });
});
