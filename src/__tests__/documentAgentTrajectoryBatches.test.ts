/**
 * Agent 轨迹的批次分割与信息去重。
 *
 * 回归背景：
 * 1. 同一项目的轨迹会跨多次翻译批次和多次 Run；相邻事件间隔超过 20 分钟
 *    或 run-id 变化时要在 UI 上加分割线，轨迹行本身保持无底色。
 * 2. 轨迹详情行和底部 meta 行曾经同时渲染 project-id / run-id / model，
 *    同一条事件里信息重复两遍。
 */
import { describe, expect, it } from 'vitest';

import {
  AGENT_TRAJECTORY_BATCH_GAP_MS,
  agentTrajectoryDetail,
  agentTrajectoryRole,
  computeAgentTrajectoryActiveTasks,
  agentTrajectoryTitle,
  decorateAgentTrajectoryEvents,
  formatAgentTrajectoryGap,
} from '../entrypoints/document/documentAgentTrajectory';

function event(id: number, createdAt: string, payload: Record<string, unknown> = {}) {
  return { eventId: id, runId: 'run-1', type: 'model.usage', createdAt, payload };
}

describe('Agent 轨迹批次分割', () => {
  it('相邻事件间隔不超过 20 分钟时保持同一批次', () => {
    const rows = decorateAgentTrajectoryEvents([
      event(3, '2026-11-29T08:10:00.000Z'),
      event(2, '2026-11-29T08:00:00.000Z'),
      event(1, '2026-11-29T07:40:00.000Z'),
    ]);
    expect(rows.map((row) => row.trajectoryBatchIndex)).toEqual([1, 1, 1]);
    expect(rows.map((row) => row.trajectoryBatchGapMs)).toEqual([0, 0, 0]);
  });

  it('间隔超过 20 分钟时，较旧的事件开始新批次并记录间隔', () => {
    const rows = decorateAgentTrajectoryEvents([
      event(3, '2026-11-29T09:30:00.000Z'),
      event(2, '2026-11-29T07:00:00.000Z'),
      event(1, '2026-11-29T06:50:00.000Z'),
    ]);
    expect(rows.map((row) => row.trajectoryBatchIndex)).toEqual([1, 2, 2]);
    expect(rows[1].trajectoryBatchGapMs).toBe(150 * 60 * 1000);
    expect(rows[2].trajectoryBatchGapMs).toBe(0);
  });

  it('阈值是严格大于 20 分钟', () => {
    const exactlyTwenty = decorateAgentTrajectoryEvents([
      event(2, '2026-11-29T08:20:00.000Z'),
      event(1, '2026-11-29T08:00:00.000Z'),
    ]);
    expect(exactlyTwenty[1].trajectoryBatchGapMs).toBe(0);
    expect(exactlyTwenty[1].trajectoryBatchIndex).toBe(1);

    const overTwenty = decorateAgentTrajectoryEvents([
      event(2, '2026-11-29T08:20:01.000Z'),
      event(1, '2026-11-29T08:00:00.000Z'),
    ]);
    expect(overTwenty[1].trajectoryBatchGapMs).toBe(20 * 60 * 1000 + 1000);
    expect(overTwenty[1].trajectoryBatchIndex).toBe(2);
  });

  it('缺少 createdAt 的事件不制造假间隔', () => {
    const rows = decorateAgentTrajectoryEvents([
      event(2, '2026-11-29T09:00:00.000Z'),
      { eventId: 1, type: 'run.finished', payload: {} },
    ]);
    expect(rows[1].trajectoryBatchGapMs).toBe(0);
    expect(rows[1].trajectoryBatchIndex).toBe(1);
  });

  it('run-id 变化时，较旧的事件标记为另一个 Run 的起点', () => {
    const rows = decorateAgentTrajectoryEvents([
      { ...event(3, '2026-11-29T08:10:00.000Z'), runId: 'run-2' },
      { ...event(2, '2026-11-29T08:09:00.000Z'), runId: 'run-1' },
      event(1, '2026-11-29T08:08:00.000Z'),
    ]);
    expect(rows.map((row) => row.trajectoryRunBoundary)).toEqual([false, true, false]);
    expect(rows[1].trajectoryBatchGapMs).toBe(0);
  });

  it('相邻事件缺少 run-id 时不制造假 Run 边界', () => {
    const rows = decorateAgentTrajectoryEvents([
      { ...event(2, '2026-11-29T08:10:00.000Z'), runId: 'run-2' },
      { ...event(1, '2026-11-29T08:09:00.000Z'), runId: '' },
    ]);
    expect(rows[1].trajectoryRunBoundary).toBe(false);
  });

  it('Run 边界与批次间隔可以同时出现', () => {
    const rows = decorateAgentTrajectoryEvents([
      { ...event(2, '2026-11-29T09:30:00.000Z'), runId: 'run-2' },
      event(1, '2026-11-29T08:00:00.000Z'),
    ]);
    expect(rows[1].trajectoryRunBoundary).toBe(true);
    expect(rows[1].trajectoryBatchGapMs).toBe(90 * 60 * 1000);
  });

  it('默认阈值是 20 分钟', () => {
    expect(AGENT_TRAJECTORY_BATCH_GAP_MS).toBe(20 * 60 * 1000);
  });
});

