import { gcChannelEvents } from '../../channels/kortix/events';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const SWEEP_MS = 10 * 60 * 1000;

// Leader-only: one replica deletes channel events older than 24 h (Channels v2 outbox).
const gc = leaderTimer(
  async () => {
    try {
      await runWorkerTick('channel-events-gc', () => gcChannelEvents());
    } catch {
      // The next tick retries; an outbox a few minutes past 24 h costs nothing.
    }
    return SWEEP_MS;
  },
  { firstDelayMs: SWEEP_MS, name: 'channel-events-gc' },
);

export const startChannelEventsGc = gc.start;
export const stopChannelEventsGc = gc.stop;
