import { describe, expect, it, vi } from 'vitest';
import {
  withDebuggerNotice,
  type DebuggerNoticeApi,
} from '../entrypoints/utils/debuggerNotice';

function makeApi(attachError?: Error): DebuggerNoticeApi & { attached: number[]; detached: number[] } {
  return {
    attached: [],
    detached: [],
    async attach(target) {
      if (attachError) throw attachError;
      this.attached.push(target.tabId);
    },
    async detach(target) {
      this.detached.push(target.tabId);
    },
  };
}

const noSleep = async () => {};

describe('withDebuggerNotice', () => {
  it('attaches before the tool and detaches after it', async () => {
    const api = makeApi();
    const order: string[] = [];
    const result = await withDebuggerNotice(async () => {
      order.push('run');
      expect(api.attached).toEqual([8]);
      return 'ok';
    }, { tabId: 8, api, cdpAlreadyAttached: false, sleep: noSleep });

    expect(result).toBe('ok');
    order.push('done');
    expect(api.attached).toEqual([8]);
    expect(api.detached).toEqual([8]);
  });

  it('still runs the tool when attach fails, without detaching', async () => {
    const api = makeApi(new Error('Another debugger is already attached'));
    const run = vi.fn(async () => 'result');
    const result = await withDebuggerNotice(run, { tabId: 8, api, cdpAlreadyAttached: false, sleep: noSleep });

    expect(result).toBe('result');
    expect(run).toHaveBeenCalledOnce();
    expect(api.attached).toEqual([]);
    expect(api.detached).toEqual([]);
  });

  it('skips attach when CDP is already occupied by network capture', async () => {
    const api = makeApi();
    const run = vi.fn(async () => 42);
    const result = await withDebuggerNotice(run, { tabId: 8, api, cdpAlreadyAttached: true, sleep: noSleep });

    expect(result).toBe(42);
    expect(api.attached).toEqual([]);
    expect(api.detached).toEqual([]);
  });

  it('skips attach when there is no debugger API or no valid tab', async () => {
    const run = vi.fn(async () => 'x');
    await withDebuggerNotice(run, { tabId: 8, api: undefined, cdpAlreadyAttached: false, sleep: noSleep });
    await withDebuggerNotice(run, { tabId: undefined, api: makeApi(), cdpAlreadyAttached: false, sleep: noSleep });
    await withDebuggerNotice(run, { tabId: -1, api: makeApi(), cdpAlreadyAttached: false, sleep: noSleep });

    expect(run).toHaveBeenCalledTimes(3);
  });

  it('detaches even when the tool throws', async () => {
    const api = makeApi();
    await expect(withDebuggerNotice(async () => {
      throw new Error('tool failed');
    }, { tabId: 8, api, cdpAlreadyAttached: false, sleep: noSleep })).rejects.toThrow('tool failed');

    expect(api.attached).toEqual([8]);
    expect(api.detached).toEqual([8]);
  });

  it('honors minVisibleMs before detaching', async () => {
    const api = makeApi();
    const order: string[] = [];
    const sleep = vi.fn(async () => { order.push('sleep'); });
    await withDebuggerNotice(async () => { order.push('run'); }, {
      tabId: 8,
      api,
      cdpAlreadyAttached: false,
      minVisibleMs: 900,
      sleep: async (ms) => { await sleep(); order.push(`waited:${ms > 0}`); },
    });

    expect(order).toEqual(['run', 'sleep', 'waited:true']);
    expect(api.detached).toEqual([8]);
  });
});