describe('formatAgentTrajectoryGap', () => {
  it('分钟级和小时级间隔都按人可读格式展示', () => {
    expect(formatAgentTrajectoryGap(21 * 60 * 1000)).toBe('21 分钟');
    expect(formatAgentTrajectoryGap(2 * 60 * 60 * 1000 + 15 * 60 * 1000)).toBe('2 小时 15 分');
    expect(formatAgentTrajectoryGap(3 * 60 * 60 * 1000)).toBe('3 小时');
  });
});

describe('轨迹身份信息去重', () => {
  it('详情行不再重复 project-id / run-id / model', () => {
    const detail = agentTrajectoryDetail(event(1, '2026-11-29T08:00:00.000Z', {
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      thinkingMode: 'adaptive',
      effort: 'high',
      inputTokens: 100,
      outputTokens: 20,
    }), 'project-1');
    expect(detail).not.toContain('project-id');
    expect(detail).not.toContain('run-id');
    expect(detail).not.toContain('model ');
    expect(detail).not.toContain('thinking ');
    expect(detail).not.toContain('effort ');
  });

  it('装饰后的事件提供统一的模型信息，供 meta 行单独渲染', () => {
    const [row] = decorateAgentTrajectoryEvents([event(1, '2026-11-29T08:00:00.000Z', {
      provider: 'workbuddy',
      taskProfile: { model: 'deepseek-v4.1-flash', effort: 'high' },
    })]);
    expect(row.trajectoryModelInfo.provider).toBe('workbuddy');
    expect(row.trajectoryModelInfo.model).toBe('deepseek-v4.1-flash');
    expect(row.trajectoryModelInfo.effort).toBe('high');
  });
});

describe('中文编辑档案事件展示', () => {
  it('使用中文标题与角色，不再回退到原始事件名', () => {
    const profileEvent = {
      eventId: 2595,
      runId: 'run-1',
      type: 'chinese-editorial-profile.analysis.started',
      payload: { acceptedSegmentCount: 120, selectedSampleCount: 24, chapterCount: 8 },
    };
    expect(agentTrajectoryTitle(profileEvent)).toBe('中文编辑档案分析开始');
    expect(agentTrajectoryRole(profileEvent)).toBe('中文编辑档案 Agent');
    expect(agentTrajectoryDetail(profileEvent)).toContain('已采纳样本 120 段');
    expect(agentTrajectoryDetail(profileEvent)).toContain('分析样本 24 段');
    expect(agentTrajectoryDetail(profileEvent)).toContain('覆盖章节 8');
  });
});


describe('分离后的文学审校任务轨迹', () => {
  const stageEvent = (stage: string, label?: string) => ({
    eventId: 99, runId: 'run-1', type: 'stage.started',
    createdAt: '2026-11-29T08:00:00.000Z',
    payload: { stage, label },
  });

  it('分别显示中文编辑、文学表达、人物声音和准确性终审角色', () => {
    expect(agentTrajectoryRole(stageEvent('chinese-literary-editing'))).toBe('中文文学编辑 Agent');
    expect(agentTrajectoryRole(stageEvent('style-review-expression'))).toBe('文学表达审校 Agent');
    expect(agentTrajectoryRole(stageEvent('style-review-voice'))).toBe('人物声音 / 叙述风格 Agent');
    expect(agentTrajectoryRole(stageEvent('accuracy-review'))).toBe('准确性 / 术语 Reviewer');
  });

  it('批次终态明确呈现需复核状态和未覆盖片段数量', () => {
    const base = { eventId: 100, runId: 'run-1', type: 'batch.completed', createdAt: '2026-11-29T08:00:00.000Z' };
    const partial = agentTrajectoryTitle({ ...base, payload: {
      reviewStatus: 'partial', reviewDisposition: 'needs_review', reviewMissingIds: ['p2', 'p4'],
    } });
    expect(partial).toContain('审校部分覆盖');
    expect(partial).toContain('2 段待复核');
    const failed = agentTrajectoryTitle({ ...base, payload: {
      reviewStatus: 'failed', reviewDisposition: 'needs_review', reviewMissingIds: ['p1'],
    } });
    expect(failed).toContain('准确性终审失败');
    expect(failed).toContain('保留初译并需复核');
    const timeout = agentTrajectoryTitle({ ...base, payload: {
      reviewStatus: 'timeout', reviewDisposition: 'needs_review',
    } });
    expect(timeout).toContain('准确性终审超时');
    expect(timeout).toContain('保留初译并需复核');
  });
});


describe('文学审校失败后的自动采纳状态', () => {
  it('明确提示自动采纳已跳过，且译文保留等待人工复核', () => {
    const event = {
      eventId: 122, runId: 'run-1', type: 'translations.auto-acceptance.skipped',
      createdAt: '2026-11-29T08:02:00.000Z',
      payload: { manualAcceptanceAvailable: true, reason: 'literary-review-incomplete' },
    };
    expect(agentTrajectoryTitle(event)).toContain('自动采纳已跳过');
    expect(agentTrajectoryTitle(event)).toContain('等待人工复核');
  });
});

describe('强档非中文文学审校轨迹', () => {
  it('shows the full bilingual literary review as a distinct task', () => {
    const event = {
      eventId: 101, runId: 'run-1', type: 'stage.started',
      createdAt: '2026-11-29T08:00:00.000Z',
      payload: { stage: 'style-review-full', label: '双语文学表达与人物声音审校' },
    };
    expect(agentTrajectoryRole(event)).toBe('双语文学风格审校 Agent');
    expect(agentTrajectoryTitle(event)).toContain('双语文学表达与人物声音审校');
  });

  it('batch completion clears every stage task from that batch', () => {
    const started = ['chinese-literary-editing', 'style-review-full', 'accuracy-review'].map((stage, index) => ({
      eventId: 110 + index, runId: 'run-1', type: 'stage.started',
      createdAt: '2026-11-29T08:00:00.000Z',
      payload: { stage, batchIndex: 2 },
    }));
    const completed = {
      eventId: 120, runId: 'run-1', type: 'batch.completed',
      createdAt: '2026-11-29T08:01:00.000Z',
      payload: { batchIndex: 2, reviewStatus: 'completed' },
    };
    expect(computeAgentTrajectoryActiveTasks([...started, completed])).toEqual([]);
  });
});
